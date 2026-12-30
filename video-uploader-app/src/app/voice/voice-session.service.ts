import { Injectable, NgZone, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import DailyIframe, {
  DailyCall,
  DailyEventObjectParticipant,
  DailyEventObjectParticipantLeft,
  DailyEventObjectTrack,
  DailyEventObjectParticipants,
  DailyEventObjectActiveSpeakerChange,
  DailyParticipantPermissionsCanSendValues,
} from '@daily-co/daily-js';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import { AuthService } from '../auth/auth.service';
import { VOICE_ENABLED } from './voice.config';

/** One currently-active screen-share track (local or remote). */
export interface ActiveScreenShare {
  /** App profile userId when known; otherwise `daily:{session_id}`. */
  userId: string;
  dailySessionId: string;
  displayName: string;
  role: 'coach' | 'player';
  stream: MediaStream;
  local: boolean;
}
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
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);

  /** Mirrors voice.config — components use this to hide mic/volume UI. */
  readonly enabled = VOICE_ENABLED;

  /** True after Daily reports a joined meeting with an attached call object. */
  readonly isJoined = signal(false);
  /** True when local mic is muted (not sending audio). */
  readonly micMuted = signal(true);
  /** App userIds the coach has force-muted this call (presence-card overlay). */
  readonly forceMutedUserIds = signal<ReadonlySet<string>>(new Set());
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
  /** Every active screenVideo track for the dynamic multi-streamer switcher. */
  readonly activeScreenShares = signal<ActiveScreenShare[]>([]);
  readonly screenShareError = signal<string | null>(null);
  /** Role this tab joined as — used to map local vs remote feeds. */
  readonly localRole = signal<'coach' | 'player' | null>(null);
  /** Active Daily speaker peer. Updated directly by the existing call-object audio events. */
  readonly activeSpeakerPeerId = signal<string | null>(null);
  readonly activeSpeakerUserId = signal<string | null>(null);
  readonly activeSpeakerRole = signal<'coach' | 'player' | null>(null);
  private activeSpeakerClearTimer: ReturnType<typeof setTimeout> | null = null;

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
    userId?: string;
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

      if (!args.userId) {
        throw new Error('userId is required to join voice');
      }

      const endpoint = `${API_BASE_URL}/sessions/${args.sessionId}/voice-token`;
      const accessToken = await this.auth.getAccessToken();
      if (!accessToken) throw new Error('Sign in before joining voice.');
      console.log(`[voice:${role}] requesting meeting token`, {
        endpoint,
        sessionId: args.sessionId,
        userId: args.userId,
      });

      let body: {
        url?: string;
        name?: string;
        token?: string;
        session_id?: string;
        is_owner?: boolean;
        role?: string;
        error?: string;
      };
      try {
        body = await firstValueFrom(this.http.post<typeof body>(
          endpoint,
          {
          user_id: args.userId,
          user_name: args.userName || undefined,
          },
          { headers: { Authorization: `Bearer ${accessToken}` } }
        ));
      } catch (error) {
        const responseBody =
          error instanceof HttpErrorResponse && error.error && typeof error.error === 'object'
            ? (error.error as { error?: unknown })
            : null;
        const message =
          typeof responseBody?.error === 'string'
            ? responseBody.error
            : error instanceof Error
              ? error.message
              : 'Voice token request failed.';
        throw new Error(message);
      }

      console.log(`[voice:${role}] voice-token response`, {
        status: 200,
        sessionIdSent: args.sessionId,
        sessionIdReturned: body.session_id,
        roomName: body.name,
        roomUrl: body.url,
        isOwner: body.is_owner,
        hasToken: !!body.token,
        error: body.error,
      });

      if (!body.url || !body.token) {
        throw new Error(body.error || 'Voice token response was incomplete.');
      }

      if (body.session_id && body.session_id !== args.sessionId) {
        console.error(`[voice:${role}] SESSION ID MISMATCH from API`, {
          sent: args.sessionId,
          returned: body.session_id,
        });
      }

      await this.joinRoom({
        url: body.url,
        token: body.token,
        userName: args.userName,
        userId: args.userId,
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

  /** Join a Daily room URL with a meeting token from /voice-token. */
  async joinRoom(args: {
    url: string;
    token?: string;
    userName?: string;
    userId?: string;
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
      userId: args.userId,
      hasToken: !!args.token,
    });

    // startAudioOff: false → do NOT mute local mic by default after join.
    // userData carries role + app userId so coach presence cards can map to Daily participants.
    const joinOpts: {
      url: string;
      token?: string;
      userName?: string;
      userData?: { role: string; userId?: string };
      startVideoOff: boolean;
      startAudioOff: boolean;
    } = {
      url: roomUrl,
      startVideoOff: true,
      startAudioOff: false,
    };
    if (args.token) {
      joinOpts.token = args.token;
    }
    if (args.userName) {
      joinOpts.userName = args.userName;
    }
    if (role === 'coach' || role === 'player') {
      joinOpts.userData = {
        role,
        ...(args.userId ? { userId: args.userId } : {}),
      };
      this.localRole.set(role);
      this.localUserId = args.userId?.trim() || null;
      this.localUserName = args.userName?.trim() || null;
    } else {
      this.localRole.set(null);
      this.localUserId = null;
      this.localUserName = null;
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
    if (this.activeSpeakerClearTimer != null) {
      clearTimeout(this.activeSpeakerClearTimer);
      this.activeSpeakerClearTimer = null;
    }
    this.activeSpeakerPeerId.set(null);
    this.activeSpeakerUserId.set(null);
    this.activeSpeakerRole.set(null);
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
    this.activeScreenShares.set([]);
    this.screenShareError.set(null);
    this.localRole.set(null);
    this.localUserId = null;
    this.localUserName = null;
    this.sessionIdToRole.clear();
    this.userIdToDailySessionId.clear();
    this.screenAllowedUserIds.clear();
    this.forceMutedUserIds.set(new Set());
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

  /** Resolve Daily participant session_id for an app profile userId. */
  findDailySessionIdForUser(userId: string): string | null {
    const mapped = this.userIdToDailySessionId.get(userId);
    if (mapped) return mapped;
    const call = this.call;
    if (!call) return null;
    const parts = call.participants() || {};
    for (const p of Object.values(parts)) {
      if (!p || p.local) continue;
      const uid = this.userIdFromUserData(p.userData);
      if (uid === userId && p.session_id) {
        this.userIdToDailySessionId.set(userId, p.session_id);
        return p.session_id;
      }
    }
    return null;
  }

  /**
   * Coach-only: eject a remote player from the Daily call.
   * Uses updateParticipant(..., { eject: true }) per Daily docs.
   */
  ejectRemoteParticipant(userId: string): void {
    const call = this.call;
    if (!call || !this.isJoined()) {
      throw new Error('Not connected to the live call.');
    }
    const dailySessionId = this.findDailySessionIdForUser(userId);
    if (!dailySessionId) {
      throw new Error('That player is not in the voice call yet.');
    }
    call.updateParticipant(dailySessionId, { eject: true });
    this.userIdToDailySessionId.delete(userId);
    this.clearForceMuted(userId);
  }

  /**
   * Coach-only: force-mute a remote player (setAudio false + strip audio from canSend).
   * Keeps screenVideo in canSend when "Allow to Stream" is granted.
   * Player may unmute themselves later — expected Daily behavior.
   */
  forceMuteRemoteParticipant(userId: string): void {
    const call = this.call;
    if (!call || !this.isJoined()) {
      throw new Error('Not connected to the live call.');
    }
    const dailySessionId = this.findDailySessionIdForUser(userId);
    if (!dailySessionId) {
      throw new Error('That player is not in the voice call yet.');
    }
    call.updateParticipant(dailySessionId, {
      setAudio: false,
      updatePermissions: {
        canSend: this.buildCanSendList(userId, { audio: false }),
      },
    });
    this.forceMutedUserIds.update((prev) => {
      const next = new Set(prev);
      next.add(userId);
      return next;
    });
  }

  /**
   * Coach-only: grant or revoke Daily screen-share send permission (`screenVideo`).
   * Revoking also stops an in-progress remote share.
   */
  setRemoteScreenSendAllowed(userId: string, allowed: boolean): void {
    const call = this.call;
    if (!call || !this.isJoined()) return;
    const dailySessionId = this.findDailySessionIdForUser(userId);
    if (!dailySessionId) return;

    if (allowed) {
      this.screenAllowedUserIds.add(userId);
    } else {
      this.screenAllowedUserIds.delete(userId);
    }

    const audioAllowed = !this.forceMutedUserIds().has(userId);
    const update: {
      updatePermissions: { canSend: DailyParticipantPermissionsCanSendValues[] };
      setScreenShare?: false;
    } = {
      updatePermissions: {
        canSend: this.buildCanSendList(userId, { audio: audioAllowed }),
      },
    };
    if (!allowed) {
      update.setScreenShare = false;
    }
    call.updateParticipant(dailySessionId, update);
  }

  private clearForceMuted(userId: string): void {
    if (!this.forceMutedUserIds().has(userId)) return;
    this.forceMutedUserIds.update((prev) => {
      const next = new Set(prev);
      next.delete(userId);
      return next;
    });
  }

  /** Build Daily canSend list from screen-allow + optional audio flag. */
  private buildCanSendList(
    userId: string,
    opts: { audio: boolean }
  ): DailyParticipantPermissionsCanSendValues[] {
    const canSend: DailyParticipantPermissionsCanSendValues[] = [];
    if (opts.audio) canSend.push('audio');
    if (this.screenAllowedUserIds.has(userId)) {
      canSend.push('screenVideo', 'screenAudio');
    }
    return canSend;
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
    this.removeActiveShareByLocal();
  }

  /** Screen MediaStream for a sharer feed id (app userId or daily:…). */
  screenStreamForUser(userId: string): MediaStream | null {
    return this.activeScreenShares().find((s) => s.userId === userId)?.stream ?? null;
  }

  /**
   * Screen feed for a role (first match). Prefer screenStreamForUser for multi-player.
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

  isUserSharing(userId: string): boolean {
    return this.screenStreamForUser(userId) != null;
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

      this.rememberParticipantIdentity(participant);
      const screenTrack = participant.tracks?.screenVideo?.persistentTrack
        ?? participant.tracks?.screenVideo?.track
        ?? null;
      if (screenTrack && screenTrack.kind === 'video') {
        console.log(`[voice:${this.roleTag}] attaching in-progress remote screen share`, {
          session_id: participant.session_id || key,
        });
        this.zone.run(() => {
          this.upsertActiveShare(
            this.buildRemoteShare(participant, new MediaStream([screenTrack]))
          );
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
  /** App profile userId → Daily participant session_id. */
  private readonly userIdToDailySessionId = new Map<string, string>();
  /** App userIds currently allowed to send screenVideo (coach-granted). */
  private readonly screenAllowedUserIds = new Set<string>();
  private localUserId: string | null = null;
  private localUserName: string | null = null;

  private readonly onActiveSpeakerChange = (
    ev: DailyEventObjectActiveSpeakerChange
  ) => {
    const peerId = ev.activeSpeaker?.peerId?.trim() || null;
    if (this.activeSpeakerClearTimer != null) {
      clearTimeout(this.activeSpeakerClearTimer);
      this.activeSpeakerClearTimer = null;
    }

    if (!peerId) {
      // Daily can briefly alternate to an empty peer; retain for one tick to avoid flicker.
      this.activeSpeakerClearTimer = setTimeout(() => {
        this.zone.run(() => {
          this.activeSpeakerPeerId.set(null);
          this.activeSpeakerUserId.set(null);
          this.activeSpeakerRole.set(null);
        });
      }, 120);
      return;
    }

    let role: 'coach' | 'player' | null = null;
    let userId: string | null = null;
    const participants = this.call?.participants() || {};
    const participant = (Object.values(participants).find(
      (p) => (p as { session_id?: string })?.session_id === peerId
    ) ?? null) as
      | { session_id?: string; local?: boolean; userData?: unknown }
      | null;
    if (participant) {
      role = this.roleFromUserData(participant.userData) ??
        (participant.local ? this.localRole() : null);
      userId = this.userIdFromUserData(participant.userData);
      if (!userId && participant.local) userId = this.localUserId;
    } else if (peerId === 'local') {
      role = this.localRole();
      userId = this.localUserId;
    }

    this.zone.run(() => {
      this.activeSpeakerPeerId.set(peerId);
      this.activeSpeakerUserId.set(userId);
      this.activeSpeakerRole.set(role);
    });
  };

  private readonly onParticipantUpdated = (ev: DailyEventObjectParticipant) => {
    if (ev.participant?.local) {
      this.syncMicFromCall();
    }
    this.rememberParticipantIdentity(ev.participant);
  };

  private readonly onParticipantJoined = (ev: DailyEventObjectParticipant) => {
    console.log(`[voice:${this.roleTag}] participant joined:`, {
      session_id: ev.participant?.session_id,
      user_name: ev.participant?.user_name,
      local: ev.participant?.local,
      userData: ev.participant?.userData,
      participant: ev.participant,
    });
    this.rememberParticipantIdentity(ev.participant);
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
      this.sessionIdToRole.delete(key);
      const userId = this.userIdFromUserData(ev.participant?.userData);
      if (userId) {
        this.userIdToDailySessionId.delete(userId);
        this.clearForceMuted(userId);
        this.screenAllowedUserIds.delete(userId);
      } else {
        for (const [uid, sid] of [...this.userIdToDailySessionId.entries()]) {
          if (sid === key) {
            this.userIdToDailySessionId.delete(uid);
            this.clearForceMuted(uid);
            this.screenAllowedUserIds.delete(uid);
          }
        }
      }
      this.zone.run(() => this.removeActiveShareByDailySessionId(key));
    }
  };

  private readonly onTrackStarted = (ev: DailyEventObjectTrack) => {
    if (ev.type === 'screenVideo') {
      this.zone.run(() => {
        if (ev.participant?.local) {
          this.isScreenSharing.set(true);
          const stream = ev.track ? new MediaStream([ev.track]) : null;
          this.localScreenStream.set(stream);
          if (stream) {
            this.upsertActiveShare(this.buildLocalShare(stream, ev.participant?.session_id));
          }
          return;
        }
        console.log(`[voice:${this.roleTag}] remote screen share started`, {
          from: ev.participant?.user_name || ev.participant?.session_id,
          trackId: ev.track?.id,
        });
        const stream = ev.track ? new MediaStream([ev.track]) : null;
        if (stream && ev.participant) {
          this.upsertActiveShare(this.buildRemoteShare(ev.participant, stream));
        }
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
          this.removeActiveShareByLocal();
        } else if (ev.participant?.session_id) {
          console.log(`[voice:${this.roleTag}] remote screen share stopped`, {
            session_id: ev.participant.session_id,
          });
          this.removeActiveShareByDailySessionId(ev.participant.session_id);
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
      this.removeActiveShareByLocal();
    });
  };

  /** The user dismissed the picker without choosing anything. */
  private readonly onLocalScreenShareCanceled = () => {
    console.log(`[voice:${this.roleTag}] local screen share canceled`);
    this.zone.run(() => {
      this.isScreenSharing.set(false);
      this.localScreenStream.set(null);
      this.removeActiveShareByLocal();
    });
  };

  private rememberParticipantIdentity(
    participant: { session_id?: string; local?: boolean; userData?: unknown } | undefined
  ): void {
    if (!participant || participant.local || !participant.session_id) return;
    const role = this.roleFromUserData(participant.userData);
    if (role) {
      this.sessionIdToRole.set(participant.session_id, role);
    }
    const userId = this.userIdFromUserData(participant.userData);
    if (userId) {
      this.userIdToDailySessionId.set(userId, participant.session_id);
    }
  }

  private userIdFromUserData(userData: unknown): string | null {
    if (!userData || typeof userData !== 'object') return null;
    const userId = (userData as { userId?: string }).userId;
    return typeof userId === 'string' && userId.trim() ? userId.trim() : null;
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

  private feedIdForParticipant(participant: {
    session_id?: string;
    userData?: unknown;
  }): string {
    const userId = this.userIdFromUserData(participant.userData);
    if (userId) return userId;
    if (participant.session_id) return `daily:${participant.session_id}`;
    return `daily:unknown-${Date.now()}`;
  }

  private buildLocalShare(
    stream: MediaStream,
    dailySessionId?: string
  ): ActiveScreenShare {
    const sid =
      dailySessionId ||
      this.call?.participants()?.local?.session_id ||
      'local';
    const role = this.localRole() ?? 'coach';
    const userId =
      this.localUserId ||
      (role === 'coach' ? 'role:coach' : 'role:player');
    return {
      userId,
      dailySessionId: sid,
      displayName: this.localUserName || (role === 'coach' ? 'Coach' : 'Player'),
      role,
      stream,
      local: true,
    };
  }

  private buildRemoteShare(
    participant: {
      session_id?: string;
      user_name?: string;
      userData?: unknown;
    },
    stream: MediaStream
  ): ActiveScreenShare {
    this.rememberParticipantIdentity(participant);
    const role = this.resolveRemoteRole(participant);
    const userId = this.feedIdForParticipant(participant);
    return {
      userId,
      dailySessionId: participant.session_id || userId,
      displayName: participant.user_name?.trim() || (role === 'coach' ? 'Coach' : 'Player'),
      role,
      stream,
      local: false,
    };
  }

  private upsertActiveShare(share: ActiveScreenShare): void {
    this.activeScreenShares.update((prev) => {
      const without = prev.filter(
        (s) =>
          s.userId !== share.userId && s.dailySessionId !== share.dailySessionId
      );
      return [...without, share];
    });
    this.syncLegacyRoleScreens();
  }

  private removeActiveShareByDailySessionId(dailySessionId: string): void {
    this.activeScreenShares.update((prev) =>
      prev.filter((s) => s.dailySessionId !== dailySessionId)
    );
    this.syncLegacyRoleScreens();
  }

  private removeActiveShareByLocal(): void {
    this.activeScreenShares.update((prev) => prev.filter((s) => !s.local));
    this.syncLegacyRoleScreens();
  }

  /** Keep role-keyed + legacy PiP streams in sync with activeScreenShares. */
  private syncLegacyRoleScreens(): void {
    const shares = this.activeScreenShares();
    const remoteCoach =
      shares.find((s) => !s.local && s.role === 'coach')?.stream ?? null;
    const remotePlayer =
      shares.find((s) => !s.local && s.role === 'player')?.stream ?? null;
    this.remoteCoachScreen.set(remoteCoach);
    this.remotePlayerScreen.set(remotePlayer);
    this.remoteScreenStream.set(remoteCoach ?? remotePlayer ?? null);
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
      this.activeSpeakerPeerId.set(null);
      this.activeSpeakerUserId.set(null);
      this.activeSpeakerRole.set(null);
      this.localScreenStream.set(null);
      this.remoteScreenStream.set(null);
      this.remoteCoachScreen.set(null);
      this.remotePlayerScreen.set(null);
      this.activeScreenShares.set([]);
      this.localRole.set(null);
      this.localUserId = null;
      this.localUserName = null;
      this.sessionIdToRole.clear();
      this.screenAllowedUserIds.clear();
    });
    this.clearRemoteAudioElements();
  };

  private bindListeners(call: DailyCall, role: string): void {
    this.roleTag = role;
    call.on('active-speaker-change', this.onActiveSpeakerChange);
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
    call.off('active-speaker-change', this.onActiveSpeakerChange);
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
