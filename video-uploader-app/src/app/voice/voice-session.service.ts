import { Injectable, NgZone, inject, signal } from '@angular/core';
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
  private readonly zone = inject(NgZone);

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

  /** True while this tab is sharing its screen. */
  readonly isScreenSharing = signal(false);
  /** Local screen-share video track (for viewing own feed as main). */
  readonly localScreenStream = signal<MediaStream | null>(null);
  /**
   * Legacy single-slot remote screen (VOD live PiP). Prefers coach, then player.
   * Prefer role-keyed streams for stream_review dual-share.
   */
  readonly remoteScreenStream = signal<MediaStream | null>(null);
  /** Remote coach screen share, if that participant is sharing. */
  readonly remoteCoachScreen = signal<MediaStream | null>(null);
  /** Remote player screen share, if that participant is sharing. */
  readonly remotePlayerScreen = signal<MediaStream | null>(null);
  readonly screenShareError = signal<string | null>(null);
  /** Role this tab joined as — used to map local vs remote feeds. */
  readonly localRole = signal<'coach' | 'player' | null>(null);

  /** False on browsers that cannot capture a screen (e.g. iOS Safari). */
  get supportsScreenShare(): boolean {
    return DailyIframe.supportedBrowser().supportsScreenShare === true;
  }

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
    // userData.role lets the other side attribute screen-share tracks.
    const joinOpts: {
      url: string;
      userName?: string;
      userData?: { role: string };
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
    if (role === 'coach' || role === 'player') {
      joinOpts.userData = { role };
      this.localRole.set(role);
    } else {
      this.localRole.set(null);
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

      // Attach any remote tracks already present (other side joined first).
      this.attachExistingRemoteMedia();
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
    this.isScreenSharing.set(false);
    this.localScreenStream.set(null);
    this.remoteScreenStream.set(null);
    this.remoteCoachScreen.set(null);
    this.remotePlayerScreen.set(null);
    this.screenShareError.set(null);
    this.localRole.set(null);
    this.sessionIdToRole.clear();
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

  /**
   * Begin sharing a screen/window. Daily opens the browser's own picker, so
   * this resolves immediately — `isScreenSharing` flips on the
   * local-screen-share-started event once the coach has actually picked one.
   */
  startScreenShare(): void {
    const call = this.call;
    this.screenShareError.set(null);
    if (!call || !this.isJoined()) {
      this.screenShareError.set('Not connected to the live call yet.');
      return;
    }
    if (!this.supportsScreenShare) {
      this.screenShareError.set('This browser cannot share a screen.');
      return;
    }
    try {
      call.startScreenShare();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[voice:${this.roleTag}] startScreenShare failed:`, err);
      this.screenShareError.set(message);
    }
  }

  stopScreenShare(): void {
    const call = this.call;
    if (!call) return;
    try {
      call.stopScreenShare();
    } catch (err) {
      console.error(`[voice:${this.roleTag}] stopScreenShare failed:`, err);
    }
    this.isScreenSharing.set(false);
    this.localScreenStream.set(null);
  }

  /**
   * Screen feed for a role from this client's point of view:
   * local role → localScreenStream; otherwise the matching remote stream.
   */
  screenStreamForRole(role: 'coach' | 'player'): MediaStream | null {
    if (this.localRole() === role) {
      return this.localScreenStream();
    }
    return role === 'coach' ? this.remoteCoachScreen() : this.remotePlayerScreen();
  }

  /** True if that role currently has an active screen-share video track. */
  isRoleSharing(role: 'coach' | 'player'): boolean {
    return this.screenStreamForRole(role) != null;
  }

  /** Local mic track from the Daily call (for stream_review recording mix). */
  getLocalAudioTrack(): MediaStreamTrack | null {
    const local = this.call?.participants()?.local;
    const track =
      local?.tracks?.audio?.persistentTrack ?? local?.tracks?.audio?.track ?? null;
    return track && track.kind === 'audio' ? track : null;
  }

  /** Remote participants' live mic tracks (coach on the player client). */
  getRemoteAudioTracks(): MediaStreamTrack[] {
    const call = this.call;
    if (!call) return [];
    const tracks: MediaStreamTrack[] = [];
    for (const [key, participant] of Object.entries(call.participants() || {})) {
      if (key === 'local' || participant.local) continue;
      const track =
        participant.tracks?.audio?.persistentTrack ??
        participant.tracks?.audio?.track ??
        null;
      if (track && track.kind === 'audio' && track.readyState !== 'ended') {
        tracks.push(track);
      }
    }
    return tracks;
  }

  /** How loud remote participants (coach/player) sound locally. */
  setRemoteVolume(volume: number): void {
    const clamped = Math.max(0, Math.min(1, volume));
    this.remoteVolume.set(clamped);
    this.applyRemoteVolume(clamped);
  }

  /**
   * Pick up tracks that already exist because the other side joined first —
   * track-started only fires for tracks that start after we subscribe.
   */
  private attachExistingRemoteMedia(): void {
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

      this.rememberParticipantRole(participant);
      const screenTrack = participant.tracks?.screenVideo?.persistentTrack
        ?? participant.tracks?.screenVideo?.track
        ?? null;
      if (screenTrack && screenTrack.kind === 'video') {
        const role = this.resolveRemoteRole(participant);
        console.log(`[voice:${this.roleTag}] attaching in-progress remote screen share`, {
          role,
        });
        this.zone.run(() => {
          this.setRemoteScreenForRole(role, new MediaStream([screenTrack]));
        });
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
  /** Daily session_id → role, for dual screen-share attribution. */
  private readonly sessionIdToRole = new Map<string, 'coach' | 'player'>();

  private readonly onParticipantUpdated = (ev: DailyEventObjectParticipant) => {
    if (ev.participant?.local) {
      this.syncMicFromCall();
    }
    this.rememberParticipantRole(ev.participant);
  };

  private readonly onParticipantJoined = (ev: DailyEventObjectParticipant) => {
    console.log(`[voice:${this.roleTag}] participant joined:`, {
      session_id: ev.participant?.session_id,
      user_name: ev.participant?.user_name,
      local: ev.participant?.local,
      userData: ev.participant?.userData,
      participant: ev.participant,
    });
    this.rememberParticipantRole(ev.participant);
  };

  private readonly onParticipantLeft = (ev: DailyEventObjectParticipantLeft) => {
    console.log(`[voice:${this.roleTag}] participant left:`, {
      session_id: ev.participant?.session_id,
      user_name: ev.participant?.user_name,
      local: ev.participant?.local,
    });
    const key = ev.participant?.session_id;
    if (key) {
      this.removeRemoteAudio(key);
      const role = this.sessionIdToRole.get(key);
      this.sessionIdToRole.delete(key);
      if (role) {
        this.zone.run(() => this.clearRemoteScreenForRole(role));
      }
    }
  };

  private readonly onTrackStarted = (ev: DailyEventObjectTrack) => {
    if (ev.type === 'screenVideo') {
      this.zone.run(() => {
        if (ev.participant?.local) {
          this.isScreenSharing.set(true);
          this.localScreenStream.set(ev.track ? new MediaStream([ev.track]) : null);
          return;
        }
        const role = this.resolveRemoteRole(ev.participant);
        console.log(`[voice:${this.roleTag}] remote screen share started`, {
          from: ev.participant?.user_name || ev.participant?.session_id,
          role,
          trackId: ev.track?.id,
        });
        const stream = ev.track ? new MediaStream([ev.track]) : null;
        this.setRemoteScreenForRole(role, stream);
      });
      return;
    }

    if (ev.track?.kind !== 'audio' || ev.participant?.local) return;
    const key = ev.participant?.session_id || 'remote';
    console.log(`[voice:${this.roleTag}] remote audio track started`, {
      from: ev.participant?.user_name || key,
      trackId: ev.track.id,
    });
    this.attachRemoteAudioTrack(ev.track, key);
  };

  private readonly onTrackStopped = (ev: DailyEventObjectTrack) => {
    if (ev.type === 'screenVideo') {
      this.zone.run(() => {
        if (ev.participant?.local) {
          this.isScreenSharing.set(false);
          this.localScreenStream.set(null);
        } else {
          const role = this.resolveRemoteRole(ev.participant);
          console.log(`[voice:${this.roleTag}] remote screen share stopped`, { role });
          this.clearRemoteScreenForRole(role);
        }
      });
      return;
    }

    if (ev.track?.kind !== 'audio' || ev.participant?.local) return;
    const key = ev.participant?.session_id;
    if (key) this.removeRemoteAudio(key);
  };

  /** Fired once the user actually picks a screen in the browser dialog. */
  private readonly onLocalScreenShareStarted = () => {
    console.log(`[voice:${this.roleTag}] local screen share started`);
    this.zone.run(() => this.isScreenSharing.set(true));
  };

  /** Covers the browser's own "Stop sharing" bar as well as our button. */
  private readonly onLocalScreenShareStopped = () => {
    console.log(`[voice:${this.roleTag}] local screen share stopped`);
    this.zone.run(() => {
      this.isScreenSharing.set(false);
      this.localScreenStream.set(null);
    });
  };

  /** The user dismissed the picker without choosing anything. */
  private readonly onLocalScreenShareCanceled = () => {
    console.log(`[voice:${this.roleTag}] local screen share canceled`);
    this.zone.run(() => {
      this.isScreenSharing.set(false);
      this.localScreenStream.set(null);
    });
  };

  private rememberParticipantRole(
    participant: { session_id?: string; local?: boolean; userData?: unknown } | undefined
  ): void {
    if (!participant || participant.local || !participant.session_id) return;
    const role = this.roleFromUserData(participant.userData);
    if (role) {
      this.sessionIdToRole.set(participant.session_id, role);
    }
  }

  private roleFromUserData(userData: unknown): 'coach' | 'player' | null {
    if (!userData || typeof userData !== 'object') return null;
    const role = (userData as { role?: string }).role;
    return role === 'coach' || role === 'player' ? role : null;
  }

  private resolveRemoteRole(
    participant: { session_id?: string; userData?: unknown } | null | undefined
  ): 'coach' | 'player' {
    const fromData = this.roleFromUserData(participant?.userData);
    if (fromData) {
      if (participant?.session_id) {
        this.sessionIdToRole.set(participant.session_id, fromData);
      }
      return fromData;
    }
    if (participant?.session_id) {
      const mapped = this.sessionIdToRole.get(participant.session_id);
      if (mapped) return mapped;
    }
    // 1:1 fallback when userData isn't available yet.
    return this.localRole() === 'coach' ? 'player' : 'coach';
  }

  private setRemoteScreenForRole(
    role: 'coach' | 'player',
    stream: MediaStream | null
  ): void {
    if (role === 'coach') {
      this.remoteCoachScreen.set(stream);
    } else {
      this.remotePlayerScreen.set(stream);
    }
    this.syncLegacyRemoteScreenStream();
  }

  private clearRemoteScreenForRole(role: 'coach' | 'player'): void {
    this.setRemoteScreenForRole(role, null);
  }

  private syncLegacyRemoteScreenStream(): void {
    this.remoteScreenStream.set(
      this.remoteCoachScreen() ?? this.remotePlayerScreen() ?? null
    );
  }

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
    this.attachExistingRemoteMedia();
  };

  private readonly onLeftMeeting = () => {
    console.log(`[voice:${this.roleTag}] left-meeting event`);
    this.zone.run(() => {
      this.isJoined.set(false);
      this.micMuted.set(true);
      this.activeSessionId = null;
      this.isScreenSharing.set(false);
      this.localScreenStream.set(null);
      this.remoteScreenStream.set(null);
      this.remoteCoachScreen.set(null);
      this.remotePlayerScreen.set(null);
      this.localRole.set(null);
      this.sessionIdToRole.clear();
    });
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
    call.on('local-screen-share-started', this.onLocalScreenShareStarted);
    call.on('local-screen-share-stopped', this.onLocalScreenShareStopped);
    call.on('local-screen-share-canceled', this.onLocalScreenShareCanceled);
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
    call.off('local-screen-share-started', this.onLocalScreenShareStarted);
    call.off('local-screen-share-stopped', this.onLocalScreenShareStopped);
    call.off('local-screen-share-canceled', this.onLocalScreenShareCanceled);
  }
}
