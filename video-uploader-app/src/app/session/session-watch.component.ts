import {
  Component,
  OnInit,
  OnDestroy,
  AfterViewChecked,
  ViewChild,
  ElementRef,
  Input,
  ChangeDetectorRef,
  inject,
  computed,
  signal,
  effect,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SessionsService } from '../sessions/sessions.service';
import {
  PresentParticipant,
  SessionSyncService,
} from '../sessions/session-sync.service';
import { ReviewSession, SessionStatus, SessionType } from '../sessions/session.model';
import {
  DrawToolSync,
  FlagCategorySync,
  SessionSyncEvent,
  SyncPoint,
} from '../sessions/session-sync.model';
import { VoiceSessionService } from '../voice/voice-session.service';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { ExplanationsService, ExplanationRow, explanationDisplayTitle } from '../sessions/explanations.service';
import { ExplanationDrawEventPayload } from '../sessions/explanation.model';
import { SessionNotesService } from '../sessions/session-notes.service';
import { SessionProgressService } from '../sessions/session-progress.service';
import { RecurringMistakesService } from '../sessions/recurring-mistakes.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { PipOverlayComponent } from '../shared/pip-overlay/pip-overlay.component';
import {
  StreamFeedId,
  StreamReviewFeedService,
} from './stream-review-feed.service';
import { SessionPresenceRosterComponent } from './session-presence-roster.component';
import { DrawToolbarComponent, DrawToolbarTool } from './draw-toolbar.component';
import { formatSessionElapsed } from './session-timer';
import { NativeVideoSource, VideoSource, YouTubeVideoSource } from './video-source';
import { PrivateVideoAccessService } from '../shared/private-video-access.service';
import { VoiceParticipantOverlayComponent } from '../shared/voice-participant-overlay/voice-participant-overlay.component';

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
  playerId?: string | null;
  playerName?: string | null;
  priorSessionNumbers?: number[];
}

type AnnotationFilter = 'all' | FlagCategorySync;

const PROGRESS_SAVE_INTERVAL_MS = 8000;
/** Treat a position this close to the end as "finished" and restart from 0:00. */
const RESUME_END_MARGIN_SEC = 5;

