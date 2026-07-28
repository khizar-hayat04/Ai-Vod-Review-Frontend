import {
  Component,
  OnInit,
  OnDestroy,
  AfterViewChecked,
  ViewChild,
  ElementRef,
  ChangeDetectorRef,
  inject,
  computed,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SessionsService } from '../sessions/sessions.service';
import { SessionSyncService } from '../sessions/session-sync.service';
import { ReviewSession, SessionStatus } from '../sessions/session.model';
import {
  DrawToolSync,
  FlagCategorySync,
  SessionSyncEvent,
  SyncPoint,
} from '../sessions/session-sync.model';
import { VoiceSessionService } from '../voice/voice-session.service';
import { AuthService } from '../auth/auth.service';
import { ExplanationsService, ExplanationRow, explanationDisplayTitle } from '../sessions/explanations.service';
import { ExplanationDrawEventPayload } from '../sessions/explanation.model';
import { SessionNotesService } from '../sessions/session-notes.service';

interface WatchStroke {
  tool: DrawToolSync;
  color: string;
  points: SyncPoint[];
}

interface WatchAnnotation {
  id: string;
  timestamp: number;
  category: FlagCategorySync;
  text: string;
  kind: 'note' | 'flag';
}

type AnnotationFilter = 'all' | FlagCategorySync;

@Component({
  selector: 'app-session-watch',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './session-watch.component.html',
  styleUrl: './session-watch.component.css',
})
export class SessionWatchComponent implements OnInit, OnDestroy, AfterViewChecked {
  @ViewChild('videoEl') videoElRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('canvasEl') canvasElRef?: ElementRef<HTMLCanvasElement>;
  @ViewChild('videoWrapper') videoWrapperRef?: ElementRef<HTMLDivElement>;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly sessionSync = inject(SessionSyncService);
  readonly voice = inject(VoiceSessionService);
  private readonly auth = inject(AuthService);
  private readonly explanations = inject(ExplanationsService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly cdr = inject(ChangeDetectorRef);

  readonly session = signal<ReviewSession | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);

  readonly status = computed<SessionStatus | null>(() => this.session()?.status ?? null);
  readonly isWaiting = computed(() => this.status() === 'awaiting_coach_accept');
  readonly isDeclined = computed(() => this.status() === 'declined');
  readonly isCompleted = computed(() => this.status() === 'completed');
  readonly isReviewing = computed(() => this.status() === 'reviewing');
  readonly showWaitingOverlay = computed(
    () => this.isWaiting() && !this.isCompleted() && !this.isReviewing()
  );
  /** True until the player clicks once to unlock autoplay for this video element. */
  readonly needsPlaybackUnlock = signal(true);
  readonly playBlockedMessage = signal<string | null>(null);
  /** Latest heads-up from coach while waiting (coach_message broadcast). */
  readonly coachMessage = signal<string | null>(null);
  /** Async review: explanation audio + draw replay in progress (includes paused). */
  readonly explanationPlaying = signal(false);
  readonly explanationPaused = signal(false);
  readonly explanationRate = signal(1);
  explanationElapsedSec = 0;
  explanationTotalSec = 0;
  readonly leavingSession = signal(false);
  readonly leaveError = signal<string | null>(null);

  readonly explanationRates = [1, 1.5, 2] as const;

  get explanationProgressPct(): number {
    if (this.explanationTotalSec <= 0) return 0;
    return Math.min(
      100,
      Math.max(0, (this.explanationElapsedSec / this.explanationTotalSec) * 100)
    );
  }

  readonly voiceJoined = this.voice.isJoined;
  readonly voiceMicMuted = this.voice.micMuted;
  readonly remoteVolume = this.voice.remoteVolume;
  readonly voiceError = this.voice.joinError;

  duration = 0;
  currentTime = 0;
  playbackRate = 1;
  isPlaying = false;

  zoomScale = 1;
  zoomOffsetX = 0;
  zoomOffsetY = 0;

  strokes: WatchStroke[] = [];
  private redoStack: WatchStroke[] = [];
  annotations: WatchAnnotation[] = [];
  annotationFilter: AnnotationFilter = 'all';
  explanationMarkers: ExplanationRow[] = [];

  loopStart: number | null = null;
  loopEnd: number | null = null;

  private statusChannel: RealtimeChannel | null = null;
  private sessionId: string | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private canvasReady = false;
  private applyingRemote = false;
  /** Coach wants the follower video playing — prevents onPlay() from pausing us. */
  private remotePlaying = false;
  private pendingPlayAfterUnlock = false;
  private voiceJoinStarted = false;
  /** Fallback when Realtime misses the status→live update (player never joins Daily). */
  private statusPollTimer: ReturnType<typeof setInterval> | null = null;
  /** Guards against double teardown from broadcast + postgres completed. */
  private sessionEndedHandled = false;
  private reviewModeEntered = false;
  private explanationAudio: HTMLAudioElement | null = null;
  private explanationReplayEvents: ExplanationDrawEventPayload[] = [];
  private explanationReplayIndex = 0;
  private explanationReplayRedo: WatchStroke[] = [];
  private explanationReplayRaf: number | null = null;
  private explanationAudioEndedHandler: (() => void) | null = null;
  private explanationAudioTimeHandler: (() => void) | null = null;

