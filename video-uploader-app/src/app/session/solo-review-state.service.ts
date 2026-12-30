import { Injectable, inject } from '@angular/core';
import { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ReviewSession, SoloReviewState, SoloReviewStroke } from '../sessions/session.model';
import { SessionsService } from '../sessions/sessions.service';

const MAX_SEEKS = 200;

/**
 * Keeps the solo review snapshot on the session row up to date while the
 * review is open. Notes and flags stay in session_notes. Saved drawing
 * markers stay in explanations.
 */
@Injectable({ providedIn: 'root' })
export class SoloReviewStateService {
  private readonly auth = inject(AuthService);
  private readonly notifications = inject(NotificationsService);
  private readonly sessions = inject(SessionsService);
  private sessionId: string | null = null;
  private state: SoloReviewState | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  begin(session: ReviewSession): void {
    if (session.session_type !== 'solo_recording') return;
    const existing = session.review_state;
    this.sessionId = session.id;
    this.state = {
      videoUrl: session.video_url ?? null,
      youtubeVideoId: session.youtube_video_id ?? null,
      startedAt: existing?.startedAt || new Date().toISOString(),
      durationSeconds: existing?.durationSeconds ?? 0,
      endedAt: existing?.endedAt ?? null,
      currentTime: existing?.currentTime ?? 0,
      playing: existing?.playing ?? false,
      sessionPaused: existing?.sessionPaused ?? false,
      pauseUsed: existing?.pauseUsed ?? false,
      pausedAt: existing?.pausedAt ?? null,
      pauseExpiresAt: existing?.pauseExpiresAt ?? null,
      continueLaterSavedAt: existing?.continueLaterSavedAt ?? null,
      partNumber: existing?.partNumber,
      continuedFrom: existing?.continuedFrom,
      continuedTo: existing?.continuedTo,
      playbackRate: existing?.playbackRate ?? 1,
      seeks: existing?.seeks ?? [],
      strokes: existing?.strokes ?? [],
      zoom: existing?.zoom ?? null,
      loop: existing?.loop ?? null,
    };
    const coachId = this.auth.user()?.id;
    if (coachId === session.coach_id) {
      void this.notifications
        .markSoloUploadReadyRead(session.id, coachId)
        .catch((err) => console.warn('[solo-review] mark upload notification read failed', err));
    }
    this.queue(true);
  }

  snapshot(): SoloReviewState | null {
    if (!this.state) return null;
    return {
      ...this.state,
      seeks: this.state.seeks.map((seek) => ({ ...seek })),
      strokes: this.state.strokes.map((stroke) => ({
        ...stroke,
        points: stroke.points.map((point) => ({ ...point })),
      })),
    };
  }

  noteDuration(sessionId: string, durationSeconds: number): void {
    const state = this.ready(sessionId);
    if (!state || !Number.isFinite(durationSeconds)) return;
    state.durationSeconds = Math.max(0, durationSeconds);
    this.queue(false);
  }

  noteSessionPaused(sessionId: string, paused: boolean): void {
    const state = this.ready(sessionId);
    if (!state) return;
    state.sessionPaused = paused;
    this.queue(true);
  }

  async setSessionPaused(sessionId: string, paused: boolean): Promise<void> {
    const state = this.ready(sessionId);
    if (!state) throw new Error('Solo Review state is not ready.');
    const previousValue = state.sessionPaused;
    state.sessionPaused = paused;
    try {
      await this.flush(true);
    } catch (err) {
      state.sessionPaused = previousValue;
      throw err;
    }
  }

  async pauseOnce(sessionId: string): Promise<SoloReviewState> {
    const state = this.ready(sessionId);
    if (!state) throw new Error('Solo Review state is not ready.');
    if (state.pauseUsed) throw new Error('This Record session has already been paused.');

    await this.flush();
    const savedState = await this.sessions.pauseRecordSession(sessionId);
    this.state = { ...state, ...savedState };
    return this.state;
  }

  async markContinueLaterSaved(sessionId: string): Promise<void> {
    const state = this.ready(sessionId);
    if (!state) throw new Error('Solo Review state is not ready.');
    state.continueLaterSavedAt = new Date().toISOString();
    const snapshot = this.snapshot();
    if (!snapshot) throw new Error('Solo Review state is not ready.');
    await this.sessions.saveSoloReviewState(sessionId, snapshot, true);
  }

  noteTransport(
    sessionId: string,
    patch: { currentTime: number; playing: boolean; playbackRate: number },
    options: { seek?: boolean; prompt?: boolean } = {}
  ): void {
    const state = this.ready(sessionId);
    if (!state) return;
    state.currentTime = patch.currentTime;
    state.playing = patch.playing;
    state.playbackRate = patch.playbackRate;
    if (options.seek) this.pushSeek(state, patch.currentTime);
    this.queue(!!options.prompt || !!options.seek);
  }

  noteZoom(
    sessionId: string,
    zoom: { scale: number; originX: number; originY: number } | null
  ): void {
    const state = this.ready(sessionId);
    if (!state) return;
    state.zoom = zoom;
    this.queue(true);
  }

  noteLoop(sessionId: string, loop: { start: number; end: number } | null): void {
    const state = this.ready(sessionId);
    if (!state) return;
    state.loop = loop;
    this.queue(true);
  }

  noteStrokes(sessionId: string, strokes: SoloReviewStroke[]): void {
    const state = this.ready(sessionId);
    if (!state) return;
    state.strokes = strokes;
    this.queue(true);
  }

  async finish(sessionId: string, durationSeconds: number): Promise<void> {
    const state = this.ready(sessionId);
    if (!state) return;
    state.endedAt = new Date().toISOString();
    state.sessionPaused = false;
    state.playing = false;
    if (Number.isFinite(durationSeconds)) state.durationSeconds = Math.max(0, durationSeconds);
    await this.flush(true);
  }

  async flush(throwOnError = false): Promise<void> {
    if (this.writeTimer != null) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!this.sessionId || !this.state) return;
    const sessionId = this.sessionId;
    const snapshot: SoloReviewState = {
      ...this.state,
      seeks: this.state.seeks.slice(),
      strokes: this.state.strokes.map((stroke) => ({
        ...stroke,
        points: stroke.points.map((point) => ({ ...point })),
      })),
    };
    await this.sessions.saveSoloReviewState(sessionId, snapshot, throwOnError);
  }

  private ready(sessionId: string): SoloReviewState | null {
    if (!this.state || this.sessionId !== sessionId) return null;
    return this.state;
  }

  private pushSeek(state: SoloReviewState, currentTime: number): void {
    const last = state.seeks[state.seeks.length - 1];
    if (last && Math.abs(last.currentTime - currentTime) < 0.25) {
      last.currentTime = currentTime;
      last.at = new Date().toISOString();
      return;
    }
    state.seeks = [...state.seeks, { at: new Date().toISOString(), currentTime }].slice(-MAX_SEEKS);
  }

  /** Position ticks coalesce. Seeks, pauses, and drawing changes write promptly. */
  private queue(prompt: boolean): void {
    if (prompt) {
      if (this.writeTimer != null) clearTimeout(this.writeTimer);
      this.writeTimer = setTimeout(() => void this.flush(), 250);
      return;
    }
    if (this.writeTimer != null) return;
    this.writeTimer = setTimeout(() => void this.flush(), 1000);
  }
}
