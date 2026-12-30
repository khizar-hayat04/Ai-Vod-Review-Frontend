import {
  Component, Input, Output, EventEmitter, ViewChild, ElementRef, AfterViewInit,
  OnDestroy, OnChanges, SimpleChanges, ChangeDetectorRef, HostListener, SecurityContext, inject, signal
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { SessionPhotoOverlay, SessionTextOverlay } from './sessions/session.model';
import { PresentParticipant, SessionSyncService } from './sessions/session-sync.service';
import { SessionSyncEvent } from './sessions/session-sync.model';
import { ExplanationsService, ExplanationRow, explanationDisplayTitle } from './sessions/explanations.service';
import { ExplanationDrawEventPayload } from './sessions/explanation.model';
import { SessionNoteRow, SessionNotesService } from './sessions/session-notes.service';
import { SessionsService } from './sessions/sessions.service';
import { RecurringMistakesService } from './sessions/recurring-mistakes.service';
import { RecurringMistakeMatch } from './sessions/recurring-mistake.model';
import { AuthService } from './auth/auth.service';
import { VoiceSessionService } from './voice/voice-session.service';
import { DrawToolbarComponent, DrawToolbarTool } from './session/draw-toolbar.component';
import { PlayerAttributionSelectorComponent } from './session/player-attribution-selector.component';
import { NativeVideoSource, VideoSource, YouTubeVideoSource } from './session/video-source';
import { SoloNarrationService } from './session/solo-narration.service';
import { SoloReviewStateService } from './session/solo-review-state.service';
import { VoiceParticipantOverlayComponent } from './shared/voice-participant-overlay/voice-participant-overlay.component';
import { PrivateVideoAccessService } from './shared/private-video-access.service';


type DrawTool = 'pen' | 'circle' | 'arrow' | 'square';
type FlagCategory = 'mistake' | 'good_play' | 'question';
type AnnotationFilter = 'all' | FlagCategory;
interface DrawPoint { x: number; y: number; }
export interface Stroke {
  tool: DrawTool;
  points: DrawPoint[];
  color: string;
  /** Session-timer seconds when the stroke was finished. Solo reviews only. */
  timestamp?: number;
  /** Video playhead seconds when the stroke was drawn. Drives the progress bar and playback. */
  videoTime?: number;
  /** Explanation row this stroke belongs to. Set when editing a saved drawing. */
  explanationId?: string;
}
interface Note {
  id: string;
  timestamp: number;
  /** Video playhead seconds when the note was added. */
  videoTime: number;
  text: string;
  category: FlagCategory;
  playerId?: string | null;
  playerName?: string | null;
  /** Past sessions (workspace numbering) with a similar mistake. */
  priorSessionNumbers?: number[];
}
interface Flag {
  id: string;
  timestamp: number;
  /** Video playhead seconds when the flag was added. */
  videoTime: number;
  category: FlagCategory;
  playerId?: string | null;
  playerName?: string | null;
}
interface AnnotationItem {
  id: string;
  timestamp: number;
  videoTime: number;
  text: string;
  category: FlagCategory;
  kind: 'note' | 'flag';
  playerId?: string | null;
  playerName?: string | null;
  priorSessionNumbers?: number[];
}
interface RecurringAlertState {
  label: string;
  sessionsLabel: string;
  patternKey: string;
}

@Component({
  selector: 'app-video-review',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    DrawToolbarComponent,
    PlayerAttributionSelectorComponent,
    VoiceParticipantOverlayComponent,
  ],
  templateUrl: './video-review.component.html',
  styleUrl: './video-review.component.css'
})
export class VideoReviewComponent implements AfterViewInit, OnDestroy, OnChanges {
  /** VOD source. Omit when feeding a live MediaStream instead. */
  @Input() videoUrl: SafeResourceUrl | null = null;
  @Input() youtubeVideoId: string | null = null;
  /**
   * Live screen-share (or other) MediaStream. When set, bound via srcObject
   * instead of [src]=videoUrl — same player chrome, live source.
   */
  @Input() mediaStream: MediaStream | null = null;
  /**
   * Live unseekable phase (stream_review): wall-clock elapsed timestamps,
   * seek/frame-step/loop/speed locked — same idea as live mirrored watch.
   */
  @Input() liveStreamMode = false;
  /**
   * Editor mode strips live-only controls and notes/flags panels while keeping the
   * playback and scrub logic available for post-session review/editing.
   */
  @Input() mode: 'live' | 'editor' = 'live';
  /**
   * Parent already owns the Realtime sync channel (e.g. stream_review lobby).
   * Still broadcasts when syncSessionId is set; skips join/leave.
   */
  @Input() externalSync = false;
  /** Hide the built-in VOD screen-share control (stream_review has its own). */
  @Input() hideBuiltInScreenShare = false;
  /** When set, coach actions are broadcast on session:{id} for the player watch view. */
  @Input() syncSessionId: string | null = null;
  /** Optional — if omitted, loaded from the session row via syncSessionId. */
  @Input() coachId: string | null = null;
  @Input() playerId: string | null = null;
  @Input() disableExplanationRecording = false;
  @Input() soloRecording = false;
  /** Solo recording: Session timer in seconds, read at the moment of the action. */
  @Input() sessionClock: (() => number) | null = null;
  /** Team Review: require an explicit player pick on every note/flag. */
  @Input() teamReview = false;
  /** Currently-connected players for the attribution selector. */
  @Input() attributionPlayers: PresentParticipant[] = [];
  get voiceCoachName(): string {
    if (this.voice.localRole() === 'coach') {
      return this.auth.profile()?.display_name?.trim() || 'Coach';
    }
    return this.attributionPlayers.find((p) => p.role === 'coach')?.displayName || 'Coach';
  }
  get voiceStudentName(): string | null {
    if (this.voice.localRole() === 'player') {
      return this.auth.profile()?.display_name?.trim() || 'Student';
    }
    return this.attributionPlayers.find((p) => p.role === 'player')?.displayName || null;
  }
  /** Text annotation overlays on the video */
  @Input() textOverlays: SessionTextOverlay[] = [];
  @Output() textOverlaysChange = new EventEmitter<SessionTextOverlay[]>();
  /** Photo annotation overlays on the video */
  @Input() photoOverlays: SessionPhotoOverlay[] = [];
  @Output() photoOverlaysChange = new EventEmitter<SessionPhotoOverlay[]>();
  /** Split points (milliseconds) for the editor cut system */
  @Input() splitPoints: number[] = [];
  @Output() splitPointsChange = new EventEmitter<number[]>();
  /** Section selection and deletion */
  @Input() hasSelectedSection = false;
  @Output() deleteSection = new EventEmitter<void>();
  /** Video edits undo */
  @Input() canUndo = false;
  @Output() undoEdit = new EventEmitter<void>();
  /** Notes and flags for the open session, after a persisted edit. */
  @Output() sessionNotesChange = new EventEmitter<SessionNoteRow[]>();
  /** Saved drawings after a persisted edit. */
  @Output() explanationsChange = new EventEmitter<ExplanationRow[]>();
  /** Timeline override time & duration for editor mode */
  @Input() timelineDuration?: number;
  @Input() timelineCurrentTime?: number;
  @Output() timeUpdate = new EventEmitter<number>();
  @Output() loadedMetadata = new EventEmitter<number>();
  /** Editor mode: emitted when user wants to add an image/video to the main timeline. */
  @Output() addMediaRequest = new EventEmitter<void>();
  /** Editor mode: active inserted media to display on the video stage */
  @Input() activeInsertedMedia?: { name: string; url: string; durationMs: number; type: 'image' | 'video'; originalDurationMs?: number; trimStartMs?: number } | null;
  /** Editor mode: current playback/seek time in seconds within the active inserted media */
  @Input() activeInsertedMediaTime = 0;
  /** Editor mode: emitted when user drags the editor seek bar */
  @Output() timelineSeek = new EventEmitter<number>();
  /** Emitted when playback starts (true) or pauses (false) */
  @Output() playbackStateChange = new EventEmitter<boolean>();
  /** Emitted when inserted video time updates */
  @Output() insertedMediaTimeUpdate = new EventEmitter<number>();
  /** Emitted when inserted video finishes playing its content */
  @Output() insertedMediaEnded = new EventEmitter<void>();