  private readonly categoryColors: Record<FlagCategorySync, string> = {
    mistake: '#e74c3c',
    good_play: '#2ecc71',
    question: '#f1c40f',
  };

  get videoTransform(): string {
    return `translate(${this.zoomOffsetX}px, ${this.zoomOffsetY}px) scale(${this.zoomScale})`;
  }

  get hasLoop(): boolean {
    return this.loopStart != null && this.loopEnd != null;
  }

  get loopSegmentLeft(): number {
    if (this.duration <= 0 || this.loopStart == null) return 0;
    return (this.loopStart / this.duration) * 100;
  }

  get loopSegmentWidth(): number {
    if (!this.hasLoop || this.duration <= 0) return 0;
    return ((this.loopEnd! - this.loopStart!) / this.duration) * 100;
  }

  ngOnInit(): void {
    this.sessionId = this.route.snapshot.paramMap.get('sessionId');
    if (!this.sessionId) {
      this.loading.set(false);
      this.loadError.set('Missing session id.');
      return;
    }
    void this.bootstrap(this.sessionId);
  }

  ngAfterViewChecked(): void {
    if (!this.canvasReady && this.canvasElRef && this.videoElRef) {
      this.setupCanvas();
    }
  }

  ngOnDestroy(): void {
    this.hideExplanationMarkerTooltip();
    this.stopStatusPoll();
    this.stopExplanationPlayback({ clearDrawings: true });
    this.resizeObserver?.disconnect();
    void this.sessions.unsubscribe(this.statusChannel);
    this.statusChannel = null;
    void this.sessionSync.leave();
    void this.voice.leave();
  }

