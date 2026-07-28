import { Injectable, signal } from '@angular/core';
import DailyIframe, {
  DailyCall,
  DailyEventObjectParticipant,
  DailyEventObjectParticipantLeft,
  DailyEventObjectTrack,
  DailyEventObjectParticipants,
} from '@daily-co/daily-js';
import { API_BASE_URL } from '../api.config';
import { VOICE_ENABLED } from './voice.config';

/**
 * Shared Daily.co voice session for live host/player calls.
 * API key stays on Flask — this service only joins room URLs returned by the backend.
 *
 * Call-object mode does not auto-play remote audio; we attach each remote audio
 * track to a dedicated <audio> element and call play() (with user-gesture retry).
 *
 * When VOICE_ENABLED is false, join/create are no-ops (no Flask/Daily traffic).
 */
@Injectable({ providedIn: 'root' })
export class VoiceSessionService {
  private call: DailyCall | null = null;
  private joining = false;
  private activeSessionId: string | null = null;
  /** session_id → HTMLAudioElement playing that remote participant's audio */
  private readonly remoteAudioEls = new Map<string, HTMLAudioElement>();

  /** Mirrors voice.config — components use this to hide mic/volume UI. */
  readonly enabled = VOICE_ENABLED;

  /** True after Daily reports a joined meeting with an attached call object. */
  readonly isJoined = signal(false);
  /** True when local mic is muted (not sending audio). */
  readonly micMuted = signal(true);
  /** Incoming remote participant volume (0–1). Default must not be 0. */
  readonly remoteVolume = signal(0.8);
  readonly joinError = signal<string | null>(null);
  /**
   * True when a remote audio .play() was rejected by autoplay policy.
   * Cleared after a successful play under a user gesture.
   */
  readonly needsAudioUnlock = signal(false);