  private readonly sessionSync = inject(SessionSyncService);
  readonly voice = inject(VoiceSessionService);
  private readonly explanations = inject(ExplanationsService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly sessions = inject(SessionsService);
  private readonly recurringMistakes = inject(RecurringMistakesService);
  private readonly auth = inject(AuthService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly privateVideoAccess = inject(PrivateVideoAccessService);
  private readonly soloNarration = inject(SoloNarrationService);
  private readonly soloReview = inject(SoloReviewStateService);
  private soloReviewStateRestored = false;

  /** Resolved pair ids used for recurring-check (inputs or session lookup). */
  private resolvedCoachId: string | null = null;
  private resolvedPlayerId: string | null = null;
  /** Session-scoped suppress list for pause/banner (does not hide badges). */
  private readonly suppressedRecurringKeys = new Set<string>();
  recurringAlert: RecurringAlertState | null = null;

  /**
   * Mic mute control only on live host sessions, and only after Daily voice is joined.
   * Solo /host review (no syncSessionId) never shows this.
   */
  readonly showVoiceMic = () =>
    this.voice.enabled && !!this.syncSessionId && this.voice.isJoined();
  readonly voiceMicMuted = this.voice.micMuted;

  /** Screen share rides on the same live Daily call as the mic. */
  readonly showScreenShare = () =>
    this.voice.enabled &&
    !!this.syncSessionId &&
    this.voice.isJoined() &&
    this.voice.supportsScreenShare &&
    !this.hideBuiltInScreenShare &&
    !this.liveStreamMode;
  readonly screenSharing = this.voice.isScreenSharing;
  readonly screenShareError = this.voice.screenShareError;
  readonly narrationRecording = this.soloNarration.isRecording;
  readonly narrationMuted = this.soloNarration.isMuted;
  readonly narrationRecordingMs = this.soloNarration.recordingMs;
  readonly narrationError = this.soloNarration.error;
  readonly soloScreenStream = signal<MediaStream | null>(null);
  readonly soloScreenShareError = signal<string | null>(null);
  readonly soloScreenShareAudioNotice = signal<string | null>(null);
  readonly soloScreenShareStarting = signal(false);
  readonly activeSource = signal<'video' | 'screen'>('video');
  /** Player pressed "Ask a question" — shown briefly on the coach live view. */
  playerAskingQuestion = false;
  private askingQuestionTimer: ReturnType<typeof setTimeout> | null = null;

  @ViewChild('videoStage') videoStageRef!: ElementRef<HTMLDivElement>;
  @ViewChild('videoWrapper') videoWrapperRef!: ElementRef<HTMLDivElement>;
  @ViewChild('videoEl') videoElRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('soloScreenVideo') soloScreenVideoRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('insertedMediaVideoEl') insertedMediaVideoElRef?: ElementRef<HTMLVideoElement>;
  @ViewChild('youtubeVideoHost') youtubeVideoHostRef?: ElementRef<HTMLDivElement>;
  @ViewChild('canvasEl') canvasElRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('controlsBar') controlsBarRef!: ElementRef<HTMLDivElement>;
  @ViewChild('textToolBtn') textToolBtnRef?: ElementRef<HTMLButtonElement>;
  @ViewChild('photoToolBtn') photoToolBtnRef?: ElementRef<HTMLButtonElement>;
  @ViewChild('sideNoteInput') sideNoteInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('panelNoteInput') panelNoteInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild(DrawToolbarComponent) drawToolbar?: DrawToolbarComponent;

  isPlaying = false;
  /** True once the inserted video has a decoded frame. Until then the previous frame stays visible. */
  insertedMediaReady = false;
  currentTime = 0;
  duration = 0;
  /** Programmatic source/insert pauses should not be reported as a user pause. */
  private suppressPlaybackEvents = 0;
  /** Seek/play requested for the inserted video before its element has metadata. */
  private pendingInsertedSec: number | null = null;
  private pendingInsertedPlay = false;

  /** Timestamp source for annotations (flags/notes/explanations). Seconds. */
  get effectiveTimestamp(): number {
    if (this.soloRecording) {
      const clock = this.sessionClock?.();
      if (typeof clock === 'number' && Number.isFinite(clock)) return Math.max(0, clock);
      return this.soloNarration.elapsedRecordingMs() / 1000;
    }
    return this.currentTime;
  }
  playbackRate = 1;
  readonly speedOptions = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 8] as const;
  isSpeedMenuOpen = false;
  speedPanelLeft = 0;
  speedPanelBottom = 80;

  get speedSliderIndex(): number {
    const opts = this.speedOptions as readonly number[];
    const idx = opts.indexOf(this.playbackRate);
    return idx >= 0 ? idx : opts.indexOf(1);
  }

  readonly speedTickLabels = [
    { index: 0, label: '0.25x' },
    { index: 3, label: '1x' },
    { index: 6, label: '2x' },
    { index: 8, label: '4x' },
    { index: 9, label: '8x' },
  ] as const;
  isDrawMode = false;
  isFullscreen = false;
  isToolbarOpen = false;
  showVolumeSlider = false;
  isZoomMode = false;
  isZoomed = false;
  isFullscreenNotesOpen = false;
  showZoomPresetMenu = false;
  zoomSelectionActive = false;
  zoomSelectionCenter: DrawPoint | null = null;
  activeZoomScale: number | null = null;
  activeZoomBoxSize = 0;
  zoomScale = 1;
  zoomOffsetX = 0;
  zoomOffsetY = 0;
  volume = 1;
  isMuted = false;
  currentTool: DrawToolbarTool = 'pen';
  /** Team Review: which connected player the next note/flag is about. None until picked. */
  selectedPlayerId: string | null = null;
  readonly drawColors = [
    { id: 'white', label: 'White', value: '#f5f5f5' },
    { id: 'red', label: 'Red', value: '#e74c3c' },
    { id: 'yellow', label: 'Yellow', value: '#f1c40f' },
    { id: 'cyan', label: 'Cyan', value: '#22d3ee' },
  ] as const;
  currentColor: string = this.drawColors[0].value;

  // ---- A–B loop ----
  loopStart: number | null = null;
  loopEnd: number | null = null;
  isLooping = false;
  isLoopMenuOpen = false;
  private loopRafId: number | null = null;
  private loopLastTime = 0;

  strokes: Stroke[] = [];
  redoStack: Stroke[] = [];
  notes: Note[] = [];
  flags: Flag[] = [];
  annotationItems: AnnotationItem[] = [];
  /** Saved coach explanations for this live session (progress-bar markers). */
  explanationMarkers: ExplanationRow[] = [];
  /** Explanation currently being edited in the session editor. */
  editingExplanationId: string | null = null;
  editingAnnotationId: string | null = null;
  private readonly boundExplanationIds = new Set<string>();
  /** Drawings kept for playback after an explanation save clears the canvas. */
  private savedPlaybackStrokes: Stroke[] = [];
  private explanationsLoaded = false;
  private drawingPersistChain: Promise<void> = Promise.resolve();
  private noteEditCommit = false;
  newNoteText = '';
  lastAnnotationMessage = '';

  /** Category used when adding a text note from the Notes panel. */
  selectedCategory: FlagCategory = 'mistake';
  /** Filter chip for the Notes & Flags list (applies to notes and flags). */
  annotationFilter: AnnotationFilter = 'all';
  /** Flag button popover in the bottom bar. */
  isFlagMenuOpen = false;
  isShortcutsHelpOpen = false;

  // ---- Text Annotations ----
  isTextModalOpen = false;
  editingTextOverlayId: string | null = null;
  selectedTextOverlayId: string | null = null;
  textModalContent = '';
  textModalStartTimeStr = '00:00';
  textModalEndTimeStr = '00:05';
  textModalColor: string = '#ffffff';
  textModalLeft = 0;
  textModalBottom = 80;
  private wasPlayingBeforeModal = false;

  // ---- Photo Annotations ----
  selectedPhotoOverlayId: string | null = null;
  @ViewChild('photoFileInput') photoFileInputRef?: ElementRef<HTMLInputElement>;

  // ---- Photo Modal (two-step: upload → duration) ----
  isPhotoModalOpen = false;
  photoModalStep: 'upload' | 'duration' = 'upload';
  /** Base64 data URL of the image selected in step 1. */
  photoModalDataUrl: string | null = null;
  photoModalWidthPct = 0;
  photoModalHeightPct = 0;
  photoModalLeft = 0;
  photoModalBottom = 80;

  readonly textAnnotationColors = [
    { id: 'white', label: 'White', value: '#ffffff' },
    { id: 'black', label: 'Black', value: '#000000' },
    { id: 'red', label: 'Red', value: '#ef4444' },
  ] as const;

  get parsedStartTime(): number | null {
    return this.parseTimeToSeconds(this.textModalStartTimeStr);
  }

  get parsedEndTime(): number | null {
    return this.parseTimeToSeconds(this.textModalEndTimeStr);
  }

  get isTimeRangeValid(): boolean {
    const start = this.parsedStartTime;
    const end = this.parsedEndTime;
    return start !== null && end !== null && end > start;
  }

  get textModalDurationLabel(): string {
    const start = this.parsedStartTime;
    const end = this.parsedEndTime;
    if (start === null || end === null) {
      return 'Invalid timestamp format';
    }
    if (end <= start) {
      return 'End time must be after start time';
    }
    const diff = end - start;
    const rounded = Math.round(diff * 10) / 10;
    const unit = rounded === 1 ? 'second' : 'seconds';
    return `Duration: ${rounded} ${unit}`;
  }

  get isTextModalSaveValid(): boolean {
    return (
      this.textModalContent.trim().length > 0 &&
      this.isTimeRangeValid
    );
  }

  get isPhotoModalSaveValid(): boolean {
    return !!this.photoModalDataUrl && this.isTimeRangeValid;
  }


  readonly shortcutRows: Array<{ keys: string; action: string }> = [
    { keys: 'Space', action: 'Play / Pause' },
    { keys: 'Hold Space', action: 'Temporary 2x speed' },
    { keys: 'M', action: 'Mute / Unmute' },
    { keys: 'D', action: 'Toggle Draw tools' },
    { keys: 'F', action: 'Add flag (active category)' },
    { keys: 'N', action: 'Notes panel / focus note' },
    { keys: 'Z then 1', action: 'Zoom 3.5x' },
    { keys: 'Z then 2', action: 'Zoom 3x' },
    { keys: 'Z then 3', action: 'Zoom 2x' },
    { keys: 'Ctrl+Z', action: 'Undo draw' },
    { keys: 'Ctrl+Y', action: 'Redo draw' },
    { keys: '← / →', action: 'Step frame' },
  ];

  readonly categoryOptions: Array<{ id: FlagCategory; label: string; color: string }> = [
    { id: 'mistake', label: 'Mistake', color: '#e74c3c' },
    { id: 'good_play', label: 'Good Play', color: '#2ecc71' },
    { id: 'question', label: 'Question', color: '#f1c40f' },
  ];

  private readonly categoryColors: Record<FlagCategory, string> = {
    mistake: '#e74c3c',
    good_play: '#2ecc71',
    question: '#f1c40f',
  };

  private resizeObserver: ResizeObserver | null = null;
  private controlsResizeObserver: ResizeObserver | null = null;
  private isDrawing = false;
  private strokeStart: DrawPoint | null = null;
  private currentStroke: Stroke | null = null;
  private ctx!: CanvasRenderingContext2D;

  private zoomChordArmed = false;
  private zoomChordTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly zoomChordMs = 1500;

  private spaceKeyDown = false;
  private spaceHoldActive = false;
  private spaceHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private rateBeforeSpaceHold = 1;
  private readonly spaceHoldMs = 200;

  /** Wall-clock origin for liveStreamMode note/flag timestamps. */
  private liveEpochMs: number | null = null;
  private liveTickTimer: ReturnType<typeof setInterval> | null = null;
  private boundMediaStream: MediaStream | null = null;
  private videoSource: VideoSource | null = null;
  private sourceSubscriptions: Array<() => void> = [];
  private stopPrivateVideoAccess: (() => void) | null = null;
  privateVideoError: string | null = null;
  private destroyed = false;

  constructor(private cdr: ChangeDetectorRef) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['mediaStream'] && this.videoElRef) {
      this.applyMediaStream(this.mediaStream);
    }
    if (
      (changes['videoUrl'] || changes['syncSessionId']) &&
      this.videoElRef &&
      !this.stopPrivateVideoAccess
    ) {
      void this.attachPrivateVideoAccess();
    }
    if (changes['coachId'] && this.coachId?.trim()) {
      this.resolvedCoachId = this.coachId.trim();
    }
    if (changes['playerId'] && this.playerId?.trim()) {
      this.resolvedPlayerId = this.playerId.trim();
    }
    if (changes['attributionPlayers'] && this.selectedPlayerId) {
      const stillPresent = this.attributionPlayers.some(
        (p) => p.userId === this.selectedPlayerId
      );
      if (!stillPresent) this.selectedPlayerId = null;
    }
    if (changes['activeInsertedMedia']) {
      const prev = changes['activeInsertedMedia'].previousValue as { url?: string; type?: string } | null | undefined;
      const next = this.activeInsertedMedia;
      const identityChanged = !next || !prev || prev.url !== next.url || prev.type !== next.type;
      if (identityChanged) {
        this.insertedMediaReady = next?.type === 'image';
      }
    }
    if (
      changes['activeInsertedMediaTime'] &&
      this.pendingInsertedSec == null &&
      this.insertedMediaVideoElRef?.nativeElement
    ) {
      const el = this.insertedMediaVideoElRef.nativeElement;
      // Only seek if substantial jump/scrubbing to avoid interrupting active playback
      if (Math.abs(el.currentTime - this.activeInsertedMediaTime) > 0.25) {
        el.currentTime = this.activeInsertedMediaTime;
      }
    }
  }

  ngAfterViewInit(): void {
    const canvas = this.canvasElRef.nativeElement;
    this.ctx = canvas.getContext('2d')!;
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    const mediaElement = this.videoElRef?.nativeElement ?? this.youtubeVideoHostRef?.nativeElement;
    if (mediaElement) this.resizeObserver.observe(mediaElement);
    if (this.youtubeVideoId && this.youtubeVideoHostRef) {
      void YouTubeVideoSource.create(this.youtubeVideoHostRef.nativeElement, this.youtubeVideoId).then((source) => {
        this.videoSource = source;
        this.sourceSubscriptions = [
          source.onReady(() => this.onLoadedMetadata()),
          source.onTimeUpdate(() => this.onTimeUpdate()),
          source.onPlay(() => this.onPlay()),
          source.onPause(() => this.onPause()),
        ];
      });
    } else if (this.videoElRef) {
      this.videoSource = new NativeVideoSource(this.videoElRef.nativeElement);
      void this.attachPrivateVideoAccess();
      if (this.soloRecording && this.syncSessionId) {
        void this.soloNarration.start(
          this.syncSessionId,
          this.videoElRef.nativeElement,
          this.canvasElRef.nativeElement,
          () =>
            this.activeSource() === 'screen'
              ? this.soloScreenVideoRef?.nativeElement ?? null
              : this.videoElRef.nativeElement
        );
      }
    }
    this.syncCanvasSize();
    this.syncAnnotations();
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    window.addEventListener('resize', this.onWindowResize);
    // Observe controls bar size to dynamically compute panel bottom offset
    try {
      this.controlsResizeObserver = new ResizeObserver(() => {
        this.updateControlsHeight();
      });
      if (this.controlsBarRef && this.controlsBarRef.nativeElement) {
        this.controlsResizeObserver.observe(this.controlsBarRef.nativeElement);
      }
    } catch (e) {
      // ResizeObserver not supported - fallback to window resize listener
      window.addEventListener('resize', this.updateControlsHeight);
    }
    // Initial update
    setTimeout(() => this.updateControlsHeight(), 50);

    if (this.mediaStream) {
      this.applyMediaStream(this.mediaStream);
    }

    if (this.syncSessionId) {
      if (!this.externalSync) {
        void this.sessionSync
          .joinBroadcaster(this.syncSessionId, (event) => this.onInboundSync(event))
          .catch((err) => {
            console.error('Failed to join session sync channel', err);
          });
      }
      void this.resolvePairIds().then(() => {
        if (this.syncSessionId) {
          void this.loadSessionNotes(this.syncSessionId);
        }
      });
      void this.loadExplanationMarkers(this.syncSessionId);
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.stopSoloScreenSharing();
    this.sourceSubscriptions.forEach((unsubscribe) => unsubscribe());
    this.stopPrivateVideoAccess?.();
    this.stopPrivateVideoAccess = null;
    this.videoSource?.destroy();
    this.hideExplanationMarkerTooltip();
    this.stopLiveClock();
    this.resizeObserver?.disconnect();
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    window.removeEventListener('resize', this.onWindowResize);
    this.controlsResizeObserver?.disconnect();
    this.stopLoopMonitor();
    this.clearZoomChord();
    this.clearSpaceHold(true);
    if (this.askingQuestionTimer != null) {
      clearTimeout(this.askingQuestionTimer);
      this.askingQuestionTimer = null;
    }

    try { window.removeEventListener('resize', this.updateControlsHeight); } catch {}
    if (this.syncSessionId && !this.externalSync) {
      void this.sessionSync.leave();
    }
  }

  get videoPlaybackUrl(): SafeResourceUrl | null {
    const raw = this.sanitizer.sanitize(SecurityContext.RESOURCE_URL, this.videoUrl);
    return raw?.startsWith('r2://') ? null : this.videoUrl;
  }

  private async attachPrivateVideoAccess(): Promise<void> {
    const sessionId = this.syncSessionId;
    const element = this.videoElRef?.nativeElement;
    const reference = this.sanitizer.sanitize(SecurityContext.RESOURCE_URL, this.videoUrl);
    if (!sessionId || !element || !reference?.startsWith('r2://')) return;
    try {
      const stop = await this.privateVideoAccess.attach(
        sessionId,
        reference,
        element,
        (message) => {
          this.privateVideoError = message;
          this.cdr.markForCheck();
        }
      );
      if (this.destroyed) stop();
      else this.stopPrivateVideoAccess = stop;
    } catch (error) {
      if (!this.destroyed) {
        console.error('Could not load authorized private video', error);
        this.privateVideoError = 'Could not load this private video. Refresh the session and try again.';
        this.cdr.markForCheck();
      }
    }
  }

  onDrawOpenChange(open: boolean): void {
    this.isToolbarOpen = open;
    this.isDrawMode = open;
    if (open) {
      this.isFlagMenuOpen = false;
      this.isLoopMenuOpen = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.zoomSelectionActive = false;
      this.zoomSelectionCenter = null;
      this.isSpeedMenuOpen = false;
      this.videoElRef?.nativeElement.pause();
      this.syncCanvasSize();
    }
    this.cdr.markForCheck();
  }

  onDrawToolChange(tool: DrawToolbarTool): void {
    this.currentTool = tool;
    this.isDrawMode = true;
    this.cdr.markForCheck();
  }

  onDrawColorChange(color: string): void {
    this.currentColor = color;
    this.isDrawMode = true;
    this.cdr.markForCheck();
  }

  onToolbarExplanationSaved(row: ExplanationRow): void {
    const pinned = this.strokes
      .filter((stroke) => this.strokePlaybackTime(stroke) != null)
      .map((stroke) => ({
        ...stroke,
        explanationId: row.id,
        videoTime: stroke.videoTime ?? this.currentTime,
        points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
      }));
    this.savedPlaybackStrokes = [...this.savedPlaybackStrokes, ...pinned];
    this.upsertExplanationMarker(row);
    this.broadcastSync({
      type: 'explanation_saved',
      id: row.id,
      video_timestamp: row.video_timestamp,
    });
    this.cdr.markForCheck();
  }

  explanationMarkerTitle(exp: ExplanationRow): string {
    return explanationDisplayTitle(exp);
  }

  /** Instant custom tooltip (replaces native title= delay). */
  explanationMarkerTooltip: { text: string; left: number; top: number } | null = null;
  annotationMarkerTooltip: { text: string; left: number; top: number } | null = null;
  private explanationMarkerTooltipRaf: number | null = null;

  /** Tooltip for text overlay timeline markers. */
  textOverlayMarkerTooltip: { text: string; left: number; top: number } | null = null;
  private textOverlayMarkerTooltipRaf: number | null = null;

  showExplanationMarkerTooltip(event: Event, exp: ExplanationRow): void {
    const marker = event.currentTarget as HTMLElement | null;
    if (!marker) return;
    const rect = marker.getBoundingClientRect();
    this.explanationMarkerTooltip = {
      text: this.explanationMarkerTitle(exp),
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

  showTextOverlayMarkerTooltip(event: Event, overlay: SessionTextOverlay): void {
    const marker = event.currentTarget as HTMLElement | null;
    if (!marker) return;
    const rect = marker.getBoundingClientRect();
    const startLabel = this.formatTime(overlay.start_ms / 1000);
    const endLabel = this.formatTime(overlay.end_ms / 1000);
    const text = `«${overlay.text}»  ${startLabel} – ${endLabel}`;
    this.textOverlayMarkerTooltip = {
      text,
      left: rect.left + rect.width / 2,
      top: rect.top - 8,
    };
    this.cdr.markForCheck();
    if (this.textOverlayMarkerTooltipRaf != null) {
      cancelAnimationFrame(this.textOverlayMarkerTooltipRaf);
    }
    this.textOverlayMarkerTooltipRaf = requestAnimationFrame(() => {
      this.textOverlayMarkerTooltipRaf = null;
    });
  }

  hideTextOverlayMarkerTooltip(): void {
    if (this.textOverlayMarkerTooltipRaf != null) {
      cancelAnimationFrame(this.textOverlayMarkerTooltipRaf);
      this.textOverlayMarkerTooltipRaf = null;
    }
    if (!this.textOverlayMarkerTooltip) return;
    this.textOverlayMarkerTooltip = null;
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


  /** Expose the main <video> for stream_review canvas capture. */
  getVideoElement(): HTMLVideoElement | null {
    return this.videoElRef?.nativeElement ?? null;
  }

  private onInboundSync(event: SessionSyncEvent): void {
    this.applyRemoteSync(event);
  }

  /** Apply inbound sync (asking_question, draw/zoom/notes). Used by externalSync parents. */
  applyRemoteSync(event: SessionSyncEvent): void {
    if (event.type === 'asking_question') {
      this.playerAskingQuestion = true;
      this.cdr.markForCheck();
      if (this.askingQuestionTimer != null) clearTimeout(this.askingQuestionTimer);
      this.askingQuestionTimer = setTimeout(() => {
        this.playerAskingQuestion = false;
        this.askingQuestionTimer = null;
        this.cdr.markForCheck();
      }, 8000);
      return;
    }

    switch (event.type) {
      case 'draw':
        this.strokes = [
          ...this.strokes,
          { tool: event.tool, color: event.color, points: event.points },
        ];
        this.redoStack = [];
        this.redrawStrokes();
        break;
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
      case 'draw_clear':
        this.strokes = [];
        this.redoStack = [];
        this.redrawStrokes();
        break;
      case 'zoom':
        this.zoomScale = event.scale;
        this.zoomOffsetX = event.originX;
        this.zoomOffsetY = event.originY;
        this.isZoomed = event.scale !== 1;
        break;
      case 'zoom_reset':
        this.zoomScale = 1;
        this.zoomOffsetX = 0;
        this.zoomOffsetY = 0;
        this.isZoomed = false;
        break;
      case 'note_added': {
        if (this.notes.some((n) => n.id === event.id) || this.flags.some((f) => f.id === event.id)) {
          break;
        }
        if (event.kind === 'flag' || !event.text) {
          this.flags = [
            ...this.flags,
            {
              id: event.id,
              timestamp: event.timestamp,
              videoTime: event.timestamp,
              category: event.category,
              playerId: event.playerId ?? null,
              playerName: event.playerName ?? null,
            },
          ];
        } else {
          this.notes = [
            ...this.notes,
            {
              id: event.id,
              timestamp: event.timestamp,
              videoTime: event.timestamp,
              text: event.text,
              category: event.category,
              playerId: event.playerId ?? null,
              playerName: event.playerName ?? null,
            },
          ];
        }
        this.syncAnnotations();
        break;
      }
      case 'note_deleted':
        this.notes = this.notes.filter((n) => n.id !== event.id);
        this.flags = this.flags.filter((f) => f.id !== event.id);
        this.syncAnnotations();
        break;
      default:
        break;
    }
    this.cdr.markForCheck();
  }

  private applyMediaStream(stream: MediaStream | null): void {
    const el = this.videoElRef?.nativeElement;
    if (!el) return;
    if (stream === this.boundMediaStream) return;

    if (stream) {
      el.removeAttribute('src');
      el.srcObject = stream;
      // First attach: mute for autoplay policy. Later feed switches keep coach mute choice.
      if (this.boundMediaStream == null) {
        el.muted = true;
        this.isMuted = true;
      } else {
        el.muted = this.isMuted;
      }
      el.volume = this.volume;
      el.playbackRate = this.playbackRate;
      el.playsInline = true;
      this.boundMediaStream = stream;
      if (this.liveStreamMode) {
        this.startLiveClock();
      }
      void el.play().then(() => {
        this.isPlaying = true;
        el.playbackRate = this.playbackRate;
        this.cdr.markForCheck();
      }).catch(() => {
        /* autoplay may need a gesture; muted usually allows it */
      });
    } else {
      el.srcObject = null;
      this.boundMediaStream = null;
      if (this.liveStreamMode) {
        this.stopLiveClock();
      }
    }
    this.syncCanvasSize();
    this.cdr.markForCheck();
  }

  private startLiveClock(): void {
    if (this.liveEpochMs == null) {
      this.liveEpochMs = performance.now();
    }
    if (this.liveTickTimer != null) return;
    this.liveTickTimer = setInterval(() => {
      if (this.liveEpochMs == null) return;
      this.currentTime = (performance.now() - this.liveEpochMs) / 1000;
      // Grow duration so flag/note markers can position along the bar.
      this.duration = Math.max(this.duration, this.currentTime);
      this.isPlaying = true;
      this.cdr.markForCheck();
    }, 250);
  }

  private stopLiveClock(): void {
    if (this.liveTickTimer != null) {
      clearInterval(this.liveTickTimer);
      this.liveTickTimer = null;
    }
  }

  updateControlsHeight = () => {
    try {
      const el = this.controlsBarRef?.nativeElement;
      const h = el ? el.getBoundingClientRect().height : 72;
      // set CSS variable on the stage element so CSS can use it for panel bottom/height
      if (this.videoStageRef && this.videoStageRef.nativeElement) {
        this.videoStageRef.nativeElement.style.setProperty('--controls-height', `${h}px`);
      }
    } catch (e) {
      // ignore
    }
  };

  private syncCanvasSize() {
    const video = this.videoElRef?.nativeElement;
    const host = this.youtubeVideoHostRef?.nativeElement;
    const canvas = this.canvasElRef.nativeElement;
    canvas.width = video?.clientWidth ?? host?.clientWidth ?? 0;
    canvas.height = video?.clientHeight ?? host?.clientHeight ?? 0;
    this.redrawStrokes();
  }

  // ---- Playback ----
  togglePlay() {
    if (this.isSoloScreenActive) return;
    if (this.isPlaying) {
      this.pause();
    } else {
      void this.play();
    }
  }

  pause(): void {
    this.pendingInsertedPlay = false;
    this.isPlaying = false;
    this.playbackStateChange.emit(false);

    if (this.videoSource) {
      this.videoSource.pause();
    }
    const video = this.videoElRef?.nativeElement;
    if (video && !video.paused) {
      video.pause();
    }
    const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
    if (insertedVideo && !insertedVideo.paused) {
      insertedVideo.pause();
    }
    this.cdr.markForCheck();
  }

  play(): Promise<void> | void {
    if (this.mode === 'editor' && this.activeInsertedMedia) {
      // Pause the source without reporting a user pause — that event was
      // clearing playback intent before the inserted clip could start.
      this.withSuppressedPlaybackEvents(() => {
        const sourceVideo = this.videoElRef?.nativeElement;
        if (sourceVideo && !sourceVideo.paused) sourceVideo.pause();
        this.videoSource?.pause();
      });
      this.isPlaying = true;
      this.playbackStateChange.emit(true);

      if (this.activeInsertedMedia.type === 'video') {
        const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
        if (insertedVideo) {
          insertedVideo.volume = this.volume;
          insertedVideo.muted = this.isMuted;
          insertedVideo.playbackRate = this.playbackRate;
          const target = Number.isFinite(this.activeInsertedMediaTime) ? this.activeInsertedMediaTime : 0;
          this.pendingInsertedSec = Math.max(0, target);
          this.pendingInsertedPlay = true;
          this.applyPendingInsertedPlayback();
          this.cdr.markForCheck();
          return;
        }
      }
      this.cdr.markForCheck();
      return;
    }

    if (this.videoSource) {
      this.isPlaying = true;
      this.playbackStateChange.emit(true);
      return this.videoSource.play();
    }
    const video = this.videoElRef?.nativeElement;
    if (video && video.paused) {
      this.isPlaying = true;
      this.playbackStateChange.emit(true);
      return video.play();
    }
  }

  pauseSourceVideo(): void {
    this.withSuppressedPlaybackEvents(() => {
      const video = this.videoElRef?.nativeElement;
      if (video && !video.paused) video.pause();
      this.videoSource?.pause();
    });
  }

  pauseInsertedMediaVideo(): void {
    this.withSuppressedPlaybackEvents(() => {
      const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
      if (insertedVideo && !insertedVideo.paused) insertedVideo.pause();
    });
  }

  seekInsertedMediaTo(seconds: number): void {
    const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
    if (insertedVideo && Number.isFinite(seconds)) {
      insertedVideo.currentTime = Math.max(0, seconds);
    }
  }

  getSourceCurrentTime(): number {
    return this.videoSource?.getCurrentTime() ?? this.videoElRef?.nativeElement.currentTime ?? 0;
  }

  getInsertedCurrentTime(): number | null {
    const el = this.insertedMediaVideoElRef?.nativeElement;
    if (!el || !Number.isFinite(el.currentTime)) return null;
    return el.currentTime;
  }

  isInsertedVideoPaused(): boolean {
    const el = this.insertedMediaVideoElRef?.nativeElement;
    return !el || el.paused;
  }

  /** Pause whichever element is running without treating it as a user pause. */
  holdOutgoingMedia(): void {
    this.withSuppressedPlaybackEvents(() => {
      const source = this.videoElRef?.nativeElement;
      if (source && !source.paused) source.pause();
      this.videoSource?.pause();
      const inserted = this.insertedMediaVideoElRef?.nativeElement;
      if (inserted && !inserted.paused) inserted.pause();
    });
  }

  /** Play the main source at a local timestamp. Does not consult inserted-media state. */
  showSourceClip(sourceSec: number, play: boolean): void {
    this.pendingInsertedPlay = false;
    this.pendingInsertedSec = null;
    this.withSuppressedPlaybackEvents(() => {
      const inserted = this.insertedMediaVideoElRef?.nativeElement;
      if (inserted && !inserted.paused) inserted.pause();
    });
    const seconds = Math.max(0, sourceSec);
    if (this.videoSource) this.videoSource.seek(seconds);
    else if (this.videoElRef) this.videoElRef.nativeElement.currentTime = seconds;
    this.currentTime = seconds;
    this.isPlaying = play;
    const video = this.videoElRef?.nativeElement;
    if (play) {
      if (!video || video.paused) {
        const pending = this.videoSource ? this.videoSource.play() : video?.play();
        void pending?.catch(() => undefined);
      }
    } else {
      this.withSuppressedPlaybackEvents(() => {
        if (video && !video.paused) video.pause();
        this.videoSource?.pause();
      });
    }
    this.cdr.markForCheck();
  }

  /** Play an inserted video at a local source timestamp. */
  showInsertedClip(sourceSec: number, play: boolean): void {
    this.withSuppressedPlaybackEvents(() => {
      const source = this.videoElRef?.nativeElement;
      if (source && !source.paused) source.pause();
      this.videoSource?.pause();
    });
    this.pendingInsertedSec = Math.max(0, sourceSec);
    this.pendingInsertedPlay = play;
    this.isPlaying = play;
    this.applyPendingInsertedPlayback();
    this.cdr.markForCheck();
  }

  /** Hold an inserted image. The editor clock advances the timeline for its duration. */
  showInsertedImage(play: boolean): void {
    this.pendingInsertedPlay = false;
    this.pendingInsertedSec = null;
    this.withSuppressedPlaybackEvents(() => {
      const source = this.videoElRef?.nativeElement;
      if (source && !source.paused) source.pause();
      this.videoSource?.pause();
      const inserted = this.insertedMediaVideoElRef?.nativeElement;
      if (inserted && !inserted.paused) inserted.pause();
    });
    this.isPlaying = play;
    this.cdr.markForCheck();
  }

  /** True when the source file itself has finished, as opposed to a mid-timeline cut. */
  private isEditorSourceAtEnd(): boolean {
    const video = this.videoElRef?.nativeElement;
    if (!video) return false;
    if (video.ended) return true;
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return false;
    return video.currentTime >= duration - 0.05;
  }

  private withSuppressedPlaybackEvents(fn: () => void): void {
    this.suppressPlaybackEvents++;
    try {
      fn();
    } finally {
      this.suppressPlaybackEvents--;
    }
  }

  private applyPendingInsertedPlayback(): void {
    const el = this.insertedMediaVideoElRef?.nativeElement;
    if (!el) return;
    el.volume = this.volume;
    el.muted = this.isMuted;
    el.playbackRate = this.playbackRate;

    const target = this.pendingInsertedSec;
    const hasMetadata = el.readyState >= HTMLMediaElement.HAVE_METADATA;
    if (!hasMetadata) {
      if (this.pendingInsertedPlay) this.isPlaying = true;
      return;
    }

    if (target != null && Math.abs((el.currentTime || 0) - target) > 0.04) {
      try {
        el.currentTime = target;
      } catch {
        // Seek is retried from loadedmetadata / canplay.
      }
    } else if (target == null && Number.isFinite(this.activeInsertedMediaTime) && this.activeInsertedMediaTime >= 0) {
      if (Math.abs(el.currentTime - this.activeInsertedMediaTime) > 0.25) {
        try { el.currentTime = this.activeInsertedMediaTime; } catch { /* ignore */ }
      }
    }

    const shouldPlay = this.pendingInsertedPlay;
    if (shouldPlay) {
      if (el.paused) void el.play().catch(() => undefined);
    } else if (!el.paused) {
      this.withSuppressedPlaybackEvents(() => el.pause());
    }
  }

  onInsertedMediaPlay(): void {
    this.isPlaying = true;
    this.playbackStateChange.emit(true);
    this.cdr.markForCheck();
  }

  onInsertedMediaPause(): void {
    if (this.suppressPlaybackEvents > 0) return;
    if (this.mode === 'editor' && this.activeInsertedMedia?.type === 'video') {
      const el = this.insertedMediaVideoElRef?.nativeElement;
      // Reaching the end pauses the element; the editor continues into the next clip.
      if (el?.ended) return;
      if (el?.paused && this.isPlaying) {
        this.isPlaying = false;
        this.playbackStateChange.emit(false);
        this.cdr.markForCheck();
      }
    }
  }

  onInsertedMediaTimeUpdate(): void {
    const el = this.insertedMediaVideoElRef?.nativeElement;
    if (!el) return;
    this.insertedMediaTimeUpdate.emit(el.currentTime);
  }

  onInsertedMediaEnded(): void {
    this.insertedMediaEnded.emit();
  }

  onInsertedMediaLoadedMetadata(event: Event): void {
    const el = event.target as HTMLVideoElement;
    if (!el) return;
    this.applyPendingInsertedPlayback();
    this.cdr.markForCheck();
  }

  onInsertedMediaFrameReady(): void {
    if (this.insertedMediaReady) return;
    this.insertedMediaReady = true;
    this.cdr.markForCheck();
  }

  onInsertedMediaCanPlay(event: Event): void {
    const el = event.target as HTMLVideoElement;
    if (!el) return;
    this.applyPendingInsertedPlayback();
  }

  get isEditorMode(): boolean {
    return this.mode === 'editor';
  }

  get isSoloScreenActive(): boolean {
    return this.soloRecording && this.activeSource() === 'screen';
  }

  /** Edit saved notes, flags, and drawings only for an editor opened on a session. */
  get sessionAnnotationsEditable(): boolean {
    return this.isEditorMode && !!this.syncSessionId;
  }

  get displayDuration(): number {
    return this.timelineDuration != null && this.timelineDuration > 0
      ? this.timelineDuration
      : this.duration;
  }

  get displayCurrentTime(): number {
    return this.timelineCurrentTime != null
      ? this.timelineCurrentTime
      : this.currentTime;
  }

  get videoTransform() {
    return `translate(${this.zoomOffsetX}px, ${this.zoomOffsetY}px) scale(${this.zoomScale})`;
  }

  get zoomSelectionLeft(): number {
    if (!this.zoomSelectionCenter) return 0;
    return this.zoomSelectionCenter.x - this.activeZoomBoxSize / 2;
  }

  get zoomSelectionTop(): number {
    if (!this.zoomSelectionCenter) return 0;
    return this.zoomSelectionCenter.y - this.activeZoomBoxSize / 2;
  }

  getZoomPresetSquareSize(zoomScale: number): number {
    if (zoomScale >= 3.5) return 200;
    if (zoomScale >= 3) return 300;
    return 350;
  }

  toggleZoomMode(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.showZoomPresetMenu = !this.showZoomPresetMenu;
    if (!this.showZoomPresetMenu) {
      this.isZoomMode = false;
      this.zoomSelectionActive = false;
      this.zoomSelectionCenter = null;
    }
    this.isDrawMode = false;
    this.isToolbarOpen = false;
    this.isSpeedMenuOpen = false;
    this.cdr.markForCheck();
  }

  selectZoomPreset(zoomScale: number, event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.activeZoomScale = zoomScale;
    this.activeZoomBoxSize = this.getZoomPresetSquareSize(zoomScale);
    this.showZoomPresetMenu = false;
    this.isZoomMode = true;
    this.zoomSelectionActive = true;
    this.zoomSelectionCenter = null;
    this.cdr.markForCheck();
  }

  resetZoom(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.zoomScale = 1;
    this.zoomOffsetX = 0;
    this.zoomOffsetY = 0;
    this.isZoomMode = false;
    this.isZoomed = false;
    this.showZoomPresetMenu = false;
    this.zoomSelectionActive = false;
    this.zoomSelectionCenter = null;
    this.activeZoomScale = null;
    this.activeZoomBoxSize = 0;
    this.broadcastSync({ type: 'zoom_reset' });
    if (this.soloRecording && this.syncSessionId) this.soloReview.noteZoom(this.syncSessionId, null);
    this.cdr.markForCheck();
  }
  onPlay() {
    this.isPlaying = true;
    if (this.liveStreamMode) {
      this.cdr.markForCheck();
      return;
    }
    this.loopLastTime = this.videoSource?.getCurrentTime() ?? this.videoElRef?.nativeElement.currentTime ?? 0;
    this.startLoopMonitor();
    this.broadcastSync({
      type: 'playback',
      playing: true,
      currentTime: this.loopLastTime,
    });
    this.currentTime = this.loopLastTime;
    this.persistSoloTransport({ prompt: true });
    this.playbackStateChange.emit(true);
    this.cdr.markForCheck();
  }
  onPause() {
    if (this.suppressPlaybackEvents > 0) return;
    // Pausing the source to switch onto an inserted clip is not a user pause.
    if (this.mode === 'editor' && this.activeInsertedMedia) return;
    if (this.mode === 'editor' && this.isEditorSourceAtEnd()) return;
    if (this.liveStreamMode) {
      // Keep the live feed playing — pause isn't meaningful for screen share.
      const video = this.videoElRef?.nativeElement;
      if (video?.paused) void video.play().catch(() => undefined);
      this.isPlaying = true;
      this.cdr.markForCheck();
      return;
    }
    this.isPlaying = false;
    this.stopLoopMonitor();
    this.currentTime = this.videoSource?.getCurrentTime() ?? this.videoElRef?.nativeElement.currentTime ?? 0;
    this.broadcastSync({
      type: 'playback',
      playing: false,
      currentTime: this.currentTime,
    });
    this.persistSoloTransport({ prompt: true });
    this.playbackStateChange.emit(false);
    this.cdr.markForCheck();
  }
  onTimeUpdate() {
    if (this.liveStreamMode) return;
    this.currentTime = this.videoSource?.getCurrentTime() ?? this.videoElRef?.nativeElement.currentTime ?? 0;
    this.timeUpdate.emit(this.currentTime);
    this.persistSoloTransport();
    this.redrawStrokes();
    this.cdr.markForCheck();
  }
  onLoadedMetadata() {
    if (this.liveStreamMode) {
      this.startLiveClock();
      this.cdr.markForCheck();
      return;
    }
    const d = this.videoSource?.getDuration() ?? this.videoElRef?.nativeElement.duration ?? 0;
    this.duration = Number.isFinite(d) ? d : 0;
    if (this.syncSessionId && this.mode !== 'editor' && Number.isFinite(d) && d > 0) {
      void this.sessions.saveDurationIfMissing(this.syncSessionId, this.duration);
    }
    this.restoreSoloReviewState();
    this.loadedMetadata.emit(this.duration);
    this.cdr.markForCheck();
  }

  private restoreSoloReviewState(): void {
    if (!this.soloRecording || !this.syncSessionId || this.soloReviewStateRestored) return;
    const state = this.soloReview.snapshot();
    if (!state) return;
    this.soloReviewStateRestored = true;
    this.setPlaybackRate(state.playbackRate);
    this.restoreSavedView({
      zoom: state.zoom,
      loop: state.loop,
      strokes: state.strokes,
    });
    const position = Number.isFinite(state.currentTime)
      ? Math.min(Math.max(0, state.currentTime), this.duration || state.currentTime)
      : 0;
    this.seekTo(position);
    if (state.playing) void Promise.resolve(this.play()).catch((err) => {
      console.warn('[video-review] could not restore Solo Record playback state', err);
    });
  }
  jumpToAnnotation(seconds: number): void {
    if (this.isEditorMode) {
      this.timelineSeek.emit(seconds);
      return;
    }
    this.seekTo(seconds);
  }

  seekTo(seconds: number) {
    if (this.liveStreamMode || this.isSoloScreenActive) return;
    if (this.mode === 'editor' && this.activeInsertedMedia?.type === 'video') {
      const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
      if (insertedVideo) {
        insertedVideo.currentTime = this.activeInsertedMediaTime;
      }
      return;
    }
    if (this.videoSource) this.videoSource.seek(seconds);
    else if (this.videoElRef) this.videoElRef.nativeElement.currentTime = seconds;
    this.currentTime = seconds;
    this.broadcastSync({ type: 'seek', currentTime: seconds });
    this.persistSoloTransport({ seek: true, prompt: true });
    this.redrawStrokes();
    this.cdr.markForCheck();
  }
  onSeekBarInput(event: Event) {
    if (this.liveStreamMode) return;
    const targetSeconds = +(event.target as HTMLInputElement).value;
    if (this.mode === 'editor' && this.timelineDuration != null) {
      this.timelineSeek.emit(targetSeconds);
    } else {
      this.seekTo(targetSeconds);
    }
  }
  setPlaybackRate(rate: number) {
    if (this.isSoloScreenActive) return;
    const next = Number(rate);
    if (!Number.isFinite(next) || next <= 0) return;
    this.playbackRate = next;
    const video = this.videoElRef?.nativeElement;
    this.videoSource?.setPlaybackRate(next);
    if (!this.videoSource && video) video.playbackRate = next;
    const inserted = this.insertedMediaVideoElRef?.nativeElement;
    if (inserted) inserted.playbackRate = next;
    if (!this.liveStreamMode) {
      this.broadcastSync({ type: 'speed', rate: next });
      this.persistSoloTransport({ prompt: true });
    }
    this.cdr.markForCheck();
  }

  toggleSpeedMenu(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.isSpeedMenuOpen = !this.isSpeedMenuOpen;
    if (this.isSpeedMenuOpen) {
      if (event) {
        const btn = event.currentTarget as HTMLElement;
        const rect = btn.getBoundingClientRect();
        const panelWidth = 296;
        this.speedPanelLeft = Math.max(8, Math.min(
          window.innerWidth - panelWidth - 8,
          rect.left + rect.width / 2 - panelWidth / 2
        ));
        this.speedPanelBottom = window.innerHeight - rect.top + 10;
      }
      this.isFlagMenuOpen = false;
      this.isToolbarOpen = false;
      this.isDrawMode = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.isLoopMenuOpen = false;
      this.showVolumeSlider = false;
    }
    this.cdr.markForCheck();
  }

  setSpeedFromSlider(event: Event): void {
    const idx = +(event.target as HTMLInputElement).value;
    const rate = this.speedOptions[idx];
    if (rate != null) this.setPlaybackRate(rate);
    this.cdr.markForCheck();
  }

  selectPlaybackRate(rate: number, event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.setPlaybackRate(rate);
    this.isSpeedMenuOpen = false;
    this.cdr.markForCheck();
  }

  setVolume(value: number) {
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    this.volume = Math.max(0, Math.min(1, value));
    video.volume = this.volume;
    
    // Also update inserted media volume if present
    const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;
    if (insertedVideo) {
      insertedVideo.volume = this.volume;
    }

    this.isMuted = this.volume === 0 || video.muted;
    video.muted = this.volume === 0;
    
    if (insertedVideo) {
      insertedVideo.muted = this.volume === 0;
    }

    this.showVolumeSlider = false;
    this.cdr.markForCheck();
  }

  toggleMute(event?: MouseEvent) {
    if (event) event.stopPropagation();
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    
    const insertedVideo = this.insertedMediaVideoElRef?.nativeElement;

    if (video.muted || this.isMuted || this.volume === 0) {
      this.volume = Math.max(this.volume, 1);
      video.volume = this.volume;
      video.muted = false;
      this.isMuted = false;
      
      if (insertedVideo) {
        insertedVideo.volume = this.volume;
        insertedVideo.muted = false;
      }
    } else {
      video.muted = true;
      this.isMuted = true;
      
      if (insertedVideo) {
        insertedVideo.muted = true;
      }
    }
    this.showVolumeSlider = false;
    this.cdr.markForCheck();
  }

  /** Coach live-session mic — Daily callObject.setLocalAudio(enabled). */
  toggleVoiceMic(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (!this.voice.enabled || !this.showVoiceMic()) return;
    // toggleLocalAudio also retries remote audio .play() under this user gesture.
    this.voice.toggleLocalAudio();
    this.cdr.markForCheck();
  }
  /**
   * Pause the VOD, then share the screen. Pausing goes through the normal
   * video.pause() path, so onPause() broadcasts the stop to the player and both
   * sides freeze together. Stopping the share deliberately leaves the VOD
   * paused — the coach resumes playback themselves.
   */
  toggleScreenShare(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    if (!this.showScreenShare()) return;

    if (this.voice.isScreenSharing()) {
      this.voice.stopScreenShare();
      this.cdr.markForCheck();
      return;
    }

    const source = this.videoSource;
    const video = this.videoElRef?.nativeElement;
    if (source || video) {
      if (this.isPlaying) {
        source?.pause();
        video?.pause();
      } else {
        // Already paused — still push the freeze so a desynced player catches up.
        this.broadcastSync({
          type: 'playback',
          playing: false,
          currentTime: source?.getCurrentTime() ?? video?.currentTime ?? 0,
        });
      }
    }
    this.voice.startScreenShare();
    this.cdr.markForCheck();
  }

  toggleVolumeSlider(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.showVolumeSlider = false;
    this.cdr.markForCheck();
  }
  stepFrame(direction: 1 | -1) {
    if (this.liveStreamMode || this.isSoloScreenActive) return;
    const source = this.videoSource;
    const video = this.videoElRef?.nativeElement;
    if (!source && !video) return;
    source?.pause();
    video?.pause();
    const FRAME_DURATION = 1 / 30;
    const current = source?.getCurrentTime() ?? video?.currentTime ?? 0;
    const next = Math.min(Math.max(current + direction * FRAME_DURATION, 0), this.duration);
    source?.seek(next);
    if (video) video.currentTime = next;
    this.currentTime = next;
    this.broadcastSync({ type: 'seek', currentTime: this.currentTime });
    this.persistSoloTransport({ seek: true, prompt: true });
    this.broadcastSync({
      type: 'playback',
      playing: false,
      currentTime: this.currentTime,
    });
  }

  // ---- A–B loop ----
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

  toggleLoopMenu(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.isLoopMenuOpen = !this.isLoopMenuOpen;
    if (this.isLoopMenuOpen) {
      this.isFlagMenuOpen = false;
      this.isToolbarOpen = false;
      this.isDrawMode = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.isSpeedMenuOpen = false;
    }
    this.cdr.markForCheck();
  }

  setLoopStart(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.loopStart = this.currentTime;
    this.normalizeLoop();
    this.cdr.markForCheck();
  }

  setLoopEnd(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.loopEnd = this.currentTime;
    this.normalizeLoop();
    this.cdr.markForCheck();
  }

  // Keep A as the earlier point: swap if B lands before A.
  private normalizeLoop() {
    if (this.loopStart != null && this.loopEnd != null && this.loopStart > this.loopEnd) {
      const tmp = this.loopStart;
      this.loopStart = this.loopEnd;
      this.loopEnd = tmp;
    }
    if (this.loopStart != null && this.loopEnd != null) {
      this.broadcastSync({ type: 'loop_set', start: this.loopStart, end: this.loopEnd });
      if (this.soloRecording && this.syncSessionId) {
        this.soloReview.noteLoop(this.syncSessionId, { start: this.loopStart, end: this.loopEnd });
      }
    }
  }

  toggleLoop(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    if (!this.hasLoop) return;
    this.isLooping = !this.isLooping;
    if (this.isLooping) {
      this.loopLastTime = this.videoSource?.getCurrentTime() ?? this.videoElRef?.nativeElement.currentTime ?? 0;
      this.startLoopMonitor();
    }
    this.cdr.markForCheck();
  }

  clearLoop(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.isSoloScreenActive) return;
    this.loopStart = null;
    this.loopEnd = null;
    this.isLooping = false;
    this.broadcastSync({ type: 'loop_clear' });
    if (this.soloRecording && this.syncSessionId) this.soloReview.noteLoop(this.syncSessionId, null);
    this.cdr.markForCheck();
  }

  private startLoopMonitor() {
    if (this.loopRafId != null) return;
    const tick = () => {
      const source = this.videoSource;
      const video = this.videoElRef?.nativeElement;
      if (!source && !video) {
        this.loopRafId = null;
        return;
      }
      const t = source?.getCurrentTime() ?? video?.currentTime ?? 0;
      // Only loop when playback *naturally* crosses B (small forward delta).
      // A large jump means the user manually seeked, which we must not fight.
      if (
        this.isLooping &&
        this.loopStart != null &&
        this.loopEnd != null &&
        this.isPlaying &&
        this.loopLastTime < this.loopEnd &&
        t >= this.loopEnd &&
        t - this.loopLastTime < 1
      ) {
        source?.seek(this.loopStart);
        if (video) video.currentTime = this.loopStart;
        this.loopLastTime = this.loopStart;
        this.currentTime = this.loopStart;
        this.broadcastSync({ type: 'seek', currentTime: this.loopStart });
        this.persistSoloTransport({ seek: true, prompt: true });
      } else {
        this.loopLastTime = t;
      }
      this.loopRafId = requestAnimationFrame(tick);
    };
    this.loopRafId = requestAnimationFrame(tick);
  }

  private stopLoopMonitor() {
    if (this.loopRafId != null) {
      cancelAnimationFrame(this.loopRafId);
      this.loopRafId = null;
    }
  }

  // ---- Draw controls (compact overlay above the Draw button) ----
  toggleDrawMenu(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.isToolbarOpen = !this.isToolbarOpen;
    this.onDrawOpenChange(this.isToolbarOpen);
  }

  // ---- Drawing (pen = freehand path, shapes = two-point bounding box) ----
  onPointerDown(event: PointerEvent) {
    if (!this.isDrawMode) return;
    event.preventDefault();
    event.stopPropagation();
    const canvas = this.canvasElRef.nativeElement;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Some browsers may throw if capture isn't available; drawing still works.
    }
    this.isDrawing = true;
    const point = this.toNormalizedPoint(event);
    this.strokeStart = point;
    const explanationId = this.sessionAnnotationsEditable ? this.explanationForNewStroke() : null;
    const marker = explanationId
      ? this.explanationMarkers.find((row) => row.id === explanationId)
      : null;
    this.currentStroke = {
      tool: this.currentTool,
      points: [point],
      color: this.currentColor,
      explanationId: explanationId ?? undefined,
      timestamp: marker ? Number(marker.video_timestamp) || 0 : undefined,
      videoTime: this.currentTime,
    };
  }

  onZoomPointerDown(event: PointerEvent) {
    if (!this.isZoomMode || !this.activeZoomBoxSize) return;
    event.preventDefault();
    event.stopPropagation();
    this.zoomSelectionCenter = this.toVideoPoint(event);
    this.applyZoomSelection(this.zoomSelectionCenter);
    this.zoomSelectionActive = false;
    this.isZoomMode = false;
    this.isZoomed = true;
    this.showZoomPresetMenu = false;
    this.cdr.markForCheck();
  }

  onZoomPointerMove(event: PointerEvent) {
    if (!this.isZoomMode || !this.zoomSelectionActive) return;
    this.zoomSelectionCenter = this.toVideoPoint(event);
    this.cdr.markForCheck();
  }

  onZoomPointerLeave() {
    if (!this.isZoomMode || !this.zoomSelectionActive) return;
    this.zoomSelectionActive = false;
    this.zoomSelectionCenter = null;
    this.cdr.markForCheck();
  }

  private getDisplayedVideoFrame() {
    const video = this.videoElRef.nativeElement;
    const wrapper = this.videoWrapperRef?.nativeElement;
    const rect = wrapper ? wrapper.getBoundingClientRect() : video.getBoundingClientRect();
    const naturalWidth = video.videoWidth || rect.width;
    const naturalHeight = video.videoHeight || rect.height;
    const objectFit = window.getComputedStyle(video).objectFit || 'cover';
    const scale = objectFit === 'contain'
      ? Math.min(rect.width / naturalWidth, rect.height / naturalHeight)
      : Math.max(rect.width / naturalWidth, rect.height / naturalHeight);
    const width = naturalWidth * scale;
    const height = naturalHeight * scale;
    return {
      width,
      height,
      left: rect.left + (rect.width - width) / 2,
      top: rect.top + (rect.height - height) / 2
    };
  }

  private toVideoPoint(event: PointerEvent): DrawPoint {
    const frame = this.getDisplayedVideoFrame();
    return {
      x: Math.min(Math.max(event.clientX - frame.left, 0), frame.width),
      y: Math.min(Math.max(event.clientY - frame.top, 0), frame.height)
    };
  }

  private applyZoomSelection(center: DrawPoint) {
    const video = this.videoElRef.nativeElement;
    const frame = this.getDisplayedVideoFrame();
    const squareSize = Math.max(this.activeZoomBoxSize, 20);
    const scale = Math.min(frame.width / squareSize, frame.height / squareSize);
    const tx = (frame.width / 2 - center.x) * (scale - 1);
    const ty = (frame.height / 2 - center.y) * (scale - 1);
    this.zoomScale = parseFloat(scale.toFixed(4));
    this.zoomOffsetX = parseFloat(tx.toFixed(2));
    this.zoomOffsetY = parseFloat(ty.toFixed(2));
    if (video) {
      video.style.setProperty('transform-origin', 'center center');
    }
    this.broadcastSync({
      type: 'zoom',
      scale: this.zoomScale,
      originX: this.zoomOffsetX,
      originY: this.zoomOffsetY,
    });
    if (this.soloRecording && this.syncSessionId) {
      this.soloReview.noteZoom(this.syncSessionId, {
        scale: this.zoomScale,
        originX: this.zoomOffsetX,
        originY: this.zoomOffsetY,
      });
    }
  }

  onPointerMove(event: PointerEvent) {
    if (!this.isDrawing || !this.currentStroke || !this.strokeStart) return;
    event.preventDefault();
    const point = this.toNormalizedPoint(event);
    if (this.currentTool === 'pen') {
      this.currentStroke.points.push(point);
    } else {
      // Shapes only need start + live end point for a bounding-box preview
      this.currentStroke.points = [this.strokeStart, point];
    }
    this.redrawStrokes();
    this.drawStroke(this.currentStroke);
  }

  onPointerUp(event?: PointerEvent) {
    if (event) {
      try {
        this.canvasElRef.nativeElement.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
    }
    if (this.currentStroke && this.currentStroke.points.length >= 2) {
      if (!(this.sessionAnnotationsEditable && this.currentStroke.explanationId)) {
        this.currentStroke.timestamp = this.effectiveTimestamp;
      }
      this.strokes.push(this.currentStroke);
      this.redoStack = [];
      this.persistSoloStrokes();
      this.scheduleDrawingPersist();
      const drawEvent = {
        type: 'draw' as const,
        tool: this.currentStroke.tool,
        color: this.currentStroke.color,
        points: this.currentStroke.points.map((p) => ({ x: p.x, y: p.y })),
      };
      this.broadcastSync(drawEvent);
      this.drawToolbar?.bufferDraw(drawEvent);
    }
    this.currentStroke = null;
    this.strokeStart = null;
    this.isDrawing = false;
    this.cdr.markForCheck();
  }

  undo(event?: MouseEvent) {
    if (event) event.stopPropagation();
    const last = this.strokes.pop();
    if (last) {
      this.redoStack.push(last);
      this.redrawStrokes();
      this.broadcastSync({ type: 'draw_undo' });
      this.drawToolbar?.bufferDraw({ type: 'draw_undo' });
      this.persistSoloStrokes();
      this.scheduleDrawingPersist();
      this.cdr.markForCheck();
    }
  }
  redo(event?: MouseEvent) {
    if (event) event.stopPropagation();
    const restored = this.redoStack.pop();
    if (restored) {
      this.strokes.push(restored);
      this.redrawStrokes();
      this.broadcastSync({ type: 'draw_redo' });
      this.drawToolbar?.bufferDraw({ type: 'draw_redo' });
      this.persistSoloStrokes();
      this.scheduleDrawingPersist();
      this.cdr.markForCheck();
    }
  }
  clearDrawing(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (this.sessionAnnotationsEditable) {
      const target = this.explanationForNewStroke();
      this.strokes = target
        ? this.strokes.filter((stroke) => stroke.explanationId !== target)
        : this.strokes.filter((stroke) => !!stroke.explanationId);
      this.redoStack = [];
      this.redrawStrokes();
      this.scheduleDrawingPersist();
      this.cdr.markForCheck();
      return;
    }
    this.strokes = [];
    this.redoStack = [];
    this.redrawStrokes();
    this.broadcastSync({ type: 'draw_clear' });
    this.drawToolbar?.bufferDraw({ type: 'draw_clear' });
    this.persistSoloStrokes();
    this.cdr.markForCheck();
  }

  clearDrawings(): void {
    this.clearDrawing();
  }

  setStrokes(strokes: Stroke[]): void {
    this.strokes = strokes.map((stroke) => ({
      ...stroke,
      points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
    }));
    for (const stroke of this.strokes) {
      if (stroke.explanationId) this.boundExplanationIds.add(stroke.explanationId);
    }
    this.redoStack = [];
    this.redrawStrokes();
    this.cdr.markForCheck();
  }

  selectExplanation(id: string | null): void {
    this.editingExplanationId = id;
    if (!id) {
      this.cdr.markForCheck();
      return;
    }
    const marker = this.explanationMarkers.find((row) => row.id === id);
    const timestamp = marker ? Number(marker.video_timestamp) || 0 : 0;
    let adopted = false;
    this.strokes = this.strokes.map((stroke) => {
      if (stroke.explanationId) return stroke;
      adopted = true;
      return { ...stroke, explanationId: id, timestamp };
    });
    if (adopted) this.scheduleDrawingPersist();
    this.cdr.markForCheck();
  }

  /** Drops a note or flag from the player after the editor already deleted the row. */
  dropAnnotation(id: string): void {
    this.notes = this.notes.filter((note) => note.id !== id);
    this.flags = this.flags.filter((flag) => flag.id !== id);
    if (this.editingAnnotationId === id) this.editingAnnotationId = null;
    this.syncAnnotations();
    this.cdr.markForCheck();
  }

  /** Drops one saved drawing from the canvas after its explanation row was deleted. */
  dropExplanation(id: string): void {
    this.strokes = this.strokes.filter((stroke) => stroke.explanationId !== id);
    this.savedPlaybackStrokes = this.savedPlaybackStrokes.filter((stroke) => stroke.explanationId !== id);
    this.redoStack = this.redoStack.filter((stroke) => stroke.explanationId !== id);
    this.boundExplanationIds.delete(id);
    this.explanationMarkers = this.explanationMarkers.filter((row) => row.id !== id);
    if (this.editingExplanationId === id) this.editingExplanationId = null;
    this.redrawStrokes();
    this.cdr.markForCheck();
  }

  setAnnotationTimestamp(id: string, seconds: number): void {
    this.notes = this.notes.map((note) => note.id === id ? { ...note, timestamp: seconds } : note);
    this.flags = this.flags.map((flag) => flag.id === id ? { ...flag, timestamp: seconds } : flag);
    this.syncAnnotations();
    this.cdr.markForCheck();
  }

  setExplanationTimestamp(id: string, seconds: number): void {
    const marker = this.explanationMarkers.find((row) => row.id === id);
    if (marker) marker.video_timestamp = seconds;
    this.strokes = this.strokes.map((stroke) =>
      stroke.explanationId === id ? { ...stroke, timestamp: seconds } : stroke
    );
    this.cdr.markForCheck();
  }

  beginAnnotationEdit(item: AnnotationItem, event?: Event): void {
    event?.stopPropagation();
    if (!this.sessionAnnotationsEditable || item.kind !== 'note') return;
    this.editingAnnotationId = item.id;
    this.cdr.detectChanges();
    queueMicrotask(() => document.querySelector<HTMLInputElement>('.ann-edit-input')?.focus());
  }

  async commitNoteEdit(item: AnnotationItem, event: Event): Promise<void> {
    if (this.noteEditCommit) return;
    const value = ((event.target as HTMLInputElement).value ?? '').trim();
    const note = this.notes.find((row) => row.id === item.id);
    this.editingAnnotationId = null;
    if (!this.syncSessionId || item.kind !== 'note' || !note || !value || value === note.text) {
      this.cdr.markForCheck();
      return;
    }
    this.noteEditCommit = true;
    note.text = value;
    this.syncAnnotations();
    try {
      await this.sessionNotes.updateNote({
        id: note.id,
        sessionId: this.syncSessionId,
        text: value,
      });
      this.emitSessionNotes();
    } catch (err) {
      console.error('[session_notes] update failed', err);
    } finally {
      this.noteEditCommit = false;
      this.cdr.markForCheck();
    }
  }

  async updateAnnotationCategory(item: AnnotationItem, event: Event): Promise<void> {
    if (!this.syncSessionId) return;
    const category = (event.target as HTMLSelectElement).value as FlagCategory;
    if (category !== 'mistake' && category !== 'good_play' && category !== 'question') return;
    if (item.kind === 'note') {
      const note = this.notes.find((row) => row.id === item.id);
      if (!note || note.category === category) return;
      note.category = category;
    } else {
      const flag = this.flags.find((row) => row.id === item.id);
      if (!flag || flag.category === category) return;
      flag.category = category;
    }
    this.syncAnnotations();
    try {
      await this.sessionNotes.updateNote({
        id: item.id,
        sessionId: this.syncSessionId,
        category,
      });
      this.emitSessionNotes();
    } catch (err) {
      console.error('[session_notes] update failed', err);
    }
    this.cdr.markForCheck();
  }

  /** Applies saved solo-review view state without writing it back. */
  restoreSavedView(view: {
    zoom: { scale: number; originX: number; originY: number } | null;
    loop: { start: number; end: number } | null;
    strokes: Stroke[];
  }): void {
    if (view.zoom && Number.isFinite(view.zoom.scale) && view.zoom.scale > 0 && view.zoom.scale !== 1) {
      this.zoomScale = view.zoom.scale;
      this.zoomOffsetX = view.zoom.originX;
      this.zoomOffsetY = view.zoom.originY;
      this.isZoomed = true;
    }
    if (view.loop && Number.isFinite(view.loop.start) && Number.isFinite(view.loop.end)) {
      this.loopStart = view.loop.start;
      this.loopEnd = view.loop.end;
      this.isLooping = true;
    } else {
      this.loopStart = null;
      this.loopEnd = null;
      this.isLooping = false;
    }
    this.setStrokes(view.strokes);
    requestAnimationFrame(() => this.redrawStrokes());
    this.cdr.markForCheck();
  }

  onUndoClick(): void {
    if (this.canUndo) {
      this.undoEdit.emit();
    }
  }


  private toNormalizedPoint(event: PointerEvent): DrawPoint {
    const canvas = this.canvasElRef.nativeElement;
    const rect = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height
    };
  }

  private redrawStrokes() {
    const canvas = this.canvasElRef?.nativeElement;
    if (!canvas || !this.ctx) return;
    this.ctx.clearRect(0, 0, canvas.width, canvas.height);
    const strokes = this.isEditorMode
      ? this.strokes
      : [...this.savedPlaybackStrokes, ...this.strokes];
    for (const stroke of strokes) {
      if (!this.strokeVisibleAtPlayhead(stroke)) continue;
      this.drawStroke(stroke);
    }
  }

  private drawStroke(stroke: Stroke) {
    const canvas = this.canvasElRef.nativeElement;
    const toPx = (p: DrawPoint) => ({ x: p.x * canvas.width, y: p.y * canvas.height });

    this.ctx.strokeStyle = stroke.color ?? '#f5f5f5';
    this.ctx.lineWidth = 3;
    this.ctx.lineJoin = 'round';
    this.ctx.lineCap = 'round';

    if (stroke.tool === 'pen') {
      if (stroke.points.length < 2) return;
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

    if (stroke.points.length < 2) return;
    const a = toPx(stroke.points[0]);
    const b = toPx(stroke.points[1]);

    if (stroke.tool === 'square') {
      this.ctx.strokeRect(
        Math.min(a.x, b.x), Math.min(a.y, b.y),
        Math.abs(b.x - a.x), Math.abs(b.y - a.y)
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

  private genId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  // ---- Notes ----
  addNote(event?: Event) {
    event?.preventDefault();
    const trimmed = this.newNoteText.trim();
    if (!trimmed) {
      console.debug('addNote skipped: empty input');
      return;
    }
    if (!this.ensurePlayerAttribution()) return;
    const attributed = this.currentAttribution();
    const newNote: Note = {
      id: this.genId(),
      timestamp: this.effectiveTimestamp,
      videoTime: this.currentTime,
      text: trimmed,
      category: this.selectedCategory,
      playerId: attributed.playerId,
      playerName: attributed.playerName,
    };
    this.notes = [...this.notes, newNote].sort((a, b) => a.timestamp - b.timestamp);
    this.syncAnnotations();
    this.newNoteText = '';
    this.lastAnnotationMessage = `Added note at ${this.formatTime(newNote.timestamp)}`;
    this.clearPlayerAttribution();
    this.cdr.markForCheck();
    void this.finalizeNoteAdd(newNote);
  }

  dismissRecurringAlert(): void {
    this.recurringAlert = null;
    this.cdr.markForCheck();
  }

  suppressRecurringAlert(): void {
    const alert = this.recurringAlert;
    if (alert) {
      this.suppressedRecurringKeys.add(alert.patternKey);
    }
    this.recurringAlert = null;
    this.cdr.markForCheck();
  }

  historyBadgeLabel(numbers: number[] | undefined): string {
    if (!numbers?.length) return '';
    return numbers.map((n) => `Session ${n}`).join(', ');
  }

  /** Team Review: every note/flag must name a connected player. */
  private ensurePlayerAttribution(): boolean {
    if (!this.teamReview) return true;
    if (this.selectedPlayerId) return true;
    this.lastAnnotationMessage = 'Select a player before saving';
    this.cdr.markForCheck();
    return false;
  }

  private currentAttribution(): { playerId: string | null; playerName: string | null } {
    if (!this.teamReview || !this.selectedPlayerId) {
      return { playerId: null, playerName: null };
    }
    const player = this.attributionPlayers.find((p) => p.userId === this.selectedPlayerId);
    return {
      playerId: this.selectedPlayerId,
      playerName: player?.displayName ?? null,
    };
  }

  private clearPlayerAttribution(): void {
    this.selectedPlayerId = null;
  }

  private async finalizeNoteAdd(note: Note): Promise<void> {
    await this.persistSessionNote({
      id: note.id,
      category: note.category,
      text: note.text,
      videoTimestamp: note.timestamp,
      playerId: note.playerId ?? null,
    });

    let priorSessions: { sessionNumber: number }[] | undefined;
    if (note.category === 'mistake') {
      const match = await this.runRecurringCheck(note.text, note.playerId);
      if (match?.recurring && match.priorSessions.length) {
        const numbers = match.priorSessions
          .map((s) => s.sessionNumber)
          .filter((n): n is number => typeof n === 'number');
        priorSessions = numbers.map((sessionNumber) => ({ sessionNumber }));
        this.patchNotePriorSessions(note.id, numbers);
        this.maybeShowRecurringAlert(match);
      }
    }

    this.broadcastSync({
      type: 'note_added',
      id: note.id,
      timestamp: note.timestamp,
      category: note.category,
      text: note.text,
      kind: 'note',
      playerId: note.playerId ?? null,
      playerName: note.playerName ?? null,
      priorSessions,
    });
    this.emitSessionNotes();
    this.cdr.markForCheck();
  }

  private async resolvePairIds(): Promise<void> {
    if (this.coachId?.trim()) this.resolvedCoachId = this.coachId.trim();
    if (this.playerId?.trim()) this.resolvedPlayerId = this.playerId.trim();
    if (!this.resolvedCoachId) {
      this.resolvedCoachId = this.auth.user()?.id || null;
    }
    if (this.resolvedCoachId && this.resolvedPlayerId) return;
    if (!this.syncSessionId) return;
    try {
      const session = await this.sessions.getSession(this.syncSessionId);
      if (!session) return;
      this.resolvedCoachId = this.resolvedCoachId || session.coach_id || null;
      this.resolvedPlayerId = this.resolvedPlayerId || session.player_id || null;
    } catch (err) {
      console.warn('[recurring] failed to resolve coach/player ids', err);
    }
  }

  private async runRecurringCheck(
    text: string,
    attributedPlayerId?: string | null
  ): Promise<RecurringMistakeMatch | null> {
    await this.resolvePairIds();
    const coachId = this.resolvedCoachId;
    const playerId = attributedPlayerId || this.resolvedPlayerId;
    const sessionId = this.syncSessionId;
    if (!coachId || !playerId || !sessionId || !text.trim()) return null;
    try {
      return await this.recurringMistakes.checkRecurringMistake(text, {
        coachId,
        playerId,
        currentSessionId: sessionId,
      });
    } catch (err) {
      console.warn('[recurring] check failed', err);
      return null;
    }
  }

  private patchNotePriorSessions(noteId: string, numbers: number[]): void {
    this.notes = this.notes.map((n) =>
      n.id === noteId ? { ...n, priorSessionNumbers: numbers } : n
    );
    this.syncAnnotations();
  }

  private maybeShowRecurringAlert(match: RecurringMistakeMatch): void {
    const sessionsLabel = this.recurringMistakes.formatPriorSessionsLabel(
      match.priorSessions
    );
    if (!sessionsLabel) return;
    const patternKey = (match.label || '').trim().toLowerCase();
    if (!patternKey || this.suppressedRecurringKeys.has(patternKey)) return;

    this.pauseForRecurringAlert();
    this.recurringAlert = {
      label: match.label || 'Mistake',
      sessionsLabel,
      patternKey,
    };
  }

  private pauseForRecurringAlert(): void {
    // Live screen-share feed auto-resumes on pause — banner still shows for the coach.
    if (this.liveStreamMode) return;
    const source = this.videoSource;
    const video = this.videoElRef?.nativeElement;
    if (!source && !video) return;
    if (this.isPlaying) {
      source?.pause();
      video?.pause();
    } else {
      this.broadcastSync({
        type: 'playback',
        playing: false,
        currentTime: source?.getCurrentTime() ?? video?.currentTime ?? 0,
      });
    }
    this.isPlaying = false;
  }
  removeNote(id: string) {
    this.notes = this.notes.filter(n => n.id !== id);
    this.syncAnnotations();
    this.broadcastSync({ type: 'note_deleted', id });
    void this.deletePersistedSessionNote(id);
    this.emitSessionNotes();
    this.cdr.markForCheck();
  }

  // ---- Flags ----
  toggleFlagMenu(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.isFlagMenuOpen = !this.isFlagMenuOpen;
    // Close other bottom-bar popovers so only one is open.
    if (this.isFlagMenuOpen) {
      this.isToolbarOpen = false;
      this.isDrawMode = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.zoomSelectionActive = false;
      this.zoomSelectionCenter = null;
      this.isLoopMenuOpen = false;
      this.isSpeedMenuOpen = false;
    }
    this.cdr.markForCheck();
  }

  /** Create a flag from the Flag popover; keep the menu open for more flags. */
  addFlagWithCategory(category: FlagCategory, event?: Event) {
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.ensurePlayerAttribution()) return;
    const attributed = this.currentAttribution();
    const newFlag: Flag = {
      id: this.genId(),
      timestamp: this.effectiveTimestamp,
      videoTime: this.currentTime,
      category,
      playerId: attributed.playerId,
      playerName: attributed.playerName,
    };
    this.flags = [...this.flags, newFlag].sort((a, b) => a.timestamp - b.timestamp);
    this.selectedCategory = category;
    this.syncAnnotations();
    this.lastAnnotationMessage = `Added flag at ${this.formatTime(newFlag.timestamp)}`;
    this.isFullscreenNotesOpen = this.isFullscreen ? true : this.isFullscreenNotesOpen;
    this.clearPlayerAttribution();
    this.broadcastSync({
      type: 'note_added',
      id: newFlag.id,
      timestamp: newFlag.timestamp,
      category: newFlag.category,
      text: null,
      kind: 'flag',
      playerId: newFlag.playerId ?? null,
      playerName: newFlag.playerName ?? null,
    });
    void this.persistSessionNote({
      id: newFlag.id,
      category: newFlag.category,
      text: null,
      videoTimestamp: newFlag.timestamp,
      playerId: newFlag.playerId ?? null,
    });
    this.emitSessionNotes();
    this.cdr.markForCheck();
  }

  removeFlag(id: string) {
    this.flags = this.flags.filter(f => f.id !== id);
    this.syncAnnotations();
    this.broadcastSync({ type: 'note_deleted', id });
    void this.deletePersistedSessionNote(id);
    this.emitSessionNotes();
    this.cdr.markForCheck();
  }
  flagPosition(timestamp: number): number {
    return this.duration > 0 ? (timestamp / this.duration) * 100 : 0;
  }

  seekToExplanationMarker(marker: ExplanationRow, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.seekTo(marker.video_timestamp);
  }

  private async loadExplanationMarkers(sessionId: string): Promise<void> {
    try {
      this.explanationMarkers = await this.explanations.listForSession(sessionId);
      for (const row of this.explanationMarkers) this.boundExplanationIds.add(row.id);
      this.explanationsLoaded = true;
      this.cdr.markForCheck();
    } catch (err) {
      console.error('[explanation] failed to load markers', err);
    }
  }

  /** Hydrate Notes & Flags from DB (survives refresh / Review Mode). */
  private async loadSessionNotes(sessionId: string): Promise<void> {
    try {
      const rows = await this.sessionNotes.listForSession(sessionId);
      const notes: Note[] = [];
      const flags: Flag[] = [];
      for (const row of rows) {
        const text = row.text?.trim() || null;
        if (text) {
          notes.push({
            id: row.id,
            timestamp: Number(row.video_timestamp) || 0,
            videoTime: Number(row.video_timestamp) || 0,
            text,
            category: row.category,
            playerId: row.player_id,
            playerName: row.player_display_name,
          });
        } else {
          flags.push({
            id: row.id,
            timestamp: Number(row.video_timestamp) || 0,
            videoTime: Number(row.video_timestamp) || 0,
            category: row.category,
            playerId: row.player_id,
            playerName: row.player_display_name,
          });
        }
      }
      this.notes = notes.sort((a, b) => a.timestamp - b.timestamp);
      this.flags = flags.sort((a, b) => a.timestamp - b.timestamp);
      this.syncAnnotations();
      this.emitSessionNotes();
      this.cdr.markForCheck();
      await this.enrichNotesWithRecurringHistory();
    } catch (err) {
      console.error('[session_notes] failed to load', err);
    }
  }

  /** Attach historical session badges without triggering the coach banner. */
  private async enrichNotesWithRecurringHistory(): Promise<void> {
    await this.resolvePairIds();
    const coachId = this.resolvedCoachId;
    const playerId = this.resolvedPlayerId;
    const sessionId = this.syncSessionId;
    if (!coachId || !playerId || !sessionId) return;

    const mistakeTexts = this.notes
      .filter((n) => n.category === 'mistake' && n.text.trim())
      .map((n) => n.text);
    if (mistakeTexts.length === 0) return;

    try {
      const matches = await this.recurringMistakes.checkRecurringMistakesBatch(
        mistakeTexts,
        { coachId, playerId, currentSessionId: sessionId }
      );
      let changed = false;
      this.notes = this.notes.map((n) => {
        if (n.category !== 'mistake') return n;
        const match = matches.get(n.text);
        if (!match?.recurring) return n;
        const numbers = match.priorSessions
          .map((s) => s.sessionNumber)
          .filter((num): num is number => typeof num === 'number');
        if (!numbers.length) return n;
        changed = true;
        return { ...n, priorSessionNumbers: numbers };
      });
      if (changed) {
        this.syncAnnotations();
        this.cdr.markForCheck();
      }
    } catch (err) {
      console.warn('[recurring] hydrate enrich failed', err);
    }
  }

  private upsertExplanationMarker(row: ExplanationRow): void {
    const without = this.explanationMarkers.filter((m) => m.id !== row.id);
    this.explanationMarkers = [...without, row].sort(
      (a, b) => a.video_timestamp - b.video_timestamp
    );
    this.cdr.markForCheck();
  }

  selectCategory(category: FlagCategory, event?: Event) {
    event?.preventDefault();
    event?.stopPropagation();
    this.selectedCategory = category;
    this.cdr.markForCheck();
  }

  setAnnotationFilter(filter: AnnotationFilter, event?: Event) {
    event?.preventDefault();
    event?.stopPropagation();
    this.annotationFilter = this.annotationFilter === filter && filter !== 'all' ? 'all' : filter;
    this.cdr.markForCheck();
  }

  /** Filtered list for Notes & Flags panels — includes both notes and flags. */
  get filteredAnnotationItems(): AnnotationItem[] {
    if (this.annotationFilter === 'all') return this.annotationItems;
    return this.annotationItems.filter((item) => item.category === this.annotationFilter);
  }

  /** Progress-bar markers (notes + flags). */
  get progressMarkers(): AnnotationItem[] {
    return this.annotationItems;
  }

  /** How long a flag, note, or drawing stays on screen after its video timestamp. */
  private readonly annotationHoldSec = 3;

  /** One progress-bar marker per moment a stroke was drawn. */
  get drawingMarkers(): { id: string; time: number }[] {
    const buckets = new Map<number, { id: string; time: number }>();
    for (const stroke of [...this.savedPlaybackStrokes, ...this.strokes]) {
      const time = this.strokePlaybackTime(stroke);
      if (time == null) continue;
      const key = Math.round(time * 4) / 4;
      if (!buckets.has(key)) buckets.set(key, { id: `draw-${key}`, time });
    }
    return [...buckets.values()];
  }

  /** Notes and flags whose video moment is under the playhead. */
  get activePlaybackAnnotations(): AnnotationItem[] {
    if (this.isEditorMode) return [];
    return this.annotationItems.filter((item) => this.isPlaybackMoment(item.videoTime));
  }

  markerPlaybackTime(marker: AnnotationItem): number {
    return marker.videoTime;
  }

  categoryLabel(category: FlagCategory): string {
    return this.categoryOptions.find((option) => option.id === category)?.label ?? category;
  }

  annotationMarkerLabel(marker: AnnotationItem): string {
    const when = this.formatTime(marker.videoTime);
    if (marker.kind === 'note') return `Note · ${marker.text} · ${when}`;
    return `Flag · ${this.categoryLabel(marker.category)} · ${when}`;
  }

  seekToMarkerTime(seconds: number, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.seekTo(seconds);
    this.redrawStrokes();
    this.cdr.markForCheck();
  }

  showAnnotationMarkerTooltip(event: Event, text: string): void {
    const marker = event.currentTarget as HTMLElement | null;
    if (!marker) return;
    const rect = marker.getBoundingClientRect();
    this.annotationMarkerTooltip = {
      text,
      left: rect.left + rect.width / 2,
      top: rect.top - 8,
    };
    this.cdr.markForCheck();
  }

  hideAnnotationMarkerTooltip(): void {
    if (!this.annotationMarkerTooltip) return;
    this.annotationMarkerTooltip = null;
    this.cdr.markForCheck();
  }

  private isPlaybackMoment(time: number): boolean {
    if (!Number.isFinite(time)) return false;
    const playhead = this.currentTime;
    return playhead + 0.08 >= time && playhead < time + this.annotationHoldSec;
  }

  private strokePlaybackTime(stroke: Stroke): number | null {
    const time = stroke.videoTime ?? stroke.timestamp;
    return time != null && Number.isFinite(time) ? time : null;
  }

  private strokeVisibleAtPlayhead(stroke: Stroke): boolean {
    if (this.isEditorMode) return true;
    const time = this.strokePlaybackTime(stroke);
    if (time == null) return true;
    return this.isPlaybackMoment(time);
  }

  categoryColor(category: FlagCategory): string {
    return this.categoryColors[category] ?? this.categoryColors.mistake;
  }

  formatTime(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  toggleSoloNarrationMute(event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    this.soloNarration.toggleMute();
  }

  async toggleSoloScreenSharing(event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.soloRecording || this.soloScreenShareStarting()) return;

    if (this.soloScreenStream()) {
      this.stopSoloScreenSharing();
      return;
    }

    this.soloScreenShareError.set(null);
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.getDisplayMedia || window.isSecureContext === false) {
      this.soloScreenShareError.set(
        'Screen sharing requires HTTPS. Open this review through the Pages URL (or localhost during development), not the LAN IP.'
      );
      return;
    }

    this.soloScreenShareStarting.set(true);
    try {
      const stream = await mediaDevices.getDisplayMedia({
        video: { frameRate: 15 },
        audio: true,
      });
      if (this.destroyed) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      for (const track of stream.getVideoTracks()) {
        track.addEventListener('ended', () => this.stopSoloScreenSharing(stream), {
          once: true,
        });
      }
      this.soloScreenStream.set(stream);
      this.setSoloActiveSource('screen');
      const hasAudio = this.soloNarration.setScreenShareAudio(
        stream,
        this.activeSource() === 'screen'
      );
      this.soloScreenShareAudioNotice.set(
        hasAudio
          ? null
          : "No audio was shared. In the browser's share picker, choose a tab or the entire screen and tick 'Share audio'."
      );
    } catch (error) {
      const name =
        typeof error === 'object' && error !== null && 'name' in error
          ? error.name
          : null;
      if (name !== 'NotAllowedError' && !this.destroyed) {
        const message =
          typeof error === 'object' &&
          error !== null &&
          'message' in error &&
          typeof error.message === 'string'
            ? error.message
            : String(error);
        this.soloScreenShareError.set(message);
      }
    } finally {
      this.soloScreenShareStarting.set(false);
      if (!this.destroyed) this.cdr.markForCheck();
    }
  }

  stopSoloScreenSharing(stream: MediaStream | null = this.soloScreenStream()): void {
    if (stream && this.soloScreenStream() !== stream) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (stream) {
      this.soloScreenStream.set(null);
      this.soloNarration.setScreenShareAudio(null);
      stream.getTracks().forEach((track) => track.stop());
    }
    this.activeSource.set('video');
    this.soloScreenShareError.set(null);
    this.soloScreenShareAudioNotice.set(null);
    if (!this.destroyed) this.cdr.markForCheck();
  }

  setSoloActiveSource(source: 'video' | 'screen'): void {
    if (!this.soloRecording || (source === 'screen' && !this.soloScreenStream())) return;
    this.activeSource.set(source);
    this.soloNarration.setScreenAudioEnabled(source === 'screen');
    if (source === 'screen') {
      this.videoElRef?.nativeElement.pause();
      this.isSpeedMenuOpen = false;
      this.isLoopMenuOpen = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.zoomSelectionActive = false;
      this.zoomSelectionCenter = null;
    }
    this.cdr.markForCheck();
  }

  async finalizeSoloNarration(sessionId: string): Promise<void> {
    this.stopSoloScreenSharing();
    await this.soloNarration.stopAndFinalize(sessionId);
  }

  formatNarrationRecordingTime(milliseconds: number): string {
    const totalSeconds = Math.floor(Math.max(0, milliseconds) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }

  // ---- Fullscreen ----
  toggleFullscreen() {
    if (!document.fullscreenElement) {
      this.videoStageRef.nativeElement.requestFullscreen().catch((err) => console.error('Fullscreen request failed:', err));
    } else {
      document.exitFullscreen();
    }
  }
  private onFullscreenChange = () => {
    this.isFullscreen = !!document.fullscreenElement;
    // Auto-open the notes panel whenever entering fullscreen; close on exit
    this.isFullscreenNotesOpen = this.isFullscreen ? true : false;
    this.syncCanvasSize();
    this.updateControlsHeight();
    this.cdr.markForCheck();
  };

  private onWindowResize = () => {
    this.syncCanvasSize();
    this.updateControlsHeight();
    if (this.isTextModalOpen) {
      this.updateTextModalPosition();
      this.cdr.markForCheck();
    }
  };

  toggleFullscreenNotes(event?: MouseEvent) {
    if (event) event.stopPropagation();
    // If not in fullscreen, ignore
    if (!this.isFullscreen) return;
    this.isFullscreenNotesOpen = !this.isFullscreenNotesOpen;
    this.cdr.markForCheck();
  }

  /** N shortcut: toggle fullscreen notes panel, or focus the side notes input. */
  toggleNotesShortcut() {
    if (this.isFullscreen) {
      const opening = !this.isFullscreenNotesOpen;
      this.isFullscreenNotesOpen = opening;
      this.cdr.markForCheck();
      if (opening) {
        setTimeout(() => this.focusNoteInput(), 0);
      }
      return;
    }
    this.focusNoteInput();
  }

  private focusNoteInput() {
    const el = this.isFullscreen
      ? this.panelNoteInputRef?.nativeElement
      : this.sideNoteInputRef?.nativeElement;
    el?.focus();
    el?.select?.();
  }

  toggleShortcutsHelp(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.isShortcutsHelpOpen = !this.isShortcutsHelpOpen;
    this.cdr.markForCheck();
  }

  closeShortcutsHelp(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (!this.isShortcutsHelpOpen) return;
    this.isShortcutsHelpOpen = false;
    this.cdr.markForCheck();
  }

  private syncAnnotations() {
    const noteItems: AnnotationItem[] = this.notes.map((n) => ({
      id: n.id,
      timestamp: n.timestamp,
      videoTime: n.videoTime,
      text: n.text || '',
      category: n.category,
      kind: 'note' as const,
      playerId: n.playerId,
      playerName: n.playerName,
      priorSessionNumbers: n.priorSessionNumbers,
    }));
    const flagItems: AnnotationItem[] = this.flags.map((f) => ({
      id: f.id,
      timestamp: f.timestamp,
      videoTime: f.videoTime,
      text: '',
      category: f.category,
      kind: 'flag' as const,
      playerId: f.playerId,
      playerName: f.playerName,
    }));
    this.annotationItems = [...noteItems, ...flagItems].sort((a, b) => a.timestamp - b.timestamp);
  }

  private persistSoloTransport(options: { seek?: boolean; prompt?: boolean } = {}): void {
    if (!this.soloRecording || !this.syncSessionId) return;
    this.soloReview.noteTransport(
      this.syncSessionId,
      {
        currentTime: this.currentTime,
        playing: this.isPlaying,
        playbackRate: this.playbackRate,
      },
      options
    );
  }

  private explanationForNewStroke(): string | null {
    if (this.editingExplanationId && this.boundExplanationIds.has(this.editingExplanationId)) {
      return this.editingExplanationId;
    }
    if (this.boundExplanationIds.size === 1) return [...this.boundExplanationIds][0];
    return null;
  }

  private scheduleDrawingPersist(): void {
    if (!this.sessionAnnotationsEditable || !this.syncSessionId) return;
    const sessionId = this.syncSessionId;
    const strokes = this.strokes.map((stroke) => ({
      ...stroke,
      points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
    }));
    const ids = new Set(this.boundExplanationIds);
    this.drawingPersistChain = this.drawingPersistChain
      .then(() => this.writeSessionDrawings(sessionId, strokes, ids))
      .catch((err) => console.error('[session-editor] drawing save failed', err));
  }

  private async writeSessionDrawings(
    sessionId: string,
    strokes: Stroke[],
    ids: Set<string>
  ): Promise<void> {
    let next = strokes;
    let bound = new Set(ids);
    const orphans = next.filter((stroke) => !stroke.explanationId);
    if (orphans.length > 0 && bound.size === 0 && this.explanationsLoaded) {
      const timestamp = this.timelineCurrentTime ?? this.currentTime ?? 0;
      const row = await this.explanations.createExplanation({
        sessionId,
        videoTimestamp: timestamp,
        durationSeconds: 0,
        audioUrl: null,
        drawEvents: [],
        title: null,
      });
      next = next.map((stroke) =>
        stroke.explanationId
          ? stroke
          : { ...stroke, explanationId: row.id, timestamp: row.video_timestamp }
      );
      this.strokes = this.strokes.map((stroke) =>
        stroke.explanationId
          ? stroke
          : { ...stroke, explanationId: row.id, timestamp: row.video_timestamp }
      );
      bound.add(row.id);
      this.boundExplanationIds.add(row.id);
      this.editingExplanationId = row.id;
      this.explanationMarkers = [...this.explanationMarkers, row];
    }

    const groups = new Map<string, Stroke[]>();
    for (const id of bound) groups.set(id, []);
    for (const stroke of next) {
      if (!stroke.explanationId || !groups.has(stroke.explanationId)) continue;
      groups.get(stroke.explanationId)!.push(stroke);
    }
    for (const [id, group] of groups) {
      if (!this.boundExplanationIds.has(id)) continue;
      const drawEvents = this.strokesToDrawEvents(group);
      await this.explanations.updateExplanation({ id, sessionId, drawEvents });
      const marker = this.explanationMarkers.find((row) => row.id === id);
      if (marker) marker.draw_events = drawEvents;
    }
    this.explanationsChange.emit(
      this.explanationMarkers.filter((row) => this.boundExplanationIds.has(row.id))
    );
    this.cdr.markForCheck();
  }

  private strokesToDrawEvents(strokes: Stroke[]): ExplanationDrawEventPayload[] {
    return strokes.map((stroke) => ({
      type: 'draw' as const,
      tool: stroke.tool,
      color: stroke.color,
      points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
      relativeTimeMs: 0,
    }));
  }

  private emitSessionNotes(): void {
    if (!this.syncSessionId) return;
    const sessionId = this.syncSessionId;
    const rows: SessionNoteRow[] = [
      ...this.notes.map((note) => this.asSessionNoteRow(
        sessionId, note.id, note.timestamp, note.category, note.text, note.playerId, note.playerName
      )),
      ...this.flags.map((flag) => this.asSessionNoteRow(
        sessionId, flag.id, flag.timestamp, flag.category, null, flag.playerId, flag.playerName
      )),
    ];
    this.sessionNotesChange.emit(rows);
  }

  private asSessionNoteRow(
    sessionId: string,
    id: string,
    timestamp: number,
    category: FlagCategory,
    text: string | null,
    playerId?: string | null,
    playerName?: string | null
  ): SessionNoteRow {
    return {
      id,
      session_id: sessionId,
      video_timestamp: timestamp,
      category,
      text,
      player_id: playerId ?? null,
      team_wide: false,
      player_display_name: playerName ?? null,
      created_at: '',
    };
  }

  private persistSoloStrokes(): void {
    if (!this.soloRecording || !this.syncSessionId) return;
    this.soloReview.noteStrokes(
      this.syncSessionId,
      this.strokes.map((stroke) => ({
        tool: stroke.tool,
        color: stroke.color,
        points: stroke.points.map((point) => ({ x: point.x, y: point.y })),
        timestamp: stroke.timestamp ?? this.effectiveTimestamp,
      }))
    );
  }

  private broadcastSync(event: SessionSyncEvent): void {
    if (!this.syncSessionId || this.isEditorMode) return;
    this.sessionSync.broadcast(event);
  }

  /** Durable write — live sync remains Realtime broadcast. */
  private async persistSessionNote(args: {
    id: string;
    category: FlagCategory;
    text: string | null;
    videoTimestamp: number;
    playerId?: string | null;
  }): Promise<void> {
    if (!this.syncSessionId) return;
    try {
      await this.sessionNotes.insertNote({
        id: args.id,
        sessionId: this.syncSessionId,
        videoTimestamp: args.videoTimestamp,
        category: args.category,
        text: args.text,
        playerId: args.playerId ?? null,
      });
    } catch (err) {
      console.error('[session_notes] persist failed', err);
    }
  }

  private async deletePersistedSessionNote(id: string): Promise<void> {
    if (!this.syncSessionId) return;
    try {
      await this.sessionNotes.deleteNote(id, this.syncSessionId ?? undefined);
    } catch (err) {
      console.error('[session_notes] delete failed', err);
    }
  }

  // ---- Keyboard shortcuts ----
  @HostListener('document:click', ['$event'])
  closePopoversOnOutsideClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    // Flag menu stays open until the Flag button is toggled again (not outside click).
    if (this.isSpeedMenuOpen && !target?.closest('.speed-control-wrapper')) {
      this.isSpeedMenuOpen = false;
      this.cdr.markForCheck();
    }
    if (this.isShortcutsHelpOpen && !target?.closest('.shortcuts-help')) {
      this.isShortcutsHelpOpen = false;
      this.cdr.markForCheck();
    }
    if (
      this.isTextModalOpen &&
      !target?.closest('.text-annotation-popover') &&
      !target?.closest('.text-tool-btn') &&
      !target?.closest('.text-overlay-edit-btn')
    ) {
      this.cancelTextModal();
    }
  }

  private isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
      return !['button', 'checkbox', 'radio', 'range', 'file', 'reset', 'submit', 'color', 'hidden'].includes(type);
    }
    return target.isContentEditable;
  }

  private isPlayerShortcutContext(target: EventTarget | null): boolean {
    if (this.isTextModalOpen) return false;
    if (this.isEditableTarget(target) || this.isEditableTarget(document.activeElement)) return false;
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body || active === document.documentElement) return true;
    const stage = this.videoStageRef?.nativeElement;
    if (stage && (stage.contains(active) || stage.contains(target as Node))) return true;
    return !!(active.closest?.('app-video-review') || (target instanceof Node && (target as HTMLElement).closest?.('app-video-review')));
  }

  private clearZoomChord() {
    this.zoomChordArmed = false;
    if (this.zoomChordTimer != null) {
      clearTimeout(this.zoomChordTimer);
      this.zoomChordTimer = null;
    }
  }

  private armZoomChord() {
    this.clearZoomChord();
    this.zoomChordArmed = true;
    this.zoomChordTimer = setTimeout(() => this.clearZoomChord(), this.zoomChordMs);
  }

  private clearSpaceHold(restoreRate: boolean) {
    if (this.spaceHoldTimer != null) {
      clearTimeout(this.spaceHoldTimer);
      this.spaceHoldTimer = null;
    }
    if (restoreRate && this.spaceHoldActive) {
      this.setPlaybackRate(this.rateBeforeSpaceHold);
    }
    this.spaceHoldActive = false;
    this.spaceKeyDown = false;
  }

  @HostListener('window:keydown', ['$event'])
  handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      if (this.isTextModalOpen) {
        event.preventDefault();
        this.cancelTextModal();
        return;
      }
      if (this.isShortcutsHelpOpen) {
        event.preventDefault();
        this.closeShortcutsHelp();
        return;
      }
      return;
    }

    if (!this.isPlayerShortcutContext(event.target)) return;

    const key = event.key;
    const ctrl = event.ctrlKey || event.metaKey;

    if (key === ' ' || key === 'Spacebar') {
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      event.preventDefault();
      if (this.spaceKeyDown) return;
      this.spaceKeyDown = true;
      this.spaceHoldActive = false;
      this.spaceHoldTimer = setTimeout(() => {
        this.spaceHoldActive = true;
        this.rateBeforeSpaceHold = this.playbackRate;
        this.setPlaybackRate(2);
        this.cdr.markForCheck();
      }, this.spaceHoldMs);
      return;
    }

    if (ctrl && (key === 'z' || key === 'Z')) {
      event.preventDefault();
      this.clearZoomChord();
      event.shiftKey ? this.redo() : this.undo();
      return;
    }
    if (ctrl && (key === 'y' || key === 'Y')) {
      event.preventDefault();
      this.redo();
      return;
    }

    if (this.zoomChordArmed && (key === '1' || key === '2' || key === '3')) {
      event.preventDefault();
      const scale = key === '1' ? 3.5 : key === '2' ? 3 : 2;
      this.clearZoomChord();
      this.selectZoomPreset(scale);
      return;
    }

    switch (key) {
      case 'ArrowLeft':
        event.preventDefault();
        this.stepFrame(-1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        this.stepFrame(1);
        break;
      case 'd':
      case 'D':
        event.preventDefault();
        this.toggleDrawMenu();
        break;
      case 'm':
      case 'M':
        event.preventDefault();
        this.toggleMute();
        break;
      case 'f':
      case 'F':
        event.preventDefault();
        this.addFlagWithCategory(this.selectedCategory);
        break;
      case 'n':
      case 'N':
        event.preventDefault();
        this.toggleNotesShortcut();
        break;
      case 'z':
      case 'Z':
        event.preventDefault();
        this.armZoomChord();
        break;
    }
  }

  @HostListener('window:keyup', ['$event'])
  handleKeyup(event: KeyboardEvent) {
    if (event.key !== ' ' && event.key !== 'Spacebar') return;
    if (!this.spaceKeyDown) return;
    event.preventDefault();

    const wasHold = this.spaceHoldActive;
    if (this.spaceHoldTimer != null) {
      clearTimeout(this.spaceHoldTimer);
      this.spaceHoldTimer = null;
    }
    this.spaceKeyDown = false;

    if (wasHold) {
      this.spaceHoldActive = false;
      this.setPlaybackRate(this.rateBeforeSpaceHold);
      this.cdr.markForCheck();
      return;
    }

    // Quick tap — only toggle play/pause when still in a safe player context.
    if (!this.isEditableTarget(event.target) && !this.isEditableTarget(document.activeElement)) {
      this.togglePlay();
    }
  }

  // ==========================================
  // Text Annotations Management
  // ==========================================

  openCreateTextOverlayModal(event?: Event): void {
    event?.stopPropagation();
    this.wasPlayingBeforeModal = this.isPlaying;
    if (this.isPlaying) {
      this.pause();
    }
    this.editingTextOverlayId = null;
    const startSec = this.currentTime;
    const defaultDuration = 5;
    const endSec = this.duration > 0 ? Math.min(this.duration, startSec + defaultDuration) : startSec + defaultDuration;
    this.textModalStartTimeStr = this.formatTimeInput(startSec);
    this.textModalEndTimeStr = this.formatTimeInput(endSec > startSec ? endSec : startSec + defaultDuration);
    this.textModalContent = '';
    this.textModalColor = '#ffffff';

    const btn = (event?.currentTarget as HTMLElement) || this.textToolBtnRef?.nativeElement;
    this.updateTextModalPosition(btn);
    this.isTextModalOpen = true;
    this.cdr.markForCheck();
  }

  openEditTextOverlayModal(overlay: SessionTextOverlay, event?: Event): void {
    event?.stopPropagation();
    this.wasPlayingBeforeModal = this.isPlaying;
    if (this.isPlaying) {
      this.pause();
    }
    this.selectedTextOverlayId = overlay.id;
    this.editingTextOverlayId = overlay.id;
    const startSec = overlay.start_ms / 1000;
    const endSec = overlay.end_ms / 1000;
    this.textModalStartTimeStr = this.formatTimeInput(startSec);
    this.textModalEndTimeStr = this.formatTimeInput(endSec);
    this.textModalContent = overlay.text;
    this.textModalColor = overlay.color || '#ffffff';

    this.updateTextModalPosition();
    this.isTextModalOpen = true;
    this.cdr.markForCheck();
  }

  cancelTextModal(): void {
    this.isTextModalOpen = false;
    this.editingTextOverlayId = null;
    if (this.wasPlayingBeforeModal) {
      void this.play();
    }
    this.cdr.markForCheck();
  }

  saveTextModal(): void {
    const content = this.textModalContent.trim();
    if (!content || !this.isTimeRangeValid) {
      return;
    }
    const startSec = this.parsedStartTime!;
    const endSec = this.parsedEndTime!;
    const startMs = Math.round(startSec * 1000);
    const endMs = Math.round(endSec * 1000);

    if (this.editingTextOverlayId) {
      const idx = this.textOverlays.findIndex((o) => o.id === this.editingTextOverlayId);
      if (idx !== -1) {
        const updated: SessionTextOverlay = {
          ...this.textOverlays[idx],
          text: content,
          color: this.textModalColor,
          start_ms: startMs,
          end_ms: endMs,
        };
        const nextList = [...this.textOverlays];
        nextList[idx] = updated;
        this.textOverlays = nextList;
      }
    } else {
      const newOverlay: SessionTextOverlay = {
        id: `text-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        text: content,
        color: this.textModalColor,
        start_ms: startMs,
        end_ms: endMs,
        x_pct: 50,
        y_pct: 50,
      };
      this.textOverlays = [...this.textOverlays, newOverlay];
      this.selectedTextOverlayId = newOverlay.id;
    }

    this.isTextModalOpen = false;
    this.editingTextOverlayId = null;
    this.textOverlaysChange.emit(this.textOverlays);
    this.cdr.markForCheck();
  }

  parseTimeToSeconds(val: string): number | null {
    if (!val || typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return parseFloat(trimmed);
    }
    const parts = trimmed.split(':');
    if (parts.length === 2) {
      const m = parseFloat(parts[0]);
      const s = parseFloat(parts[1]);
      if (isNaN(m) || isNaN(s) || m < 0 || s < 0) return null;
      return m * 60 + s;
    }
    if (parts.length === 3) {
      const h = parseFloat(parts[0]);
      const m = parseFloat(parts[1]);
      const s = parseFloat(parts[2]);
      if (isNaN(h) || isNaN(m) || isNaN(s) || h < 0 || m < 0 || s < 0) return null;
      return h * 3600 + m * 60 + s;
    }
    return null;
  }

  formatTimeInput(seconds: number): string {
    if (isNaN(seconds) || seconds < 0) return '00:00';
    const totalSec = Math.floor(seconds);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }

  updateTextModalPosition(target?: HTMLElement | null): void {
    const btn =
      target ||
      this.textToolBtnRef?.nativeElement ||
      (document.querySelector('.text-tool-btn') as HTMLElement | null);
    const panelWidth = 300;
    const panelEstimatedHeight = 310;
    const padding = 12;

    if (btn) {
      const rect = btn.getBoundingClientRect();
      const idealLeft = rect.left + rect.width / 2 - panelWidth / 2;
      this.textModalLeft = Math.max(
        padding,
        Math.min(window.innerWidth - panelWidth - padding, idealLeft)
      );

      let bottom = window.innerHeight - rect.top + 8;
      if (window.innerHeight - bottom - panelEstimatedHeight < padding) {
        bottom = Math.max(padding, window.innerHeight - panelEstimatedHeight - padding);
      }
      this.textModalBottom = Math.max(padding, bottom);
    } else {
      this.textModalLeft = Math.max(padding, window.innerWidth - panelWidth - 24);
      this.textModalBottom = 70;
    }
  }

  deleteTextOverlay(id: string, event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();
    this.textOverlays = this.textOverlays.filter((o) => o.id !== id);
    if (this.selectedTextOverlayId === id) {
      this.selectedTextOverlayId = null;
    }
    if (this.editingTextOverlayId === id) {
      this.editingTextOverlayId = null;
      this.isTextModalOpen = false;
    }
    this.textOverlaysChange.emit(this.textOverlays);
    this.cdr.markForCheck();
  }

  isTextOverlayVisible(overlay: SessionTextOverlay): boolean {
    const currentSec = this.currentTime;
    const startSec = overlay.start_ms / 1000;
    const endSec = overlay.end_ms / 1000;
    if (this.isTextModalOpen && this.editingTextOverlayId === overlay.id) {
      return true;
    }
    return currentSec >= startSec && currentSec <= endSec;
  }

  getVideoVisibleRect(): { left: number; top: number; width: number; height: number } {
    const wrapper = this.videoWrapperRef?.nativeElement;
    if (!wrapper) {
      return { left: 0, top: 0, width: 0, height: 0 };
    }
    const wrapperWidth = wrapper.clientWidth;
    const wrapperHeight = wrapper.clientHeight;

    const video = this.videoElRef?.nativeElement;
    const videoWidth = video?.videoWidth;
    const videoHeight = video?.videoHeight;

    if (!videoWidth || !videoHeight || wrapperWidth === 0 || wrapperHeight === 0) {
      return { left: 0, top: 0, width: wrapperWidth, height: wrapperHeight };
    }

    const videoAspect = videoWidth / videoHeight;
    const wrapperAspect = wrapperWidth / wrapperHeight;

    if (wrapperAspect > videoAspect) {
      // Pillarbox (black bars on left/right)
      const renderHeight = wrapperHeight;
      const renderWidth = renderHeight * videoAspect;
      const left = (wrapperWidth - renderWidth) / 2;
      return { left, top: 0, width: renderWidth, height: renderHeight };
    } else {
      // Letterbox (black bars on top/bottom)
      const renderWidth = wrapperWidth;
      const renderHeight = renderWidth / videoAspect;
      const top = (wrapperHeight - renderHeight) / 2;
      return { left: 0, top, width: renderWidth, height: renderHeight };
    }
  }

  getTextOverlayLeftPx(overlay: SessionTextOverlay): number {
    const r = this.getVideoVisibleRect();
    return r.left + ((overlay.x_pct ?? 50) / 100) * r.width;
  }

  getTextOverlayTopPx(overlay: SessionTextOverlay): number {
    const r = this.getVideoVisibleRect();
    return r.top + ((overlay.y_pct ?? 50) / 100) * r.height;
  }

  onTextOverlayPointerDown(event: PointerEvent, overlay: SessionTextOverlay, textEl: HTMLElement): void {
    event.stopPropagation();
    event.preventDefault();

    this.selectedTextOverlayId = overlay.id;
    const startX = event.clientX;
    const startY = event.clientY;
    const videoRect = this.getVideoVisibleRect();

    const currentLeft = videoRect.left + ((overlay.x_pct ?? 50) / 100) * videoRect.width;
    const currentTop = videoRect.top + ((overlay.y_pct ?? 50) / 100) * videoRect.height;

    let hasMoved = false;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!hasMoved && Math.hypot(dx, dy) > 3) {
        hasMoved = true;
      }
      if (hasMoved) {
        const halfW = (textEl.offsetWidth || 80) / 2;
        const halfH = (textEl.offsetHeight || 30) / 2;

        const targetCx = currentLeft + dx - videoRect.left;
        const targetCy = currentTop + dy - videoRect.top;

        const minCx = halfW;
        const maxCx = Math.max(minCx, videoRect.width - halfW);
        const minCy = halfH;
        const maxCy = Math.max(minCy, videoRect.height - halfH);

        const clampedCx = Math.max(minCx, Math.min(maxCx, targetCx));
        const clampedCy = Math.max(minCy, Math.min(maxCy, targetCy));

        overlay.x_pct = (clampedCx / (videoRect.width || 1)) * 100;
        overlay.y_pct = (clampedCy / (videoRect.height || 1)) * 100;

        this.cdr.markForCheck();
      }
    };

    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);

      if (hasMoved) {
        this.textOverlaysChange.emit(this.textOverlays);
      } else {
        this.openEditTextOverlayModal(overlay);
      }
      this.cdr.markForCheck();
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  }

  onVideoWrapperClick(event: MouseEvent): void {
    if (this.selectedTextOverlayId || this.selectedPhotoOverlayId) {
      this.selectedTextOverlayId = null;
      this.selectedPhotoOverlayId = null;
      this.cdr.markForCheck();
    }
  }

  trackByOverlayId(index: number, overlay: SessionTextOverlay): string {
    return overlay.id;
  }

  // ---- Split Points ----

  /** Creates a split point at the current playhead position. */
  addSplitPoint(): void {
    const currentMs = Math.round(this.displayCurrentTime * 1000);
    // Prevent duplicates (within 50ms tolerance)
    const isDuplicate = this.splitPoints.some(
      (sp) => Math.abs(sp - currentMs) < 50
    );
    if (isDuplicate) return;

    const next = [...this.splitPoints, currentMs].sort((a, b) => a - b);
    this.splitPoints = next;
    this.splitPointsChange.emit(next);
    this.cdr.markForCheck();
  }

  /** Triggers deletion of the currently selected section. */
  onDeleteSectionClick(): void {
    if (this.hasSelectedSection) {
      this.deleteSection.emit();
    }
  }

  /** Emits addMediaRequest so the parent editor can open the file picker. */
  onAddMediaClick(): void {
    this.addMediaRequest.emit();
  }

  // ---- Photo Overlays ----

  /** Opens the two-step photo popover (step 1: upload icon). */
  openPhotoModal(event?: Event): void {
    event?.stopPropagation();
    this.wasPlayingBeforeModal = this.isPlaying;
    if (this.isPlaying) {
      this.pause();
    }
    const startSec = this.currentTime;
    const defaultDuration = 5;
    const endSec = this.duration > 0 ? Math.min(this.duration, startSec + defaultDuration) : startSec + defaultDuration;
    this.textModalStartTimeStr = this.formatTimeInput(startSec);
    this.textModalEndTimeStr = this.formatTimeInput(endSec > startSec ? endSec : startSec + defaultDuration);
    this.photoModalDataUrl = null;
    this.photoModalWidthPct = 0;
    this.photoModalHeightPct = 0;
    this.photoModalStep = 'upload';

    const btn = (event?.currentTarget as HTMLElement) || this.photoToolBtnRef?.nativeElement;
    this.updatePhotoModalPosition(btn);
    this.isPhotoModalOpen = true;
    this.cdr.markForCheck();
  }

  /** Positions the photo popover anchored above the Photo button. */
  updatePhotoModalPosition(target?: HTMLElement | null): void {
    const btn =
      target ||
      this.photoToolBtnRef?.nativeElement ||
      (document.querySelector('.photo-tool-btn') as HTMLElement | null);
    const panelWidth = 300;
    const panelEstimatedHeight = 240;
    const padding = 12;

    if (btn) {
      const rect = btn.getBoundingClientRect();
      const idealLeft = rect.left + rect.width / 2 - panelWidth / 2;
      this.photoModalLeft = Math.max(
        padding,
        Math.min(window.innerWidth - panelWidth - padding, idealLeft)
      );
      let bottom = window.innerHeight - rect.top + 8;
      if (window.innerHeight - bottom - panelEstimatedHeight < padding) {
        bottom = Math.max(padding, window.innerHeight - panelEstimatedHeight - padding);
      }
      this.photoModalBottom = Math.max(padding, bottom);
    } else {
      this.photoModalLeft = Math.max(padding, window.innerWidth - panelWidth - 24);
      this.photoModalBottom = 70;
    }
  }

  /** Called by the hidden file input inside the photo modal (step 1). */
  onPhotoFileSelectedForModal(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    input.value = '';

    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      if (!dataUrl) return;

      const img = new Image();
      img.onload = () => {
        const naturalW = img.naturalWidth || 300;
        const naturalH = img.naturalHeight || 300;
        const aspect = naturalW / naturalH;

        const videoRect = this.getVideoVisibleRect();
        const rectW = videoRect.width > 0 ? videoRect.width : 800;
        const rectH = videoRect.height > 0 ? videoRect.height : 450;

        let defaultWidthPx = 300;
        let defaultHeightPx = 300;
        if (aspect >= 1) {
          defaultWidthPx = 300;
          defaultHeightPx = Math.round(300 / aspect);
        } else {
          defaultHeightPx = 300;
          defaultWidthPx = Math.round(300 * aspect);
        }

        this.photoModalDataUrl = dataUrl;
        this.photoModalWidthPct = Math.min(100, Math.max(5, (defaultWidthPx / rectW) * 100));
        this.photoModalHeightPct = Math.min(100, Math.max(5, (defaultHeightPx / rectH) * 100));
        // Advance to the duration step
        this.photoModalStep = 'duration';
        this.cdr.markForCheck();
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  }

  /** Commits the photo overlay and closes the modal. */
  savePhotoModal(): void {
    if (!this.photoModalDataUrl || !this.isTimeRangeValid) return;
    const startMs = Math.round(this.parsedStartTime! * 1000);
    const endMs = Math.round(this.parsedEndTime! * 1000);
    const newOverlay: SessionPhotoOverlay = {
      id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      image_url: this.photoModalDataUrl,
      start_ms: startMs,
      end_ms: endMs,
      x_pct: 50,
      y_pct: 50,
      width_pct: this.photoModalWidthPct,
      height_pct: this.photoModalHeightPct,
    };
    this.photoOverlays = [...this.photoOverlays, newOverlay];
    this.selectedPhotoOverlayId = newOverlay.id;
    this.photoOverlaysChange.emit(this.photoOverlays);
    this.isPhotoModalOpen = false;
    this.photoModalDataUrl = null;
    if (this.wasPlayingBeforeModal) {
      void this.play();
    }
    this.cdr.markForCheck();
  }

  /** Cancels the photo modal at any step. */
  cancelPhotoModal(): void {
    this.isPhotoModalOpen = false;
    this.photoModalDataUrl = null;
    if (this.wasPlayingBeforeModal) {
      void this.play();
    }
    this.cdr.markForCheck();
  }

  isPhotoOverlayVisible(overlay: SessionPhotoOverlay): boolean {
    const currentSec = this.currentTime;
    const startSec = overlay.start_ms / 1000;
    const endSec = overlay.end_ms / 1000;
    if (this.selectedPhotoOverlayId === overlay.id) {
      return true;
    }
    return currentSec >= startSec && currentSec <= endSec;
  }

  getPhotoOverlayLeftPx(overlay: SessionPhotoOverlay): number {
    const r = this.getVideoVisibleRect();
    return r.left + ((overlay.x_pct ?? 50) / 100) * r.width;
  }

  getPhotoOverlayTopPx(overlay: SessionPhotoOverlay): number {
    const r = this.getVideoVisibleRect();
    return r.top + ((overlay.y_pct ?? 50) / 100) * r.height;
  }

  getPhotoOverlayWidthPx(overlay: SessionPhotoOverlay): number {
    const r = this.getVideoVisibleRect();
    return ((overlay.width_pct ?? 25) / 100) * r.width;
  }

  getPhotoOverlayHeightPx(overlay: SessionPhotoOverlay): number {
    const r = this.getVideoVisibleRect();
    return ((overlay.height_pct ?? 25) / 100) * r.height;
  }

  onPhotoOverlayPointerDown(event: PointerEvent, overlay: SessionPhotoOverlay, photoEl: HTMLElement): void {
    event.stopPropagation();
    event.preventDefault();

    this.selectedPhotoOverlayId = overlay.id;
    const startX = event.clientX;
    const startY = event.clientY;
    const videoRect = this.getVideoVisibleRect();

    const currentLeft = videoRect.left + ((overlay.x_pct ?? 50) / 100) * videoRect.width;
    const currentTop = videoRect.top + ((overlay.y_pct ?? 50) / 100) * videoRect.height;

    let hasMoved = false;

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!hasMoved && Math.hypot(dx, dy) > 3) {
        hasMoved = true;
      }
      if (hasMoved) {
        const halfW = (photoEl.offsetWidth || 100) / 2;
        const halfH = (photoEl.offsetHeight || 100) / 2;

        const targetCx = currentLeft + dx - videoRect.left;
        const targetCy = currentTop + dy - videoRect.top;

        const minCx = halfW;
        const maxCx = Math.max(minCx, videoRect.width - halfW);
        const minCy = halfH;
        const maxCy = Math.max(minCy, videoRect.height - halfH);

        const clampedCx = Math.max(minCx, Math.min(maxCx, targetCx));
        const clampedCy = Math.max(minCy, Math.min(maxCy, targetCy));

        overlay.x_pct = (clampedCx / (videoRect.width || 1)) * 100;
        overlay.y_pct = (clampedCy / (videoRect.height || 1)) * 100;

        this.cdr.markForCheck();
      }
    };

    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);

      if (hasMoved) {
        this.photoOverlaysChange.emit(this.photoOverlays);
      }
      this.cdr.markForCheck();
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  }

  onPhotoOverlayResizePointerDown(event: PointerEvent, overlay: SessionPhotoOverlay, photoEl: HTMLElement): void {
    event.stopPropagation();
    event.preventDefault();

    this.selectedPhotoOverlayId = overlay.id;
    const startX = event.clientX;
    const startY = event.clientY;
    const videoRect = this.getVideoVisibleRect();

    const startW = ((overlay.width_pct ?? 25) / 100) * videoRect.width;
    const startH = ((overlay.height_pct ?? 25) / 100) * videoRect.height;
    const aspect = startW / Math.max(startH, 1);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;

      const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy * aspect;
      let newW = Math.max(40, startW + delta * 2);
      let newH = newW / aspect;

      if (videoRect.width > 0 && newW > videoRect.width) {
        newW = videoRect.width;
        newH = newW / aspect;
      }
      if (videoRect.height > 0 && newH > videoRect.height) {
        newH = videoRect.height;
        newW = newH * aspect;
      }

      overlay.width_pct = (newW / (videoRect.width || 1)) * 100;
      overlay.height_pct = (newH / (videoRect.height || 1)) * 100;

      this.cdr.markForCheck();
    };

    const onPointerUp = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      this.photoOverlaysChange.emit(this.photoOverlays);
      this.cdr.markForCheck();
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  }

  deletePhotoOverlay(id: string, event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();
    this.photoOverlays = this.photoOverlays.filter((o) => o.id !== id);
    if (this.selectedPhotoOverlayId === id) {
      this.selectedPhotoOverlayId = null;
    }
    this.photoOverlaysChange.emit(this.photoOverlays);
    this.cdr.markForCheck();
  }

  showPhotoOverlayMarkerTooltip(event: Event, overlay: SessionPhotoOverlay): void {
    const marker = event.currentTarget as HTMLElement | null;
    if (!marker) return;
    const rect = marker.getBoundingClientRect();
    const startLabel = this.formatTime(overlay.start_ms / 1000);
    const endLabel = this.formatTime(overlay.end_ms / 1000);
    const text = `Photo Overlay  ${startLabel} – ${endLabel}`;
    this.textOverlayMarkerTooltip = {
      text,
      left: rect.left + rect.width / 2,
      top: rect.top - 8,
    };
    this.cdr.markForCheck();
  }

  trackByPhotoOverlayId(index: number, overlay: SessionPhotoOverlay): string {
    return overlay.id;
  }
}