  private async bootstrap(sessionId: string): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);

    try {
      const row = await this.sessions.getSession(sessionId);
      if (!row) {
        this.loadError.set('Session not found, or you do not have access.');
        return;
      }
      this.session.set(row);
      if (row.status === 'completed') {
        this.handleSessionEnded('status_on_load');
      } else if (row.status === 'reviewing') {
        this.enterReviewMode();
      } else {
        this.maybeJoinVoice(row.status);
        this.startStatusPoll(sessionId);
      }
      void this.loadExplanationMarkers(sessionId);
      void this.loadSessionNotes(sessionId);

      this.statusChannel = this.sessions.subscribeToSession(sessionId, (updated) => {
        this.session.set(updated);
        if (updated.status === 'completed') {
          this.handleSessionEnded('postgres_status');
        } else if (updated.status === 'reviewing') {
          this.enterReviewMode();
        } else {
          this.maybeJoinVoice(updated.status);
        }
        // reviewing: live handoff — do not treat as Session Ended (Review Mode UI next).
        if (
          updated.status === 'live' ||
          updated.status === 'declined' ||
          updated.status === 'completed' ||
          updated.status === 'reviewing'
        ) {
          this.stopStatusPoll();
        }
        this.cdr.markForCheck();
      });

      const user = this.auth.user();
      await this.sessionSync.joinFollower(
        sessionId,
        (event) => this.applySyncEvent(event),
        {
          role: 'player',
          userId: user?.id,
          displayName: this.auth.profile()?.display_name || 'Player',
        }
      );
    } catch (err) {
      console.error('Failed to load session', err);
      this.loadError.set('Could not load this session.');
    } finally {
      this.loading.set(false);
      this.cdr.markForCheck();
    }
  }

  private startStatusPoll(sessionId: string): void {
    this.stopStatusPoll();
    if (
      this.status() === 'live' ||
      this.status() === 'declined' ||
      this.status() === 'completed' ||
      this.status() === 'reviewing'
    ) {
      return;
    }
    console.log('[voice:player] starting status poll (Realtime fallback)', { sessionId });
    this.statusPollTimer = setInterval(() => {
      void this.pollSessionStatus(sessionId);
    }, 2500);
  }

  private stopStatusPoll(): void {
    if (this.statusPollTimer != null) {
      clearInterval(this.statusPollTimer);
      this.statusPollTimer = null;
    }
  }

  private async pollSessionStatus(sessionId: string): Promise<void> {
    try {
      const row = await this.sessions.getSession(sessionId);
      if (!row) return;
      const prev = this.status();
      this.session.set(row);
      if (row.status !== prev) {
        console.log('[voice:player] status poll update', { prev, next: row.status, sessionId });
      }
      if (row.status === 'completed') {
        this.handleSessionEnded('status_poll');
      } else if (row.status === 'reviewing') {
        this.enterReviewMode();
      } else {
        this.maybeJoinVoice(row.status);
      }
      if (
        row.status === 'live' ||
        row.status === 'declined' ||
        row.status === 'completed' ||
        row.status === 'reviewing'
      ) {
        this.stopStatusPoll();
      }
      this.cdr.markForCheck();
    } catch (err) {
      console.warn('[voice:player] status poll failed', err);
    }
  }

  private handleSessionEnded(source: string): void {
    if (this.sessionEndedHandled) return;
    this.sessionEndedHandled = true;
    this.stopStatusPoll();
    this.stopExplanationPlayback({ clearDrawings: true });
    console.log('[watch] session ended', { source, sessionId: this.sessionId });

    const current = this.session();
    if (current && current.status !== 'completed') {
      this.session.set({ ...current, status: 'completed' });
    }

    const video = this.videoElRef?.nativeElement;
    if (video && !video.paused) {
      video.pause();
    }
    this.isPlaying = false;
    this.remotePlaying = false;
    this.pendingPlayAfterUnlock = false;
    this.needsPlaybackUnlock.set(false);

    void this.voice.leave();
    void this.sessionSync.leave();
    this.cdr.markForCheck();
  }

  /** Switch from live-mirror → independent async review. */
  private enterReviewMode(): void {
    if (this.reviewModeEntered || this.sessionEndedHandled) return;
    this.reviewModeEntered = true;
    this.stopStatusPoll();
    console.log('[watch] entering review mode', { sessionId: this.sessionId });

    void this.sessionSync.leave();
    void this.voice.leave();
    this.remotePlaying = false;
    this.pendingPlayAfterUnlock = false;
    this.needsPlaybackUnlock.set(false);
    this.coachMessage.set(null);

    // Clear ephemeral live drawings; notes/flags + explanation markers stay.
    this.strokes = [];
    this.redoStack = [];
    this.redrawStrokes();

    const video = this.videoElRef?.nativeElement;
    if (video) {
      video.pause();
      video.muted = false;
      this.isPlaying = false;
    }

    if (this.sessionId) {
      void this.loadExplanationMarkers(this.sessionId);
    }
    this.cdr.markForCheck();
  }

  private maybeJoinVoice(status: SessionStatus | null | undefined): void {
    console.log('[voice:player] maybeJoinVoice', {
      status,
      sessionId: this.sessionId,
      voiceJoinStarted: this.voiceJoinStarted,
      voiceJoined: this.voice.isJoined(),
    });
    if (this.sessionEndedHandled || this.reviewModeEntered) return;
    if (status === 'completed' || status === 'reviewing') return;
    if (status !== 'live' || !this.sessionId || this.voiceJoinStarted) return;
    this.voiceJoinStarted = true;
    this.stopStatusPoll();
    const name = this.auth.profile()?.display_name || 'Player';
    void this.voice
      .joinSessionVoice({ sessionId: this.sessionId, userName: name, role: 'player' })
      .catch((err) => {
        console.error('[voice:player] join failed in maybeJoinVoice', err);
        this.voiceJoinStarted = false;
        this.cdr.markForCheck();
      });
  }

  private setupCanvas(): void {
    const canvas = this.canvasElRef?.nativeElement;
    const video = this.videoElRef?.nativeElement;
    if (!canvas || !video) return;

    this.ctx = canvas.getContext('2d');
    this.canvasReady = true;
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    this.resizeObserver.observe(video);
    this.syncCanvasSize();
  }

  private syncCanvasSize(): void {
    const video = this.videoElRef?.nativeElement;
    const canvas = this.canvasElRef?.nativeElement;
    if (!video || !canvas || !this.ctx) return;
    canvas.width = video.clientWidth;
    canvas.height = video.clientHeight;
    this.redrawStrokes();
  }

  onLoadedMetadata(): void {
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    this.duration = video.duration || 0;
    video.muted = !this.isReviewing();
    if (!this.isReviewing()) {
      video.pause();
      video.currentTime = 0;
      this.currentTime = 0;
    }
    this.setupCanvas();
    this.cdr.markForCheck();
  }

  onTimeUpdate(): void {
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    this.currentTime = video.currentTime;
    this.cdr.markForCheck();
  }

  onPlay(): void {
    if (this.isReviewing()) {
      this.isPlaying = true;
      return;
    }
    // Allow remote-driven play. applyingRemote alone is not enough: play() is
    // async, so the native 'play' event often fires after applyingRemote is cleared.
    if (this.applyingRemote || this.remotePlaying) {
      this.isPlaying = true;
      return;
    }
    // Player must not drive playback — snap back to paused unless coach said play.
    console.warn('[watch] blocking local play(); remotePlaying=', this.remotePlaying);
    const video = this.videoElRef?.nativeElement;
    video?.pause();
  }

  onPause(): void {
    if (this.applyingRemote && !this.isReviewing()) return;
    this.isPlaying = false;
  }

  blockVideoInteract(event: Event): void {
    if (this.isReviewing()) {
      event.preventDefault();
      event.stopPropagation();
      this.toggleLocalPlay();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  toggleLocalPlay(): void {
    if (!this.isReviewing()) return;
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    if (video.paused) {
      void video.play().then(() => {
        this.isPlaying = true;
        this.cdr.markForCheck();
      });
    } else {
      video.pause();
      this.isPlaying = false;
      this.cdr.markForCheck();
    }
  }

  onSeekBarInput(event: Event): void {
    if (!this.isReviewing()) return;
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    const value = Number((event.target as HTMLInputElement).value);
    video.currentTime = value;
    this.currentTime = value;
    this.cdr.markForCheck();
  }

  /**
   * One-time user gesture to satisfy browser autoplay policy for this video
   * element. play()+pause() "unlocks" subsequent programmatic play() calls.
   */
  unlockPlayback(): void {
    const video = this.videoElRef?.nativeElement;
    if (!video) return;

    // User gesture is also a good moment to (re)attempt Daily mic join.
    if (this.status() === 'live') {
      this.maybeJoinVoice('live');
    }

    // Same gesture must unlock Daily remote <audio> (autoplay policy) — sync, not in .then().
    this.voice.unlockRemoteAudio();

    console.log('[watch] unlockPlayback: play()+pause() under user gesture');
    this.applyingRemote = true;
    void video
      .play()
      .then(() => {
        video.pause();
        video.muted = true;
        this.needsPlaybackUnlock.set(false);
        this.playBlockedMessage.set(null);
        console.log('[watch] unlockPlayback: unlocked successfully');
        if (this.pendingPlayAfterUnlock || this.remotePlaying) {
          this.pendingPlayAfterUnlock = false;
          void this.applyRemotePlay(video);
        } else {
          this.applyingRemote = false;
        }
        this.cdr.markForCheck();
      })
      .catch((err: unknown) => {
        this.applyingRemote = false;
        const message = err instanceof Error ? err.message : String(err);
        console.error('[watch] unlockPlayback play() rejected:', message, err);
        this.playBlockedMessage.set(message);
        this.cdr.markForCheck();
      });
  }

  flagPosition(timestamp: number): number {
    return this.duration > 0 ? (timestamp / this.duration) * 100 : 0;
  }

  /** Same toggle behavior as coach Notes & Flags filters. */
  setAnnotationFilter(filter: AnnotationFilter, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.annotationFilter =
      this.annotationFilter === filter && filter !== 'all' ? 'all' : filter;
    this.cdr.markForCheck();
  }

  get filteredAnnotations(): WatchAnnotation[] {
    if (this.annotationFilter === 'all') return this.annotations;
    return this.annotations.filter((a) => a.category === this.annotationFilter);
  }

  /**
   * Seek to a note/flag timestamp — Review Mode only.
   * While live (mirrored), ignore clicks so the player cannot desync from the coach.
   */
  onAnnotationClick(ann: WatchAnnotation, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.isReviewing()) return;
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    video.currentTime = ann.timestamp;
    this.currentTime = ann.timestamp;
    this.cdr.markForCheck();
  }

  seekToExplanationMarker(marker: ExplanationRow, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.isReviewing()) {
      void this.playExplanation(marker);
      return;
    }
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    this.applyingRemote = true;
    video.currentTime = marker.video_timestamp;
    this.currentTime = marker.video_timestamp;
    this.applyingRemote = false;
    this.cdr.markForCheck();
  }

  async playExplanation(marker: ExplanationRow): Promise<void> {
    if (!this.isReviewing()) return;
    const video = this.videoElRef?.nativeElement;
    if (!video) return;

    // Prefer full row (with audio_url + draw_events) from latest fetch.
    let exp = this.explanationMarkers.find((m) => m.id === marker.id) ?? marker;
    if (!exp.audio_url || !exp.draw_events?.length) {
      if (this.sessionId) {
        await this.loadExplanationMarkers(this.sessionId);
        exp = this.explanationMarkers.find((m) => m.id === marker.id) ?? exp;
      }
    }
    if (!exp.audio_url) {
      console.error('[watch] explanation missing audio_url', exp.id);
      return;
    }

    this.stopExplanationPlayback({ clearDrawings: true });

    video.pause();
    this.isPlaying = false;
    video.currentTime = exp.video_timestamp;
    this.currentTime = exp.video_timestamp;

    const events = this.normalizeDrawEvents(exp.draw_events);
    this.explanationReplayEvents = [...events].sort(
      (a, b) => a.relativeTimeMs - b.relativeTimeMs
    );
    this.explanationReplayIndex = 0;
    this.explanationReplayRedo = [];
    this.strokes = [];
    this.redoStack = [];
    this.redrawStrokes();

    const audio = new Audio(exp.audio_url);
    audio.preload = 'auto';
    audio.playbackRate = this.explanationRate();
    this.explanationAudio = audio;
    this.explanationPaused.set(false);
    this.explanationElapsedSec = 0;
    this.explanationTotalSec = exp.duration_seconds && exp.duration_seconds > 0
      ? exp.duration_seconds
      : 0;
    this.explanationPlaying.set(true);

    this.explanationAudioEndedHandler = () => {
      this.onExplanationAudioEnded();
    };
    this.explanationAudioTimeHandler = () => {
      this.syncExplanationProgressFromAudio();
      this.tickExplanationReplay();
    };
    audio.addEventListener('ended', this.explanationAudioEndedHandler);
    audio.addEventListener('timeupdate', this.explanationAudioTimeHandler);
    audio.addEventListener(
      'loadedmetadata',
      () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          this.explanationTotalSec = audio.duration;
          this.cdr.markForCheck();
        }
      },
      { once: true }
    );

    try {
      await audio.play();
      this.startExplanationReplayLoop();
    } catch (err) {
      console.error('[watch] explanation audio play failed', err);
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    this.cdr.markForCheck();
  }

  toggleExplanationPause(): void {
    const audio = this.explanationAudio;
    if (!audio || !this.explanationPlaying()) return;

    if (this.explanationPaused()) {
      this.explanationPaused.set(false);
      void audio.play().then(() => {
        this.startExplanationReplayLoop();
        this.cdr.markForCheck();
      });
    } else {
      audio.pause();
      this.explanationPaused.set(true);
      if (this.explanationReplayRaf != null) {
        cancelAnimationFrame(this.explanationReplayRaf);
        this.explanationReplayRaf = null;
      }
      this.syncExplanationProgressFromAudio();
      this.cdr.markForCheck();
    }
  }

  setExplanationRate(rate: number): void {
    this.explanationRate.set(rate);
    if (this.explanationAudio) {
      // playbackRate speeds media timeline; draw replay uses audio.currentTime
      // so drawings stay synced without rescaling relativeTimeMs.
      this.explanationAudio.playbackRate = rate;
    }
    this.cdr.markForCheck();
  }

  formatExplanationClock(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0s';
    const whole = Math.floor(seconds);
    if (whole < 60) return `${whole}s`;
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  stopExplanationPlayback(args: { clearDrawings: boolean }): void {
    if (this.explanationReplayRaf != null) {
      cancelAnimationFrame(this.explanationReplayRaf);
      this.explanationReplayRaf = null;
    }
    const audio = this.explanationAudio;
    if (audio) {
      if (this.explanationAudioEndedHandler) {
        audio.removeEventListener('ended', this.explanationAudioEndedHandler);
      }
      if (this.explanationAudioTimeHandler) {
        audio.removeEventListener('timeupdate', this.explanationAudioTimeHandler);
      }
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // ignore
      }
    }
    this.explanationAudio = null;
    this.explanationAudioEndedHandler = null;
    this.explanationAudioTimeHandler = null;
    this.explanationReplayEvents = [];
    this.explanationReplayIndex = 0;
    this.explanationReplayRedo = [];
    this.explanationPlaying.set(false);
    this.explanationPaused.set(false);
    this.explanationElapsedSec = 0;
    this.explanationTotalSec = 0;

    if (args.clearDrawings) {
      this.strokes = [];
      this.redoStack = [];
      this.redrawStrokes();
    }
    this.cdr.markForCheck();
  }

  skipExplanationPlayback(): void {
    this.stopExplanationPlayback({ clearDrawings: true });
  }

  private onExplanationAudioEnded(): void {
    this.stopExplanationPlayback({ clearDrawings: true });
    const video = this.videoElRef?.nativeElement;
    if (video) {
      video.pause();
      this.isPlaying = false;
    }
    this.cdr.markForCheck();
  }

  private startExplanationReplayLoop(): void {
    if (this.explanationReplayRaf != null) {
      cancelAnimationFrame(this.explanationReplayRaf);
      this.explanationReplayRaf = null;
    }
    const tick = () => {
      if (!this.explanationPlaying() || this.explanationPaused()) {
        this.explanationReplayRaf = null;
        return;
      }
      this.syncExplanationProgressFromAudio();
      this.tickExplanationReplay();
      this.explanationReplayRaf = requestAnimationFrame(tick);
    };
    this.explanationReplayRaf = requestAnimationFrame(tick);
  }

  private syncExplanationProgressFromAudio(): void {
    const audio = this.explanationAudio;
    if (!audio) return;
    this.explanationElapsedSec = audio.currentTime || 0;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      this.explanationTotalSec = audio.duration;
    }
    this.cdr.markForCheck();
  }

  private tickExplanationReplay(): void {
    const audio = this.explanationAudio;
    if (!audio || this.explanationPaused()) return;
    // Media timeline seconds — stays synced when playbackRate changes.
    const nowMs = audio.currentTime * 1000;
    while (this.explanationReplayIndex < this.explanationReplayEvents.length) {
      const ev = this.explanationReplayEvents[this.explanationReplayIndex];
      if (ev.relativeTimeMs > nowMs) break;
      this.applyReplayDrawEvent(ev);
      this.explanationReplayIndex += 1;
    }
  }

  private applyReplayDrawEvent(event: ExplanationDrawEventPayload): void {
    switch (event.type) {
      case 'draw':
        this.strokes = [
          ...this.strokes,
          { tool: event.tool, color: event.color, points: event.points },
        ];
        this.explanationReplayRedo = [];
        this.redrawStrokes();
        break;
      case 'draw_undo': {
        const last = this.strokes.pop();
        if (last) this.explanationReplayRedo.push(last);
        this.strokes = [...this.strokes];
        this.redrawStrokes();
        break;
      }
      case 'draw_redo': {
        const restored = this.explanationReplayRedo.pop();
        if (restored) this.strokes = [...this.strokes, restored];
        this.redrawStrokes();
        break;
      }
      case 'draw_clear':
        this.strokes = [];
        this.explanationReplayRedo = [];
        this.redrawStrokes();
        break;
    }
    this.cdr.markForCheck();
  }

  private normalizeDrawEvents(raw: unknown): ExplanationDrawEventPayload[] {
    if (!raw) return [];
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(parsed)) return [];
    return parsed as ExplanationDrawEventPayload[];
  }

  async leaveSession(): Promise<void> {
    if (!this.isReviewing() || !this.sessionId || this.leavingSession()) return;
    this.leavingSession.set(true);
    this.leaveError.set(null);
    this.stopExplanationPlayback({ clearDrawings: true });
    try {
      await this.sessions.updateStatus(this.sessionId, 'completed');
      await this.router.navigate(['/guest']);
    } catch (err) {
      console.error('[watch] leave session failed', err);
      this.leaveError.set(err instanceof Error ? err.message : String(err));
      this.leavingSession.set(false);
      this.cdr.markForCheck();
    }
  }

  private async loadExplanationMarkers(sessionId: string): Promise<void> {
    try {
      this.explanationMarkers = await this.explanations.listForSession(sessionId);
      this.cdr.markForCheck();
    } catch (err) {
      console.error('[watch] failed to load explanation markers', err);
    }
  }

  /** Hydrate Notes & Flags from DB (refresh / Review Mode). */
  private async loadSessionNotes(sessionId: string): Promise<void> {
    try {
      const rows = await this.sessionNotes.listForSession(sessionId);
      this.annotations = rows
        .map((row) => {
          const text = row.text?.trim() || '';
          return {
            id: row.id,
            timestamp: Number(row.video_timestamp) || 0,
            category: row.category,
            text,
            kind: (text ? 'note' : 'flag') as 'note' | 'flag',
          };
        })
        .sort((a, b) => a.timestamp - b.timestamp);
      this.cdr.markForCheck();
    } catch (err) {
      console.error('[watch] failed to load session notes', err);
    }
  }

  private upsertExplanationMarker(partial: {
    id: string;
    video_timestamp: number;
  }): void {
    const existing = this.explanationMarkers.find((m) => m.id === partial.id);
    if (existing) return;
    // Lightweight placeholder until full row is fetched (or after refetch).
    const stub: ExplanationRow = {
      id: partial.id,
      session_id: this.sessionId ?? '',
      video_timestamp: partial.video_timestamp,
      duration_seconds: null,
      title: null,
      audio_url: null,
      draw_events: [],
      created_at: new Date().toISOString(),
    };
    this.explanationMarkers = [...this.explanationMarkers, stub].sort(
      (a, b) => a.video_timestamp - b.video_timestamp
    );
    this.cdr.markForCheck();
  }

  categoryColor(category: FlagCategorySync): string {
    return this.categoryColors[category] ?? this.categoryColors.mistake;
  }

  formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  explanationLabel(exp: ExplanationRow): string {
    return explanationDisplayTitle(exp);
  }

  /** Instant custom tooltip (replaces native title= delay). */
  explanationMarkerTooltip: { text: string; left: number; top: number } | null = null;
  private explanationMarkerTooltipRaf: number | null = null;

  showExplanationMarkerTooltip(event: Event, exp: ExplanationRow): void {
    const marker = event.currentTarget as HTMLElement | null;
    if (!marker) return;
    const rect = marker.getBoundingClientRect();
    this.explanationMarkerTooltip = {
      text: this.explanationLabel(exp),
      left: rect.left + rect.width / 2,
      top: rect.top - 8,
    };
    this.cdr.markForCheck();
    if (this.explanationMarkerTooltipRaf != null) {
      cancelAnimationFrame(this.explanationMarkerTooltipRaf);
    }
    this.explanationMarkerTooltipRaf = requestAnimationFrame(() => {
      // Wait one more frame so *ngIf tooltip is in the DOM for measurement.
      this.explanationMarkerTooltipRaf = requestAnimationFrame(() => {
        this.explanationMarkerTooltipRaf = null;
        this.clampExplanationMarkerTooltip(marker);
      });
    });
  }

  hideExplanationMarkerTooltip(): void {
    if (this.explanationMarkerTooltipRaf != null) {
      cancelAnimationFrame(this.explanationMarkerTooltipRaf);
      this.explanationMarkerTooltipRaf = null;
    }
    if (!this.explanationMarkerTooltip) return;
    this.explanationMarkerTooltip = null;
    this.cdr.markForCheck();
  }

  private clampExplanationMarkerTooltip(marker: HTMLElement): void {
    if (!this.explanationMarkerTooltip) return;
    const tip = marker
      .closest('.seek-wrapper')
      ?.querySelector('.exp-marker-tooltip') as HTMLElement | null;
    if (!tip) return;
    const bounds =
      (marker.closest('.seek-wrapper') as HTMLElement | null)?.getBoundingClientRect() ??
      new DOMRect(8, 0, window.innerWidth - 16, window.innerHeight);
    const tipRect = tip.getBoundingClientRect();
    const pad = 4;
    let left = this.explanationMarkerTooltip.left;
    if (tipRect.left < bounds.left + pad) {
      left += bounds.left + pad - tipRect.left;
    } else if (tipRect.right > bounds.right - pad) {
      left -= tipRect.right - (bounds.right - pad);
    }
    if (left !== this.explanationMarkerTooltip.left) {
      this.explanationMarkerTooltip = { ...this.explanationMarkerTooltip, left };
      this.cdr.markForCheck();
    }
  }

  onMicToggle(): void {
    if (!this.voice.enabled || !this.voice.isJoined()) return;
    // toggleLocalAudio also retries remote audio .play() under this gesture.
    this.voice.toggleLocalAudio();
    this.cdr.markForCheck();
  }

  unlockVoiceAudio(): void {
    if (!this.voice.enabled) return;
    this.voice.unlockRemoteAudio();
    this.cdr.markForCheck();
  }

  onMicVolumeInput(event: Event): void {
    if (!this.voice.enabled) return;
    const value = Number((event.target as HTMLInputElement).value);
    this.voice.setRemoteVolume(value);
    this.cdr.markForCheck();
  }

  onAskQuestion(): void {
    if (this.voice.enabled && this.voice.isJoined() && this.voice.micMuted()) {
      this.voice.setLocalAudio(true);
    }
    this.sessionSync.broadcast({ type: 'asking_question' });
    this.cdr.markForCheck();
  }

  goBack(): void {
    void this.router.navigate(['/guest']);
  }

  private applySyncEvent(event: SessionSyncEvent): void {
    // Independent review — ignore coach live broadcasts.
    if (this.isReviewing() || this.reviewModeEntered) return;

    const video = this.videoElRef?.nativeElement;

    switch (event.type) {
      case 'playback': {
        if (!video) {
          console.warn('[watch] playback event ignored — video element missing');
          break;
        }
        this.remotePlaying = event.playing;
        this.applyingRemote = true;

        // Only seek when meaningfully out of sync — avoid thrashing currentTime.
        const drift = Math.abs(video.currentTime - event.currentTime);
        if (drift > 0.35) {
          console.log('[watch] playback seek for drift', {
            from: video.currentTime,
            to: event.currentTime,
            drift,
          });
          video.currentTime = event.currentTime;
        }
        this.currentTime = event.currentTime;

        if (event.playing) {
          if (this.needsPlaybackUnlock()) {
            console.warn(
              '[watch] playback requested but autoplay not unlocked yet — waiting for user click'
            );
            this.pendingPlayAfterUnlock = true;
            this.applyingRemote = false;
            break;
          }
          void this.applyRemotePlay(video);
        } else {
          video.pause();
          this.isPlaying = false;
          this.pendingPlayAfterUnlock = false;
          this.applyingRemote = false;
          console.log('[watch] playback pause applied at', video.currentTime);
        }
        break;
      }
      case 'seek': {
        if (!video) break;
        // Seek only — do not toggle play/pause here (avoids looking "stuck").
        this.applyingRemote = true;
        video.currentTime = event.currentTime;
        this.currentTime = event.currentTime;
        this.applyingRemote = false;
        console.log('[watch] seek applied →', event.currentTime, 'playing=', this.remotePlaying);
        break;
      }
      case 'speed': {
        if (!video) break;
        this.playbackRate = event.rate;
        video.playbackRate = event.rate;
        break;
      }
      case 'zoom': {
        this.zoomScale = event.scale;
        this.zoomOffsetX = event.originX;
        this.zoomOffsetY = event.originY;
        break;
      }
      case 'zoom_reset': {
        this.zoomScale = 1;
        this.zoomOffsetX = 0;
        this.zoomOffsetY = 0;
        break;
      }
      case 'draw': {
        this.strokes = [
          ...this.strokes,
          { tool: event.tool, color: event.color, points: event.points },
        ];
        this.redoStack = [];
        this.redrawStrokes();
        break;
      }
      case 'draw_undo': {
        const last = this.strokes.pop();
        if (last) this.redoStack.push(last);
        this.strokes = [...this.strokes];
        this.redrawStrokes();
        break;
      }
      case 'draw_redo': {
        const restored = this.redoStack.pop();
        if (restored) this.strokes = [...this.strokes, restored];
        this.redrawStrokes();
        break;
      }
      case 'draw_clear': {
        this.strokes = [];
        this.redoStack = [];
        this.redrawStrokes();
        break;
      }
      case 'note_added': {
        if (this.annotations.some((a) => a.id === event.id)) break;
        const next: WatchAnnotation = {
          id: event.id,
          timestamp: event.timestamp,
          category: event.category,
          text: event.text ?? '',
          kind: event.kind,
        };
        this.annotations = [...this.annotations, next].sort(
          (a, b) => a.timestamp - b.timestamp
        );
        break;
      }
      case 'note_deleted': {
        this.annotations = this.annotations.filter((a) => a.id !== event.id);
        break;
      }
      case 'loop_set': {
        this.loopStart = event.start;
        this.loopEnd = event.end;
        break;
      }
      case 'loop_clear': {
        this.loopStart = null;
        this.loopEnd = null;
        break;
      }
      case 'session_ended': {
        this.handleSessionEnded('broadcast');
        break;
      }
      case 'coach_message': {
        if (this.isWaiting()) {
          this.coachMessage.set(event.text);
        }
        break;
      }
      case 'explanation_saved': {
        this.upsertExplanationMarker({
          id: event.id,
          video_timestamp: event.video_timestamp,
        });
        if (this.sessionId) {
          void this.loadExplanationMarkers(this.sessionId);
        }
        break;
      }
    }

    this.cdr.markForCheck();
  }

  private async applyRemotePlay(video: HTMLVideoElement): Promise<void> {
    this.applyingRemote = true;
    this.remotePlaying = true;
    video.muted = true;

    console.log('[watch] calling video.play()', {
      currentTime: video.currentTime,
      paused: video.paused,
      muted: video.muted,
      readyState: video.readyState,
    });

    try {
      await video.play();
      console.log('[watch] video.play() resolved OK', {
        currentTime: video.currentTime,
        paused: video.paused,
      });
      this.isPlaying = true;
      this.playBlockedMessage.set(null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[watch] video.play() REJECTED:', message, err);
      this.playBlockedMessage.set(message);
      this.needsPlaybackUnlock.set(true);
      this.pendingPlayAfterUnlock = true;
      this.isPlaying = false;
    } finally {
      this.applyingRemote = false;
      this.cdr.markForCheck();
    }
  }

  private redrawStrokes(): void {
    const canvas = this.canvasElRef?.nativeElement;
    if (!canvas || !this.ctx) return;
    this.ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const stroke of this.strokes) this.drawStroke(stroke);
  }

  private drawStroke(stroke: WatchStroke): void {
    const canvas = this.canvasElRef?.nativeElement;
    if (!canvas || !this.ctx || stroke.points.length < 2) return;

    const toPx = (p: SyncPoint) => ({
      x: p.x * canvas.width,
      y: p.y * canvas.height,
    });

    this.ctx.strokeStyle = stroke.color ?? '#f5f5f5';
    this.ctx.lineWidth = 3;
    this.ctx.lineJoin = 'round';
    this.ctx.lineCap = 'round';

    if (stroke.tool === 'pen') {
      const start = toPx(stroke.points[0]);
      this.ctx.beginPath();
      this.ctx.moveTo(start.x, start.y);
      for (const p of stroke.points.slice(1)) {
        const px = toPx(p);
        this.ctx.lineTo(px.x, px.y);
      }
      this.ctx.stroke();
      return;
    }

    const a = toPx(stroke.points[0]);
    const b = toPx(stroke.points[1]);

    if (stroke.tool === 'square') {
      this.ctx.strokeRect(
        Math.min(a.x, b.x),
        Math.min(a.y, b.y),
        Math.abs(b.x - a.x),
        Math.abs(b.y - a.y)
      );
    } else if (stroke.tool === 'circle') {
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const rx = Math.abs(b.x - a.x) / 2;
      const ry = Math.abs(b.y - a.y) / 2;
      this.ctx.beginPath();
      this.ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      this.ctx.stroke();
    } else if (stroke.tool === 'arrow') {
      this.ctx.beginPath();
      this.ctx.moveTo(a.x, a.y);
      this.ctx.lineTo(b.x, b.y);
      this.ctx.stroke();

      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const headLength = 14;
      this.ctx.beginPath();
      this.ctx.moveTo(b.x, b.y);
      this.ctx.lineTo(
        b.x - headLength * Math.cos(angle - Math.PI / 6),
        b.y - headLength * Math.sin(angle - Math.PI / 6)
      );
      this.ctx.moveTo(b.x, b.y);
      this.ctx.lineTo(
        b.x - headLength * Math.cos(angle + Math.PI / 6),
        b.y - headLength * Math.sin(angle + Math.PI / 6)
      );
      this.ctx.stroke();
    }
  }
}