@Component({
  selector: 'app-session-watch',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    PipOverlayComponent,
    AppHeaderComponent,
    SessionPresenceRosterComponent,
    DrawToolbarComponent,
    VoiceParticipantOverlayComponent,
  ],
  templateUrl: './session-watch.component.html',
  styleUrl: './session-watch.component.css',
})
export class SessionWatchComponent implements OnInit, OnDestroy, AfterViewChecked {
  @Input() videoSource?: VideoSource;
  @ViewChild('videoEl') videoElRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('youtubeVideoHost') youtubeVideoHostRef?: ElementRef<HTMLDivElement>;
  @ViewChild('canvasEl') canvasElRef?: ElementRef<HTMLCanvasElement>;
  @ViewChild('videoWrapper') videoWrapperRef?: ElementRef<HTMLDivElement>;
  @ViewChild('screenShareVideo') screenShareVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild(DrawToolbarComponent) drawToolbar?: DrawToolbarComponent;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly sessionSync = inject(SessionSyncService);
  readonly voice = inject(VoiceSessionService);
  private readonly auth = inject(AuthService);
  private readonly explanations = inject(ExplanationsService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly recurringMistakes = inject(RecurringMistakesService);
  private readonly progress = inject(SessionProgressService);
  private readonly streamFeed = inject(StreamReviewFeedService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly privateVideoAccess = inject(PrivateVideoAccessService);
  private stopPrivateVideoAccess: (() => void) | null = null;
  private destroyed = false;

  readonly session = signal<ReviewSession | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  /** Coach online (stream_review presence). */
  readonly otherPartyOnline = signal(false);
  /** Full presence roster for team_review; UI shows everyone except self. */
  readonly presentRoster = signal<PresentParticipant[]>([]);
  readonly presentOthers = computed(() => {
    const selfId = this.auth.user()?.id;
    return this.presentRoster().filter((p) => p.userId && p.userId !== selfId);
  });
  readonly voiceCoachName = computed(
    () =>
      this.presentRoster().find((participant) => participant.role === 'coach')?.displayName ||
      'Coach'
  );
  readonly voiceStudentName = computed(
    () =>
      this.auth.profile()?.display_name?.trim() ||
      this.presentRoster().find((participant) => participant.role === 'player')?.displayName ||
      'Student'
  );

  /** Team Review: coach-gated permissions (default locked). */
  readonly canStream = signal(false);
  readonly canDraw = signal(false);
  isDrawMode = false;
  currentDrawTool: DrawToolbarTool = 'pen';
  currentDrawColor = '#f5f5f5';
  readonly kickedMessage = signal<string | null>(null);

  readonly status = computed<SessionStatus | null>(() => this.session()?.status ?? null);
  readonly isStreamReview = computed(
    () =>
      (this.session()?.session_type ?? null) === ('stream_review' satisfies SessionType)
  );
  readonly isTeamReview = computed(
    () =>
      (this.session()?.session_type ?? null) === ('team_review' satisfies SessionType)
  );
  /** Classic Live VOD (coach + player). */
  readonly isClassicLive = computed(
    () => (this.session()?.session_type ?? null) === ('live' satisfies SessionType)
  );
  readonly isSoloRecording = computed(
    () => (this.session()?.session_type ?? null) === ('solo_recording' satisfies SessionType)
  );
  readonly narrationReady = computed(
    () => this.isSoloRecording() && this.session()?.narration_status === 'ready' && !!this.session()?.narration_video_url
  );
  /** Team Path B — live screen share, no VOD (same shell as Stream Review). */
  readonly isTeamStreamMode = computed(
    () => this.isTeamReview() && this.status() === 'live'
  );
  /** Team Path A — uploaded VOD with multi-player sync. */
  readonly isTeamVodMode = computed(
    () => this.isTeamReview() && (!!this.session()?.video_url || !!this.session()?.youtube_video_id)
  );
  /**
   * Stream Review + Team Review stream option share the classic live watch shell
   * (main screen feed, dual share, notes panel).
   */
  readonly isLiveStreamShell = computed(
    () => (this.isStreamReview() || this.isTeamStreamMode()) && this.status() === 'live'
  );
  readonly isWaiting = computed(() => this.status() === 'awaiting_coach_accept');
  readonly isDeclined = computed(() => this.status() === 'declined');
  /** Historical finished sessions — still fully reviewable (not a boot-out). */
  readonly isCompleted = computed(() => this.status() === 'completed');
  /** DB status is reviewing (leave → completed still available). */
  readonly isStatusReviewing = computed(() => this.status() === 'reviewing');
  /**
   * Set true as soon as we decide this page load is Review Mode (from fetched
   * status), so controls unlock even before/without any live→review Realtime event.
   */
  readonly reviewModeActive = signal(false);
  /** Full Review Mode UI + unlocked player controls. */
  readonly isReviewing = computed(
    () =>
      this.reviewModeActive() ||
      this.status() === 'reviewing' ||
      this.status() === 'completed'
  );
  readonly isCoachReview = computed(() => this.auth.role() === 'coach');
  readonly showWaitingOverlay = computed(
    () => this.isWaiting() && !this.isReviewing()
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
  readonly elapsedSec = signal(0);
  readonly timerActive = signal(false);

  private timerStartedAt: number | null = null;
  private timerInterval: ReturnType<typeof setInterval> | null = null;

  /** Start elapsed clock once Daily voice is connected. */
  private readonly watchVoiceTimer = effect(() => {
    if (this.voice.isJoined() && !this.isReviewing()) {
      this.ensureSessionTimer();
    }
  });

  readonly streamSelectedFeed = this.streamFeed.selectedFeed;
  readonly activeStreamers = computed(() => this.voice.activeScreenShares());
  readonly streamMainStream = computed(() => {
    if (!this.isLiveStreamShell() || this.isReviewing()) return null;
    const selected = this.streamSelectedFeed();
    if (!selected) return null;
    return this.voice.screenStreamForUser(selected);
  });
  readonly nowWatchingLabel = computed(() => {
    if (!this.isLiveStreamShell() || this.isReviewing()) return null;
    const selected = this.streamSelectedFeed();
    if (!selected) return null;
    const share = this.activeStreamers().find((s) => s.userId === selected);
    if (!share) return null;
    const connected = this.presentRoster().length;
    const presenterPresent = this.presentRoster().some((p) => p.userId === selected);
    const viewers = Math.max(0, connected - (presenterPresent ? 1 : 0));
    return `Now Watching: ${share.displayName}'s Stream · ${viewers} watching`;
  });

  private prevActiveShareIds = new Set<string>();

  /** Auto-select / clear main feed when sharers start or stop. */
  private readonly watchStreamFeedLifecycle = effect(() => {
    if (!this.isLiveStreamShell() || this.isReviewing()) return;
    const shares = this.activeStreamers();
    const ids = new Set(shares.map((s) => s.userId));

    untracked(() => {
      for (const id of ids) {
        if (!this.prevActiveShareIds.has(id)) {
          this.streamFeed.onShareStarted(id, this.sessionSync);
        }
      }
      for (const id of this.prevActiveShareIds) {
        if (!ids.has(id)) {
          this.streamFeed.onShareStopped(id, [...ids], this.sessionSync);
        }
      }
      this.prevActiveShareIds = ids;
      this.cdr.markForCheck();
    });
  });

  /** Keep the main-player feed playing when the selected share attaches. */
  private readonly watchMainScreenShare = effect(() => {
    const stream = this.streamMainStream();
    if (!stream || !this.isLiveStreamShell() || this.isReviewing()) return;
    queueMicrotask(() => {
      this.playScreenShareVideo();
      this.canvasReady = false;
      this.cdr.markForCheck();
    });
  });

  duration = 0;
  currentTime = 0;
  playbackRate = 1;
  isPlaying = false;

  zoomScale = 1;
  zoomOffsetX = 0;
  zoomOffsetY = 0;

  strokes: WatchStroke[] = [];
  redoStack: WatchStroke[] = [];
  annotations: WatchAnnotation[] = [];
  annotationFilter: AnnotationFilter = 'all';
  explanationMarkers: ExplanationRow[] = [];

  loopStart: number | null = null;
  loopEnd: number | null = null;

  private statusChannel: RealtimeChannel | null = null;
  /** Public so stream-review stage can bind [sessionId]. */
  sessionId: string | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private canvasReady = false;
  private isDrawing = false;
  private strokeStart: SyncPoint | null = null;
  private currentStroke: WatchStroke | null = null;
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
  private activeVideoSource: VideoSource | null = null;
  private sourceCreationPending = false;
  private sourceSubscriptions: Array<() => void> = [];

  /** Playback resume: set once the stored position is known, cleared after seeking. */
  private resumePosition: number | null = null;
  private resumeApplied = false;
  /** True once the stored row has been read — saving earlier could clobber it. */
  private progressReady = false;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private lastSavedPosition: number | null = null;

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

  get reviewDuration(): number {
    return this.duration;
  }

  get reviewPosition(): number {
    return this.currentTime;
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
    this.ensureVideoSource();
    if (!this.canvasReady && this.canvasElRef && (this.videoElRef || this.youtubeVideoHostRef)) {
      this.setupCanvas();
    }
  }

  private ensureVideoSource(): void {
    const element = this.videoElRef?.nativeElement;
    const youtubeHost = this.youtubeVideoHostRef?.nativeElement;
    if (this.activeVideoSource || this.sourceCreationPending || (!element && !youtubeHost)) return;
    if (this.session()?.youtube_video_id && youtubeHost) {
      this.sourceCreationPending = true;
      void YouTubeVideoSource.create(youtubeHost, this.session()!.youtube_video_id!).then(
        (source) => {
          this.sourceCreationPending = false;
          this.installVideoSource(source);
        },
        () => {
          this.sourceCreationPending = false;
          this.loadError.set("This video can't be embedded — try a different link, or download and upload the file instead.");
        }
      );
      return;
    }
    if (element) {
      this.installVideoSource(this.videoSource ?? new NativeVideoSource(element));
      const session = this.session();
      if (
        session?.id &&
        session.video_url?.startsWith('r2://') &&
        !this.stopPrivateVideoAccess
      ) {
        void this.privateVideoAccess.attach(
          session.id,
          session.video_url,
          element,
          (message) => this.loadError.set(message)
        ).then(
          (stop) => {
            if (this.destroyed) stop();
            else this.stopPrivateVideoAccess = stop;
          },
          (error: unknown) => {
            console.error('Could not load authorized private video', error);
            this.loadError.set('Could not load this private video. Refresh the session and try again.');
          }
        );
      }
    }
  }

  private installVideoSource(source: VideoSource): void {
    if (this.activeVideoSource) {
      if (source instanceof NativeVideoSource) source.destroy();
      else source.destroy();
      return;
    }
    this.activeVideoSource = source;
    this.sourceSubscriptions = [
      source.onReady(() => this.onLoadedMetadata()),
      source.onTimeUpdate(() => this.onTimeUpdate()),
      source.onPlay(() => this.onPlay()),
      source.onPause(() => this.onPause()),
    ];
  }

  private get source(): VideoSource | null {
    return this.activeVideoSource;
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.stopPrivateVideoAccess?.();
    this.stopPrivateVideoAccess = null;
    this.stopSessionTimer();
    this.saveProgress(true);
    this.stopProgressTracking();
    this.hideExplanationMarkerTooltip();
    this.stopStatusPoll();
    this.stopExplanationPlayback({ clearDrawings: true });
    this.resizeObserver?.disconnect();
    this.streamFeed.reset();
    void this.sessions.unsubscribe(this.statusChannel);
    this.statusChannel = null;
    void this.sessionSync.leave();
    void this.voice.leave();
    this.sourceSubscriptions.forEach((unsubscribe) => unsubscribe());
    this.activeVideoSource?.destroy();
    this.activeVideoSource = null;
  }

  selectStreamFeed(feed: StreamFeedId): void {
    if (!this.isLiveStreamShell() || this.isReviewing()) return;
    if (!this.voice.isUserSharing(feed)) return;
    this.streamFeed.chooseFeed(feed, this.sessionSync);
    this.cdr.markForCheck();
  }

  toggleStreamScreenShare(): void {
    if (!this.isLiveStreamShell() || this.isReviewing()) return;
    if (!this.voice.enabled || !this.voice.isJoined()) return;
    if (this.isTeamReview() && !this.canStream() && !this.voice.isScreenSharing()) {
      return;
    }
    if (this.voice.isScreenSharing()) {
      this.voice.stopScreenShare();
    } else {
      this.voice.startScreenShare();
    }
    this.cdr.markForCheck();
  }

  formatElapsed(totalSeconds: number): string {
    return formatSessionElapsed(totalSeconds);
  }

  onDrawOpenChange(open: boolean): void {
    if (!this.canDraw() && open) {
      this.isDrawMode = false;
      this.cdr.markForCheck();
      return;
    }
    this.isDrawMode = open;
    if (open) {
      this.setupCanvas();
    }
    this.cdr.markForCheck();
  }

  onDrawToolChange(tool: DrawToolbarTool): void {
    this.currentDrawTool = tool;
    this.isDrawMode = true;
    this.cdr.markForCheck();
  }

  onDrawColorChange(color: string): void {
    this.currentDrawColor = color;
    this.isDrawMode = true;
    this.cdr.markForCheck();
  }

  onToolbarExplanationSaved(row: ExplanationRow): void {
    this.upsertExplanationMarker({
      id: row.id,
      video_timestamp: row.video_timestamp,
    });
    this.sessionSync.broadcast({
      type: 'explanation_saved',
      id: row.id,
      video_timestamp: row.video_timestamp,
    });
    if (this.sessionId) {
      void this.loadExplanationMarkers(this.sessionId);
    }
    this.cdr.markForCheck();
  }

  onDrawPointerDown(event: PointerEvent): void {
    if (!this.isDrawMode || !this.canDraw()) return;
    event.preventDefault();
    event.stopPropagation();
    const canvas = this.canvasElRef?.nativeElement;
    if (!canvas) return;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    this.isDrawing = true;
    const point = this.toNormalizedPoint(event);
    this.strokeStart = point;
    this.currentStroke = {
      tool: this.currentDrawTool,
      points: [point],
      color: this.currentDrawColor,
    };
  }

  onDrawPointerMove(event: PointerEvent): void {
    if (!this.isDrawing || !this.currentStroke || !this.strokeStart) return;
    event.preventDefault();
    const point = this.toNormalizedPoint(event);
    if (this.currentDrawTool === 'pen') {
      this.currentStroke.points.push(point);
    } else {
      this.currentStroke.points = [this.strokeStart, point];
    }
    this.redrawStrokes();
    this.drawStroke(this.currentStroke);
  }

  onDrawPointerUp(event?: PointerEvent): void {
    const canvas = this.canvasElRef?.nativeElement;
    if (event && canvas) {
      try {
        canvas.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
    }
    if (this.currentStroke && this.currentStroke.points.length >= 2) {
      this.strokes.push(this.currentStroke);
      this.redoStack = [];
      const drawEvent = {
        type: 'draw' as const,
        tool: this.currentStroke.tool,
        color: this.currentStroke.color,
        points: this.currentStroke.points.map((p) => ({ x: p.x, y: p.y })),
      };
      this.sessionSync.broadcast(drawEvent);
      this.drawToolbar?.bufferDraw(drawEvent);
    }
    this.currentStroke = null;
    this.strokeStart = null;
    this.isDrawing = false;
    this.cdr.markForCheck();
  }

  undoLocalDraw(event?: MouseEvent): void {
    event?.stopPropagation();
    const last = this.strokes.pop();
    if (last) {
      this.redoStack.push(last);
      this.redrawStrokes();
      this.sessionSync.broadcast({ type: 'draw_undo' });
      this.drawToolbar?.bufferDraw({ type: 'draw_undo' });
      this.cdr.markForCheck();
    }
  }

  redoLocalDraw(event?: MouseEvent): void {
    event?.stopPropagation();
    const restored = this.redoStack.pop();
    if (restored) {
      this.strokes.push(restored);
      this.redrawStrokes();
      this.sessionSync.broadcast({ type: 'draw_redo' });
      this.drawToolbar?.bufferDraw({ type: 'draw_redo' });
      this.cdr.markForCheck();
    }
  }

  clearLocalDrawing(event?: MouseEvent): void {
    event?.stopPropagation();
    this.strokes = [];
    this.redoStack = [];
    this.redrawStrokes();
    this.sessionSync.broadcast({ type: 'draw_clear' });
    this.drawToolbar?.bufferDraw({ type: 'draw_clear' });
    this.cdr.markForCheck();
  }

  private toNormalizedPoint(event: PointerEvent): SyncPoint {
    const canvas = this.canvasElRef?.nativeElement;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height,
    };
  }

  private ensureSessionTimer(): void {
    if (this.timerStartedAt != null) return;
    this.timerStartedAt = Date.now();
    this.elapsedSec.set(0);
    this.timerActive.set(true);
    this.timerInterval = setInterval(() => {
      if (this.timerStartedAt == null) return;
      this.elapsedSec.set(Math.floor((Date.now() - this.timerStartedAt) / 1000));
      this.cdr.markForCheck();
    }, 1000);
    this.cdr.markForCheck();
  }

  private stopSessionTimer(): void {
    if (this.timerInterval != null) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.timerActive.set(false);
  }

  private async bootstrap(sessionId: string): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);

    try {
      let row = await this.sessions.getSession(sessionId);
      if (!row) {
        // Common when player_id is still null and claim RLS SQL was not applied:
        // team_review / stream_review / solo_recording coach-upload shares.
        this.loadError.set(
          'Session not found, or you do not have access. ' +
            'Confirm you are logged in as a player. For Recorded Review links where the coach ' +
            'uploaded the video, run supabase/solo_recording_claim.sql in Supabase. ' +
            'For Team Review, also run team_review.sql.'
        );
        return;
      }

      // stream_review: first opener claims player_id (Path-B-style).
      if (row.session_type === 'stream_review' && row.status === 'live') {
        const claimed = await this.claimStreamReviewIfNeeded(row);
        if (!claimed) return;
        row = claimed;
      }

      // solo_recording: coach-uploaded VODs start with null player_id — claim on watch open.
      if (
        row.session_type === 'solo_recording' &&
        (row.status === 'reviewing' || row.status === 'completed')
      ) {
        const claimed = await this.claimSoloRecordingIfNeeded(row);
        if (!claimed) return;
        row = claimed;
      }

      // team_review: insert session_participants (cap 5); rejoin is a no-op.
      if (row.session_type === 'team_review' && row.status === 'live') {
        const joined = await this.joinTeamReviewIfNeeded(row);
        if (!joined) return;
        row = joined;
        await this.refreshOwnPermissions(row.id);
      }

      this.session.set(row);

      // Recorded review still in coach-only pass — wait page, not live mirror.
      if (row.session_type === 'solo_recording' && row.status === 'live') {
        await this.router.navigate(['/session', sessionId, 'solo-waiting']);
        return;
      }

      const isReviewAccess =
        row.status === 'reviewing' || row.status === 'completed';
      /** Stream / team stream / classic live: track presence for the avatar roster. */
      const trackCoachPresence =
        row.status === 'live' &&
        (row.session_type === 'stream_review' ||
          row.session_type === 'live' ||
          row.session_type === 'team_review');

      if (isReviewAccess) {
        // Direct open from workspace (or post-live reviewing) — no live voice/sync.
        this.enterReviewMode();
      } else if (row.status !== 'declined') {
        this.maybeJoinVoice(row.status);
        this.startStatusPoll(sessionId);
      }

      void this.loadExplanationMarkers(sessionId);
      void this.loadSessionNotes(sessionId);

      this.statusChannel = this.sessions.subscribeToSession(sessionId, (updated) => {
        this.session.set(updated);
        if (updated.status === 'reviewing' || updated.status === 'completed') {
          this.enterReviewMode();
        } else if (updated.status !== 'declined') {
          this.maybeJoinVoice(updated.status);
        }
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

      // Live / waiting only — review access must not join follower sync or Daily.
      if (!isReviewAccess && row.status !== 'declined') {
        const user = this.auth.user();
        await this.sessionSync.joinFollower(
          sessionId,
          (event) => {
            if (event.type === 'feed_select') {
              this.streamFeed.applyRemoteSelect(event.feed);
              this.cdr.markForCheck();
              return;
            }
            if (event.type === 'participant_permissions') {
              this.applyOwnPermissions(event);
              return;
            }
            if (event.type === 'participant_kicked') {
              this.handleKicked(event.playerId);
              return;
            }
            this.applySyncEvent(event);
          },
          {
            role: 'player',
            userId: user?.id,
            displayName: this.auth.profile()?.display_name || 'Player',
            onCoachPresence: trackCoachPresence
              ? (online) => {
                  this.otherPartyOnline.set(online);
                  this.cdr.markForCheck();
                }
              : undefined,
            onRosterSync:
              row.session_type === 'team_review' ||
              row.session_type === 'stream_review' ||
              row.session_type === 'live'
                ? (roster) => {
                    this.presentRoster.set(roster);
                    this.cdr.markForCheck();
                  }
                : undefined,
          }
        );
      }
    } catch (err) {
      console.error('Failed to load session', err);
      const message = err instanceof Error ? err.message : '';
      this.loadError.set(
        message.includes('another student') || message.includes('full')
          ? message
          : 'Could not load this session.'
      );
    } finally {
      this.loading.set(false);
      this.cdr.markForCheck();
    }
  }

  /**
   * Claim player_id when null; block if another student already owns the session.
   * Returns the (possibly updated) session, or null when access is denied.
   */
  private async claimStreamReviewIfNeeded(
    row: ReviewSession
  ): Promise<ReviewSession | null> {
    const user = this.auth.user();
    if (!user) {
      this.loadError.set('You must be logged in to join this session.');
      return null;
    }
    if (row.player_id && row.player_id !== user.id) {
      this.loadError.set('This session already belongs to another student.');
      return null;
    }
    if (row.player_id === user.id) {
      return row;
    }
    try {
      return await this.sessions.claimStreamReviewPlayer(row.id, user.id);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'This session already belongs to another student.';
      this.loadError.set(message);
      return null;
    }
  }

  /**
   * Claim coach-uploaded solo_recording sessions so notes/flags/explanations RLS apply.
   */
  private async claimSoloRecordingIfNeeded(
    row: ReviewSession
  ): Promise<ReviewSession | null> {
    const user = this.auth.user();
    if (!user) {
      this.loadError.set('You must be logged in to open this recording.');
      return null;
    }
    if (row.player_id && row.player_id !== user.id) {
      this.loadError.set('This session already belongs to another student.');
      return null;
    }
    if (row.player_id === user.id) {
      return row;
    }
    try {
      return await this.sessions.claimSoloRecordingPlayer(row.id, user.id);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Could not claim this recording.';
      this.loadError.set(message);
      return null;
    }
  }

  /**
   * Seat the player in session_participants (max 5). Rejoin is silent.
   * Returns the session, or null when the room is full / access denied.
   */
  private async joinTeamReviewIfNeeded(
    row: ReviewSession
  ): Promise<ReviewSession | null> {
    const user = this.auth.user();
    if (!user) {
      this.loadError.set('You must be logged in to join this session.');
      return null;
    }
    try {
      return await this.sessions.joinTeamReviewParticipant(row.id, user.id);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Could not join this team review.';
      this.loadError.set(
        message.toLowerCase().includes('full')
          ? 'This session is full'
          : message
      );
      return null;
    }
  }

  private async refreshOwnPermissions(sessionId: string): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    try {
      const perms = await this.sessions.getTeamReviewPermissions(sessionId, userId);
      this.applyPermissionState(perms.canStream, perms.canDraw);
    } catch (err) {
      console.warn('[session-watch] load permissions failed', err);
    }
  }

  private applyOwnPermissions(event: {
    playerId: string;
    canStream: boolean;
    canDraw: boolean;
  }): void {
    const selfId = this.auth.user()?.id;
    if (!selfId || event.playerId !== selfId) return;
    this.applyPermissionState(event.canStream, event.canDraw);
  }

  private applyPermissionState(canStream: boolean, canDraw: boolean): void {
    this.canStream.set(canStream);
    this.canDraw.set(canDraw);
    if (!canStream && this.voice.isScreenSharing()) {
      this.voice.stopScreenShare();
    }
    if (!canDraw) {
      this.isDrawMode = false;
    }
    this.cdr.markForCheck();
  }

  private handleKicked(playerId: string): void {
    const selfId = this.auth.user()?.id;
    if (!selfId || playerId !== selfId) return;
    if (this.voice.isJoined()) {
      void this.voice.leave();
    }
    void this.sessionSync.leave();
    this.kickedMessage.set('The coach removed you from this session.');
    this.loadError.set('The coach removed you from this session.');
    this.cdr.markForCheck();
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
      if (row.status === 'reviewing' || row.status === 'completed') {
        this.enterReviewMode();
      } else if (row.status !== 'declined') {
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

  /** Tear down live sync/voice when a session is no longer live (legacy broadcast). */
  private handleSessionEnded(source: string): void {
    console.log('[watch] session_ended broadcast', { source, sessionId: this.sessionId });
    // Prefer Review Mode over the old "Session Ended" boot-out overlay.
    this.enterReviewMode();
  }

  /** Switch from live-mirror → independent async review (also used for completed rewatch). */
  private enterReviewMode(): void {
    if (this.reviewModeEntered) return;
    this.reviewModeEntered = true;
    this.sessionEndedHandled = true;
    this.reviewModeActive.set(true);
    this.stopSessionTimer();
    this.stopStatusPoll();
    this.streamFeed.reset();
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

    const source = this.source;
    const video = this.videoElRef?.nativeElement;
    if (source) {
      source.pause();
      if (video) video.muted = false;
      this.isPlaying = false;
    }

    if (this.sessionId) {
      void this.loadExplanationMarkers(this.sessionId);
      void this.loadSessionNotes(this.sessionId);
    }
    void this.beginProgressTracking();
    this.cdr.markForCheck();
  }

  /** Signed-in player id, but only when they own this session (RLS requires the match). */
  private get progressPlayerId(): string | null {
    const row = this.session();
    const userId = this.auth.user()?.id;
    if (!row || !userId || row.player_id !== userId) return null;
    return userId;
  }

  private async beginProgressTracking(): Promise<void> {
    const playerId = this.progressPlayerId;
    if (!this.sessionId || !playerId || this.progressTimer) return;

    const existing = await this.progress.getProgress(this.sessionId, playerId);
    if (existing) {
      this.resumePosition = Number(existing.last_position) || 0;
      this.applyResumePosition();
    } else {
      // Opening a session is what clears its "NEW" badge, so record it right away.
      this.lastSavedPosition = 0;
      await this.progress.saveProgress(this.sessionId, playerId, 0);
    }

    this.progressReady = true;
    this.progressTimer = setInterval(() => this.saveProgress(), PROGRESS_SAVE_INTERVAL_MS);
  }

  /** Seek to the stored position once both the row and the video metadata are known. */
  private applyResumePosition(): void {
    if (this.resumeApplied || this.resumePosition == null) return;
    const source = this.source;
    if (!source || !this.isReviewing() || !(this.duration > 0)) return;

    const position = this.resumePosition;
    this.resumeApplied = true;
    if (position <= 0 || position >= this.duration - RESUME_END_MARGIN_SEC) return;

    source.seek(position);
    this.currentTime = position;
    this.lastSavedPosition = position;
    this.cdr.markForCheck();
  }

  private saveProgress(force = false): void {
    const playerId = this.progressPlayerId;
    if (!this.sessionId || !playerId || !this.isReviewing() || !this.progressReady) return;
    // Never write before resuming, or the pending position would be overwritten with 0.
    if (this.resumePosition != null && !this.resumeApplied) return;

    const position = this.currentTime;
    if (!Number.isFinite(position)) return;
    if (
      !force &&
      this.lastSavedPosition != null &&
      Math.abs(position - this.lastSavedPosition) < 1
    ) {
      return;
    }

    this.lastSavedPosition = position;
    void this.progress.saveProgress(this.sessionId, playerId, position);
  }

  private stopProgressTracking(): void {
    if (this.progressTimer != null) {
      clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private maybeJoinVoice(status: SessionStatus | null | undefined): void {
    console.log('[voice:player] maybeJoinVoice', {
      status,
      sessionId: this.sessionId,
      voiceJoinStarted: this.voiceJoinStarted,
      voiceJoined: this.voice.isJoined(),
    });
    if (this.sessionEndedHandled || this.reviewModeEntered) return;
    if (status === 'completed' || status === 'reviewing' || status === 'declined') return;
    if (status !== 'live' || !this.sessionId || this.voiceJoinStarted) return;
    this.voiceJoinStarted = true;
    this.stopStatusPoll();
    const name = this.auth.profile()?.display_name || 'Player';
    void this.voice
      .joinSessionVoice({
        sessionId: this.sessionId,
        userName: name,
        userId: this.auth.user()?.id,
        role: 'player',
      })
      .catch((err) => {
        console.error('[voice:player] join failed in maybeJoinVoice', err);
        this.voiceJoinStarted = false;
        this.cdr.markForCheck();
      });
  }

  private setupCanvas(): void {
    const canvas = this.canvasElRef?.nativeElement;
    const target = this.videoElRef?.nativeElement ?? this.youtubeVideoHostRef?.nativeElement;
    if (!canvas || !target) return;

    this.ctx = canvas.getContext('2d');
    this.canvasReady = true;
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    this.resizeObserver.observe(target);
    this.syncCanvasSize();
  }

  private syncCanvasSize(): void {
    const canvas = this.canvasElRef?.nativeElement;
    const target = this.videoElRef?.nativeElement ?? this.youtubeVideoHostRef?.nativeElement;
    if (!target || !canvas || !this.ctx) return;
    canvas.width = target.clientWidth;
    canvas.height = target.clientHeight;
    this.redrawStrokes();
  }

  onLoadedMetadata(): void {
    const source = this.source;
    if (!source) return;
    this.duration = source.getDuration();
    this.persistDuration();
    const video = this.videoElRef?.nativeElement;
    if (video) video.muted = !this.isReviewing();
    if (!this.isReviewing()) {
      source.pause();
      source.seek(0);
      this.currentTime = 0;
    }
    this.applyResumePosition();
    this.setupCanvas();
    this.cdr.markForCheck();
  }

  onTimeUpdate(): void {
    const source = this.source;
    if (!source) return;
    this.currentTime = source.getCurrentTime();
    this.cdr.markForCheck();
  }

  /** Backfill the session's video length so workspace training totals can add up. */
  private persistDuration(): void {
    const row = this.session();
    if (!this.sessionId || !row || row.duration_seconds != null) return;
    if (!Number.isFinite(this.duration) || this.duration <= 0) return;
    const seconds = this.duration;
    void this.sessions.saveDurationIfMissing(this.sessionId, seconds).then(() => {
      this.session.update((current) =>
        current ? { ...current, duration_seconds: seconds } : current
      );
    });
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
    this.saveProgress(true);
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
    const source = this.source;
    const video = this.videoElRef?.nativeElement;
    if (!source || !video) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    if (!this.isPlaying) {
      void source.play().then(() => {
        this.isPlaying = true;
        this.cdr.markForCheck();
      });
    } else {
      source.pause();
      this.isPlaying = false;
      this.cdr.markForCheck();
    }
  }

  onSeekBarInput(event: Event): void {
    if (!this.isReviewing()) return;
    const source = this.source;
    if (!source) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    const value = Number((event.target as HTMLInputElement).value);
    source.seek(value);
    this.currentTime = value;
    this.cdr.markForCheck();
  }


  /**
   * One-time user gesture to satisfy browser autoplay policy for this video
   * element. play()+pause() "unlocks" subsequent programmatic play() calls.
   */
  unlockPlayback(): void {
    const source = this.source;
    const video = this.videoElRef?.nativeElement;
    if (!source || !video) return;

    // User gesture is also a good moment to (re)attempt Daily mic join.
    if (this.status() === 'live') {
      this.maybeJoinVoice('live');
    }

    // Same gesture must unlock Daily remote <audio> (autoplay policy) — sync, not in .then().
    this.voice.unlockRemoteAudio();

    console.log('[watch] unlockPlayback: play()+pause() under user gesture');
    this.applyingRemote = true;
    void source
      .play()
      .then(() => {
        source.pause();
        video.muted = true;
        this.needsPlaybackUnlock.set(false);
        this.playBlockedMessage.set(null);
        console.log('[watch] unlockPlayback: unlocked successfully');
        if (this.pendingPlayAfterUnlock || this.remotePlaying) {
          this.pendingPlayAfterUnlock = false;
          void this.applyRemotePlay(source);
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

  /** Screen-share <video> needs an explicit play() after srcObject attaches. */
  playScreenShareVideo(event?: Event): void {
    const el =
      (event?.target as HTMLVideoElement | undefined) ??
      this.screenShareVideoRef?.nativeElement;
    if (!el) return;
    void el.play().catch((err: unknown) => {
      console.warn('[watch] screen-share video play rejected:', err);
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
    const source = this.source;
    if (!source) return;
    if (this.explanationPlaying()) {
      this.stopExplanationPlayback({ clearDrawings: true });
    }
    source.seek(ann.timestamp);
    this.currentTime = ann.timestamp;
    this.cdr.markForCheck();
  }

  seekToExplanationMarker(marker: ExplanationRow, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.isSoloRecording()) {
      const source = this.source;
      if (!source) return;
      if (this.explanationPlaying()) {
        this.stopExplanationPlayback({ clearDrawings: true });
      }
      source.seek(marker.video_timestamp);
      this.currentTime = marker.video_timestamp;
      this.cdr.markForCheck();
      return;
    }
    if (this.isReviewing()) {
      void this.playExplanation(marker);
      return;
    }
    const source = this.source;
    if (!source) return;
    this.applyingRemote = true;
    source.seek(marker.video_timestamp);
    this.currentTime = marker.video_timestamp;
    this.applyingRemote = false;
    this.cdr.markForCheck();
  }

  async playExplanation(marker: ExplanationRow): Promise<void> {
    if (!this.isReviewing()) return;
    const source = this.source;
    if (!source) return;

    if (this.isSoloRecording()) {
      if (this.explanationPlaying()) {
        this.stopExplanationPlayback({ clearDrawings: true });
      }
      source.seek(marker.video_timestamp);
      this.currentTime = marker.video_timestamp;
      this.cdr.markForCheck();
      return;
    }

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

    source.pause();
    this.isPlaying = false;
    source.seek(exp.video_timestamp);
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
    const source = this.source;
    if (source) {
      source.pause();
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
    if (!this.isStatusReviewing() || !this.sessionId || this.leavingSession()) return;
    this.leavingSession.set(true);
    this.leaveError.set(null);
    this.stopExplanationPlayback({ clearDrawings: true });
    try {
      // Players can't update team_review session status (RLS). Just leave the room.
      if (!this.isTeamReview()) {
        await this.sessions.updateStatus(this.sessionId, 'completed');
      }
      void this.sessionSync.leave();
      void this.voice.leave();
      await this.router.navigate(['/workspace/coaches']);
    } catch (err) {
      console.error('[watch] leave session failed', err);
      this.leaveError.set(errorMessage(err, 'Could not leave session.'));
      this.leavingSession.set(false);
      this.cdr.markForCheck();
    }
  }

  private async loadExplanationMarkers(sessionId: string): Promise<void> {
    try {
      const rows = await this.explanations.listForSession(sessionId);
      this.explanationMarkers = rows;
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
            playerId: row.player_id,
            playerName: row.player_display_name,
          };
        })
        .sort((a, b) => a.timestamp - b.timestamp);
      this.cdr.markForCheck();
      await this.enrichAnnotationsWithRecurringHistory(sessionId);
    } catch (err) {
      console.error('[watch] failed to load session notes', err);
    }
  }

  historyBadgeLabel(numbers: number[] | undefined): string {
    if (!numbers?.length) return '';
    return numbers.map((n) => `Session ${n}`).join(', ');
  }

  private async enrichAnnotationsWithRecurringHistory(sessionId: string): Promise<void> {
    const session = this.session();
    const coachId = session?.coach_id;
    const playerId = session?.player_id || this.auth.user()?.id;
    if (!coachId || !playerId) return;

    const mistakeTexts = this.annotations
      .filter((a) => a.category === 'mistake' && a.kind === 'note' && a.text.trim())
      .map((a) => a.text);
    if (mistakeTexts.length === 0) return;

    try {
      const matches = await this.recurringMistakes.checkRecurringMistakesBatch(
        mistakeTexts,
        { coachId, playerId, currentSessionId: sessionId }
      );
      let changed = false;
      this.annotations = this.annotations.map((a) => {
        if (a.category !== 'mistake' || a.kind !== 'note') return a;
        const match = matches.get(a.text);
        if (!match?.recurring) return a;
        const numbers = match.priorSessions
          .map((s) => s.sessionNumber)
          .filter((n): n is number => typeof n === 'number');
        if (!numbers.length) return a;
        changed = true;
        return { ...a, priorSessionNumbers: numbers };
      });
      if (changed) this.cdr.markForCheck();
    } catch (err) {
      console.warn('[watch] recurring hydrate failed', err);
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
    void this.router.navigate(['/my-coaches']);
  }

  private applySyncEvent(event: SessionSyncEvent): void {
    // Independent review — ignore coach live broadcasts.
    if (this.isReviewing() || this.reviewModeEntered) return;

    const source = this.source;

    switch (event.type) {
      case 'playback': {
        if (!source) {
          console.warn('[watch] playback event ignored — video element missing');
          break;
        }
        this.remotePlaying = event.playing;
        this.applyingRemote = true;

        // Only seek when meaningfully out of sync — avoid thrashing currentTime.
        const drift = Math.abs(source.getCurrentTime() - event.currentTime);
        if (drift > 0.35) {
          console.log('[watch] playback seek for drift', {
            from: source.getCurrentTime(),
            to: event.currentTime,
            drift,
          });
          source.seek(event.currentTime);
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
          void this.applyRemotePlay(source);
        } else {
          source.pause();
          this.isPlaying = false;
          this.pendingPlayAfterUnlock = false;
          this.applyingRemote = false;
          console.log('[watch] playback pause applied at', source.getCurrentTime());
        }
        break;
      }
      case 'seek': {
        if (!source) break;
        // Seek only — do not toggle play/pause here (avoids looking "stuck").
        this.applyingRemote = true;
        source.seek(event.currentTime);
        this.currentTime = event.currentTime;
        this.applyingRemote = false;
        console.log('[watch] seek applied →', event.currentTime, 'playing=', this.remotePlaying);
        break;
      }
      case 'speed': {
        if (!source) break;
        this.playbackRate = event.rate;
        source.setPlaybackRate(event.rate);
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
        const priorSessionNumbers = (event.priorSessions ?? [])
          .map((s) => s.sessionNumber)
          .filter((n): n is number => typeof n === 'number');
        const next: WatchAnnotation = {
          id: event.id,
          timestamp: event.timestamp,
          category: event.category,
          text: event.text ?? '',
          kind: event.kind,
          playerId: event.playerId ?? null,
          playerName: event.playerName ?? null,
          priorSessionNumbers: priorSessionNumbers.length
            ? priorSessionNumbers
            : undefined,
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
      case 'feed_select': {
        // Handled by StreamReviewFeedService before applySyncEvent.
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

  private async applyRemotePlay(source: VideoSource): Promise<void> {
    this.applyingRemote = true;
    this.remotePlaying = true;
    const video = this.videoElRef?.nativeElement;
    if (video) video.muted = true;

    console.log('[watch] calling video.play()', {
      currentTime: source.getCurrentTime(),
      muted: this.videoElRef?.nativeElement?.muted ?? true,
      readyState: this.videoElRef?.nativeElement?.readyState ?? 0,
    });

    try {
      await source.play();
      console.log('[watch] video.play() resolved OK', {
        currentTime: source.getCurrentTime(),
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