  /**
   * Fetch/create the Daily room for a session via Flask, then join headless.
   */
  async joinSessionVoice(args: {
    sessionId: string;
    userName?: string;
    role?: 'coach' | 'player';
  }): Promise<void> {
    const role = args.role ?? 'unknown';
    console.log(`[voice:${role}] joinSessionVoice called`, {
      sessionId: args.sessionId,
      isJoined: this.isJoined(),
      joining: this.joining,
      activeSessionId: this.activeSessionId,
      VOICE_ENABLED,
    });

    if (!VOICE_ENABLED) {
      console.log(`[voice:${role}] skipped — VOICE_ENABLED=false (no Daily room / join)`);
      return;
    }

    if (this.isJoined() && this.activeSessionId === args.sessionId) {
      console.log(`[voice:${role}] already joined this session — skip`);
      return;
    }
    if (this.joining) {
      console.warn(`[voice:${role}] join already in progress — skip`);
      return;
    }

    this.joining = true;
    this.joinError.set(null);

    try {
      await this.logMicPermission(role);

      const endpoint = `${API_BASE_URL}/sessions/${args.sessionId}/voice-room`;
      console.log(`[voice:${role}] requesting room`, { endpoint, sessionId: args.sessionId });

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const body = (await resp.json().catch(() => ({}))) as {
        url?: string;
        name?: string;
        session_id?: string;
        error?: string;
      };

      console.log(`[voice:${role}] voice-room response`, {
        status: resp.status,
        sessionIdSent: args.sessionId,
        sessionIdReturned: body.session_id,
        roomName: body.name,
        roomUrl: body.url,
        error: body.error,
      });

      if (!resp.ok || !body.url) {
        throw new Error(body.error || `Voice room request failed (${resp.status})`);
      }

      if (body.session_id && body.session_id !== args.sessionId) {
        console.error(`[voice:${role}] SESSION ID MISMATCH from API`, {
          sent: args.sessionId,
          returned: body.session_id,
        });
      }

      await this.joinRoom({
        url: body.url,
        userName: args.userName,
        role,
        sessionId: args.sessionId,
        roomName: body.name,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[voice:${role}] joinSessionVoice failed:`, message, err);
      this.joinError.set(message);
      throw err;
    } finally {
      this.joining = false;
    }
  }

  /** Create + join a public Daily room URL (no meeting token). */
  async joinRoom(args: {
    url: string;
    userName?: string;
    role?: string;
    sessionId?: string;
    roomName?: string;
  }): Promise<DailyCall> {
    const role = args.role ?? 'unknown';
    if (!VOICE_ENABLED) {
      throw new Error('VOICE_ENABLED=false — Daily join is disabled');
    }
    await this.leave();

    const call = DailyIframe.createCallObject({
      audioSource: true,
      videoSource: false,
      subscribeToTracksAutomatically: true,
    });
    this.call = call;
    this.bindListeners(call, role);

    const roomUrl = args.url;
    console.log(`[voice:${role}] joining room:`, roomUrl, {
      sessionId: args.sessionId,
      roomName: args.roomName,
      userName: args.userName,
    });

    // Public rooms join with URL only — omit token entirely.
    // startAudioOff: false → do NOT mute local mic by default after join.
    const joinOpts: {
      url: string;
      userName?: string;
      startVideoOff: boolean;
      startAudioOff: boolean;
    } = {
      url: roomUrl,
      startVideoOff: true,
      startAudioOff: false,
    };
    if (args.userName) {
      joinOpts.userName = args.userName;
    }

    try {
      await call.join(joinOpts);
      // Intentionally do not call setLocalAudio(false) here.
      console.log(`[voice:${role}] joined successfully`, {
        roomUrl,
        sessionId: args.sessionId,
        roomName: args.roomName,
        local: call.participants()?.local,
        participantCount: Object.keys(call.participants() || {}).length,
      });
      console.log(`[voice:${role}] local audio enabled:`, call.localAudio());
      console.log(`[voice:${role}] remote volume default:`, this.remoteVolume());

      this.activeSessionId = args.sessionId ?? null;
      this.isJoined.set(true);
      this.syncMicFromCall();
      this.applyRemoteVolume(this.remoteVolume());

      // Attach any remote audio tracks already present (other side joined first).
      this.attachExistingRemoteAudio();
      return call;
    } catch (err) {
      console.error(`[voice:${role}] join failed:`, err);
      throw err;
    }
  }

  /**
   * Retry .play() on all remote audio elements under a user gesture
   * (same pattern as video unlockPlayback).
   */
  unlockRemoteAudio(): void {
    const els = [...this.remoteAudioEls.values()];
    console.log(`[voice:${this.roleTag}] unlockRemoteAudio`, {
      elementCount: els.length,
      remoteVolume: this.remoteVolume(),
    });
    if (els.length === 0) {
      // Gesture still counts for later tracks in some browsers; clear sticky flag
      // so UI can hide if tracks haven't arrived yet.
      this.needsAudioUnlock.set(false);
      return;
    }
    for (const el of els) {
      this.attemptPlay(el, 'unlock');
    }
  }

  async leave(): Promise<void> {
    const call = this.call;
    this.detachListeners();
    this.clearRemoteAudioElements();
    this.call = null;
    this.activeSessionId = null;
    this.isJoined.set(false);
    this.micMuted.set(true);
    this.needsAudioUnlock.set(false);
    if (!call) return;
    try {
      await call.leave();
    } catch {
      // ignore leave errors during teardown
    }
    try {
      call.destroy();
    } catch {
      // ignore
    }
  }

  /**
   * Coach / player mic toggle — wraps Daily `callObject.setLocalAudio(enabled)`.
   * enabled=true means unmuted (sending audio).
   */
  setLocalAudio(enabled: boolean): void {
    const call = this.call;
    if (!call || !this.isJoined()) return;
    call.setLocalAudio(enabled);
    this.micMuted.set(!enabled);
    console.log(`[voice:${this.roleTag}] setLocalAudio:`, enabled, 'localAudio():', call.localAudio());
  }

  toggleLocalAudio(): void {
    const call = this.call;
    if (!call || !this.isJoined()) return;
    const nextEnabled = !call.localAudio();
    this.setLocalAudio(nextEnabled);
    // Mic click is a user gesture — retry remote audio play if autoplay blocked it.
    this.unlockRemoteAudio();
  }

  /** How loud remote participants (coach/player) sound locally. */
  setRemoteVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.remoteVolume.set(clamped);
    this.applyRemoteVolume(clamped);
  }

  private attachExistingRemoteAudio(): void {
    const call = this.call;
    if (!call) return;
    const participants = call.participants();
    for (const [key, participant] of Object.entries(participants || {})) {
      if (key === 'local' || participant.local) continue;
      const track = participant.tracks?.audio?.persistentTrack
        ?? participant.tracks?.audio?.track
        ?? null;
      if (track && track.kind === 'audio') {
        this.attachRemoteAudioTrack(track, participant.session_id || key);
      }
    }
  }

  private attachRemoteAudioTrack(track: MediaStreamTrack, participantKey: string): void {
    let el = this.remoteAudioEls.get(participantKey);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      el.setAttribute('playsinline', 'true');
      el.setAttribute('data-daily-remote-audio', participantKey);
      el.style.display = 'none';
      document.body.appendChild(el);
      this.remoteAudioEls.set(participantKey, el);
      console.log(`[voice:${this.roleTag}] created remote <audio> element`, { participantKey });
    }

    const stream = new MediaStream([track]);
    el.srcObject = stream;
    el.volume = this.remoteVolume();
    console.log(`[voice:${this.roleTag}] remote <audio> volume:`, el.volume, {
      participantKey,
      signalVolume: this.remoteVolume(),
    });
    this.attemptPlay(el, 'track-started');
  }

  private attemptPlay(el: HTMLAudioElement, reason: string): void {
    console.log('[voice] remote audio track started, attempting play', {
      reason,
      role: this.roleTag,
      volume: el.volume,
      paused: el.paused,
      readyState: el.readyState,
    });
    void el
      .play()
      .then(() => {
        console.log('[voice] remote audio playing', { reason, role: this.roleTag, volume: el.volume });
        this.needsAudioUnlock.set(false);
      })
      .catch((err: unknown) => {
        console.error('[voice] remote audio play REJECTED:', err);
        this.needsAudioUnlock.set(true);
      });
  }

  private removeRemoteAudio(participantKey: string): void {
    const el = this.remoteAudioEls.get(participantKey);
    if (!el) return;
    try {
      el.pause();
      el.srcObject = null;
      el.remove();
    } catch {
      // ignore
    }
    this.remoteAudioEls.delete(participantKey);
  }

  private clearRemoteAudioElements(): void {
    for (const key of [...this.remoteAudioEls.keys()]) {
      this.removeRemoteAudio(key);
    }
  }

  private async logMicPermission(role: string): Promise<void> {
    try {
      if (!navigator.permissions?.query) {
        console.log(`[voice:${role}] mic permission API unavailable`);
        return;
      }
      const status = await navigator.permissions.query({
        name: 'microphone' as PermissionName,
      });
      console.log(`[voice:${role}] mic permission:`, status.state);
      status.onchange = () => {
        console.log(`[voice:${role}] mic permission changed:`, status.state);
      };
    } catch (err) {
      console.warn(`[voice:${role}] mic permission query failed:`, err);
    }
  }

  private applyRemoteVolume(volume: number): void {
    for (const el of this.remoteAudioEls.values()) {
      el.volume = volume;
      console.log(`[voice:${this.roleTag}] applied remote volume:`, el.volume);
    }
  }

  private syncMicFromCall(): void {
    const call = this.call;
    if (!call) {
      this.micMuted.set(true);
      return;
    }
    this.micMuted.set(!call.localAudio());
  }

  private roleTag = 'unknown';

  private readonly onParticipantUpdated = (ev: DailyEventObjectParticipant) => {
    if (ev.participant?.local) {
      this.syncMicFromCall();
    }
  };

  private readonly onParticipantJoined = (ev: DailyEventObjectParticipant) => {
    console.log(`[voice:${this.roleTag}] participant joined:`, {
      session_id: ev.participant?.session_id,
      user_name: ev.participant?.user_name,
      local: ev.participant?.local,
      participant: ev.participant,
    });
  };

  private readonly onParticipantLeft = (ev: DailyEventObjectParticipantLeft) => {
    console.log(`[voice:${this.roleTag}] participant left:`, {
      session_id: ev.participant?.session_id,
      user_name: ev.participant?.user_name,
      local: ev.participant?.local,
    });
    const key = ev.participant?.session_id;
    if (key) this.removeRemoteAudio(key);
  };

  private readonly onTrackStarted = (ev: DailyEventObjectTrack) => {
    if (ev.track?.kind !== 'audio' || ev.participant?.local) return;
    const key = ev.participant?.session_id || 'remote';
    console.log(`[voice:${this.roleTag}] remote audio track started`, {
      from: ev.participant?.user_name || key,
      trackId: ev.track.id,
    });
    this.attachRemoteAudioTrack(ev.track, key);
  };

  private readonly onTrackStopped = (ev: DailyEventObjectTrack) => {
    if (ev.track?.kind !== 'audio' || ev.participant?.local) return;
    const key = ev.participant?.session_id;
    if (key) this.removeRemoteAudio(key);
  };

  private readonly onJoinedMeeting = (ev?: DailyEventObjectParticipants) => {
    console.log(`[voice:${this.roleTag}] joined-meeting event`, {
      participants: ev?.participants ?? this.call?.participants(),
    });
    this.isJoined.set(true);
    this.syncMicFromCall();
    if (this.call) {
      console.log(`[voice:${this.roleTag}] local audio enabled:`, this.call.localAudio());
    }
    this.applyRemoteVolume(this.remoteVolume());
    this.attachExistingRemoteAudio();
  };

  private readonly onLeftMeeting = () => {
    console.log(`[voice:${this.roleTag}] left-meeting event`);
    this.isJoined.set(false);
    this.micMuted.set(true);
    this.activeSessionId = null;
    this.clearRemoteAudioElements();
  };

  private bindListeners(call: DailyCall, role: string): void {
    this.roleTag = role;
    call.on('participant-updated', this.onParticipantUpdated);
    call.on('participant-joined', this.onParticipantJoined);
    call.on('participant-left', this.onParticipantLeft);
    call.on('track-started', this.onTrackStarted);
    call.on('track-stopped', this.onTrackStopped);
    call.on('joined-meeting', this.onJoinedMeeting);
    call.on('left-meeting', this.onLeftMeeting);
  }

  private detachListeners(): void {
    const call = this.call;
    if (!call) return;
    call.off('participant-updated', this.onParticipantUpdated);
    call.off('participant-joined', this.onParticipantJoined);
    call.off('participant-left', this.onParticipantLeft);
    call.off('track-started', this.onTrackStarted);
    call.off('track-stopped', this.onTrackStopped);
    call.off('joined-meeting', this.onJoinedMeeting);
    call.off('left-meeting', this.onLeftMeeting);
  }
}
