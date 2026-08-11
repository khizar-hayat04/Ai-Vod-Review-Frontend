import {
  Component, Input, ViewChild, ElementRef, AfterViewInit,
  OnDestroy, OnChanges, SimpleChanges, ChangeDetectorRef, HostListener, inject
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { SafeResourceUrl } from '@angular/platform-browser';
import { SessionSyncService } from './sessions/session-sync.service';
import { SessionSyncEvent } from './sessions/session-sync.model';
import { ExplanationsService, ExplanationRow, explanationDisplayTitle } from './sessions/explanations.service';
import { ExplanationDrawEventPayload } from './sessions/explanation.model';
import { SessionNotesService } from './sessions/session-notes.service';
import { SessionsService } from './sessions/sessions.service';
import { RecurringMistakesService } from './sessions/recurring-mistakes.service';
import { RecurringMistakeMatch } from './sessions/recurring-mistake.model';
import { AuthService } from './auth/auth.service';
import { VoiceSessionService } from './voice/voice-session.service';
import { API_BASE_URL } from './api.config';

type DrawTool = 'pen' | 'circle' | 'arrow' | 'square';
type FlagCategory = 'mistake' | 'good_play' | 'question';
type AnnotationFilter = 'all' | FlagCategory;
interface DrawPoint { x: number; y: number; }
interface Stroke { tool: DrawTool; points: DrawPoint[]; color: string; }
interface Note {
  id: string;
  timestamp: number;
  text: string;
  category: FlagCategory;
  /** Past sessions (workspace numbering) with a similar mistake. */
  priorSessionNumbers?: number[];
}
interface Flag { id: string; timestamp: number; category: FlagCategory; }
interface AnnotationItem {
  id: string;
  timestamp: number;
  text: string;
  category: FlagCategory;
  kind: 'note' | 'flag';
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
  imports: [CommonModule, FormsModule],
  templateUrl: './video-review.component.html',
  styleUrl: './video-review.component.css'
})
export class VideoReviewComponent implements AfterViewInit, OnDestroy, OnChanges {
  /** VOD source. Omit when feeding a live MediaStream instead. */
  @Input() videoUrl: SafeResourceUrl | null = null;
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

  private readonly sessionSync = inject(SessionSyncService);
  private readonly voice = inject(VoiceSessionService);
  private readonly explanations = inject(ExplanationsService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly sessions = inject(SessionsService);
  private readonly recurringMistakes = inject(RecurringMistakesService);
  private readonly auth = inject(AuthService);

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
  /** Player pressed "Ask a question" — shown briefly on the coach live view. */
  playerAskingQuestion = false;
  private askingQuestionTimer: ReturnType<typeof setTimeout> | null = null;

  @ViewChild('videoStage') videoStageRef!: ElementRef<HTMLDivElement>;
  @ViewChild('videoWrapper') videoWrapperRef!: ElementRef<HTMLDivElement>;
  @ViewChild('videoEl') videoElRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('canvasEl') canvasElRef!: ElementRef<HTMLCanvasElement>;
  @ViewChild('controlsBar') controlsBarRef!: ElementRef<HTMLDivElement>;
  @ViewChild('sideNoteInput') sideNoteInputRef?: ElementRef<HTMLInputElement>;
  @ViewChild('panelNoteInput') panelNoteInputRef?: ElementRef<HTMLInputElement>;

  isPlaying = false;
  currentTime = 0;
  duration = 0;
  playbackRate = 1;
  readonly speedOptions = [0.5, 1, 1.5, 2] as const;
  isSpeedMenuOpen = false;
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
  currentTool: DrawTool = 'pen';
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
  newNoteText = '';
  lastAnnotationMessage = '';

  /** Category used when adding a text note from the Notes panel. */
  selectedCategory: FlagCategory = 'mistake';
  /** Filter chip for the Notes & Flags list (applies to notes and flags). */
  annotationFilter: AnnotationFilter = 'all';
  /** Flag button popover in the bottom bar. */
  isFlagMenuOpen = false;
  isShortcutsHelpOpen = false;

  /**
   * Local explanation recording (mic + draw buffer). Independent of Daily voice.
   * Only available on live host sessions (syncSessionId set).
   */
  isExplanationRecording = false;
  /** True after Stop for Save until upload/insert succeeds or Discard. */
  explanationPendingSave = false;
  /** Title prompt shown after Save, before upload. */
  explanationAwaitingTitle = false;
  explanationTitleDraft = '';
  explanationSaving = false;
  explanationRecordError: string | null = null;
  /** Gameplay video.currentTime (seconds) when Record was pressed. */
  explanationVideoTimestamp = 0;
  private explanationRecordStartMs = 0;
  private explanationDurationSeconds = 0;
  private explanationDrawBuffer: ExplanationDrawEventPayload[] = [];
  private explanationAudioChunks: Blob[] = [];
  private explanationPendingAudio: Blob | null = null;
  private explanationMediaRecorder: MediaRecorder | null = null;
  private explanationMicStream: MediaStream | null = null;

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

  constructor(private cdr: ChangeDetectorRef) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['mediaStream'] && this.videoElRef) {
      this.applyMediaStream(this.mediaStream);
    }
    if (changes['coachId'] && this.coachId?.trim()) {
      this.resolvedCoachId = this.coachId.trim();
    }
    if (changes['playerId'] && this.playerId?.trim()) {
      this.resolvedPlayerId = this.playerId.trim();
    }
  }

  ngAfterViewInit(): void {
    const canvas = this.canvasElRef.nativeElement;
    this.ctx = canvas.getContext('2d')!;
    this.resizeObserver = new ResizeObserver(() => this.syncCanvasSize());
    this.resizeObserver.observe(this.videoElRef.nativeElement);
    this.syncCanvasSize();
    this.syncAnnotations();
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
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
    this.hideExplanationMarkerTooltip();
    this.stopLiveClock();
    this.resizeObserver?.disconnect();
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.controlsResizeObserver?.disconnect();
    this.stopLoopMonitor();
    this.clearZoomChord();
    this.clearSpaceHold(true);
    if (this.askingQuestionTimer != null) {
      clearTimeout(this.askingQuestionTimer);
      this.askingQuestionTimer = null;
    }
    void this.resetExplanationState();
    try { window.removeEventListener('resize', this.updateControlsHeight); } catch {}
    if (this.syncSessionId && !this.externalSync) {
      void this.sessionSync.leave();
    }
  }

  /** Show Record controls only on coach live host (has sync session). */
  get showExplanationRecord(): boolean {
    return !!this.syncSessionId;
  }

  /** Discard/Save/title visible while capturing or waiting to upload after a failed/retryable stop. */
  get showExplanationSaveControls(): boolean {
    return (
      this.isExplanationRecording ||
      this.explanationPendingSave ||
      this.explanationAwaitingTitle
    );
  }

  explanationMarkerTitle(exp: ExplanationRow): string {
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

  async startExplanationRecording(event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (
      !this.showExplanationRecord ||
      this.isExplanationRecording ||
      this.explanationPendingSave ||
      this.explanationSaving
    ) {
      return;
    }

    this.explanationRecordError = null;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.explanationMicStream = stream;
      this.explanationAudioChunks = [];
      this.explanationDrawBuffer = [];
      this.explanationPendingAudio = null;
      this.explanationPendingSave = false;
      this.explanationDurationSeconds = 0;

      const mimeType = this.pickAudioMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      this.explanationMediaRecorder = recorder;
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          this.explanationAudioChunks.push(e.data);
        }
      };
      recorder.start(250);

      const video = this.videoElRef?.nativeElement;
      this.explanationVideoTimestamp = video?.currentTime ?? 0;
      this.explanationRecordStartMs = performance.now();
      this.isExplanationRecording = true;

      console.log('[explanation] recording started', {
        video_timestamp: this.explanationVideoTimestamp,
        mimeType: recorder.mimeType,
      });
    } catch (err) {
      console.error('[explanation] mic / MediaRecorder failed (full error):', err);
      this.explanationRecordError =
        this.formatExplanationError(err) || 'Microphone access failed';
      this.releaseExplanationMic();
    } finally {
      this.cdr.markForCheck();
    }
  }

  /** Stop capture, release mic, clear buffers — no upload / no DB row. */
  async discardExplanationRecording(event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (this.explanationSaving) return;
    if (!this.isExplanationRecording && !this.explanationPendingSave) return;

    console.log('[explanation] discarded', {
      bufferedDrawEvents: this.explanationDrawBuffer.length,
      video_timestamp: this.explanationVideoTimestamp,
      hadPendingAudio: !!this.explanationPendingAudio,
    });
    await this.resetExplanationState();
    this.cdr.markForCheck();
  }

  /**
   * First Save click: stop capture and show optional title prompt.
   * Confirm (with or without title) runs the actual upload + insert.
   */
  async saveExplanationRecording(event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (this.explanationSaving || this.explanationAwaitingTitle) return;
    if (!this.isExplanationRecording && !this.explanationPendingSave) return;

    this.explanationRecordError = null;
    try {
      if (this.isExplanationRecording) {
        await this.finalizeExplanationCapture();
      }
      if (!this.explanationPendingAudio || this.explanationPendingAudio.size === 0) {
        throw new Error('No audio was recorded — try recording again.');
      }
      this.explanationAwaitingTitle = true;
      this.explanationTitleDraft = '';
    } catch (err) {
      console.error('[explanation] prepare save failed:', err);
      this.explanationRecordError = this.formatExplanationError(err);
      this.explanationPendingSave = true;
      this.isExplanationRecording = false;
    } finally {
      this.cdr.markForCheck();
    }
  }

  onExplanationTitleInput(event: Event): void {
    this.explanationTitleDraft = (event.target as HTMLInputElement).value;
  }

  /** Confirm title (empty allowed) → upload + insert. */
  async confirmExplanationSave(event?: MouseEvent): Promise<void> {
    if (event) event.stopPropagation();
    if (this.explanationSaving) return;
    if (!this.explanationAwaitingTitle && !this.explanationPendingSave) return;

    const sessionId = this.syncSessionId;
    const coachId = this.auth.user()?.id;
    if (!sessionId || !coachId) {
      this.explanationRecordError = 'Missing session or coach identity — cannot save.';
      this.cdr.markForCheck();
      return;
    }

    this.explanationSaving = true;
    this.explanationRecordError = null;
    this.cdr.markForCheck();

    try {
      if (this.isExplanationRecording) {
        await this.finalizeExplanationCapture();
      }

      const audioBlob = this.explanationPendingAudio;
      if (!audioBlob || audioBlob.size === 0) {
        throw new Error('No audio was recorded — try recording again.');
      }

      const title = this.explanationTitleDraft.trim() || null;
      const audioUrl = await this.uploadExplanationAudio(sessionId, audioBlob);
      const row = await this.explanations.createExplanation({
        sessionId,
        videoTimestamp: this.explanationVideoTimestamp,
        durationSeconds: this.explanationDurationSeconds,
        audioUrl,
        drawEvents: [...this.explanationDrawBuffer],
        title,
      });

      console.log('[explanation] saved', row);
      this.upsertExplanationMarker(row);
      this.broadcastSync({
        type: 'explanation_saved',
        id: row.id,
        video_timestamp: row.video_timestamp,
      });
      // Wipe live canvas (and broadcast draw_clear) — stored draw_events already saved above.
      this.clearDrawing();
      await this.resetExplanationState();
    } catch (err) {
      console.error('[explanation] save failed (full error object):', err);
      const message = this.formatExplanationError(err);
      this.explanationRecordError = message || 'Save failed — you can retry.';
      // Keep pending blob + draw events + title draft for retry.
      this.explanationPendingSave = true;
      this.explanationAwaitingTitle = true;
      this.isExplanationRecording = false;
    } finally {
      this.explanationSaving = false;
      this.cdr.markForCheck();
    }
  }

  /** Extract a human-readable message from Error / PostgrestError / plain objects. */
  private formatExplanationError(err: unknown): string {
    if (err == null) return 'Unknown error';
    if (typeof err === 'string') return err;
    if (err instanceof Error && err.message && err.message !== '[object Object]') {
      return err.message;
    }
    if (typeof err === 'object') {
      const obj = err as Record<string, unknown>;
      const parts = [
        typeof obj['message'] === 'string' ? obj['message'] : null,
        typeof obj['error'] === 'string' ? obj['error'] : null,
        typeof obj['details'] === 'string' ? obj['details'] : null,
        typeof obj['hint'] === 'string' ? obj['hint'] : null,
        typeof obj['code'] === 'string' || typeof obj['code'] === 'number'
          ? `code=${obj['code']}`
          : null,
        typeof obj['status'] === 'number' ? `status=${obj['status']}` : null,
        typeof obj['statusText'] === 'string' ? obj['statusText'] : null,
      ].filter((p): p is string => !!p && p !== '[object Object]');
      if (parts.length > 0) return parts.join(' | ');
      try {
        return JSON.stringify(err);
      } catch {
        // fall through
      }
    }
    return 'Save failed — see console for details';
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
            { id: event.id, timestamp: event.timestamp, category: event.category },
          ];
        } else {
          this.notes = [
            ...this.notes,
            {
              id: event.id,
              timestamp: event.timestamp,
              text: event.text,
              category: event.category,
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
    const video = this.videoElRef.nativeElement;
    const canvas = this.canvasElRef.nativeElement;
    canvas.width = video.clientWidth;
    canvas.height = video.clientHeight;
    this.redrawStrokes();
  }

  // ---- Playback ----
  togglePlay() {
    const video = this.videoElRef.nativeElement;
    video.paused ? video.play() : video.pause();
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
    this.cdr.markForCheck();
  }
  onPlay() {
    this.isPlaying = true;
    if (this.liveStreamMode) {
      this.cdr.markForCheck();
      return;
    }
    this.loopLastTime = this.videoElRef.nativeElement.currentTime;
    this.startLoopMonitor();
    this.broadcastSync({
      type: 'playback',
      playing: true,
      currentTime: this.videoElRef.nativeElement.currentTime,
    });
    this.cdr.markForCheck();
  }
  onPause() {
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
    this.broadcastSync({
      type: 'playback',
      playing: false,
      currentTime: this.videoElRef.nativeElement.currentTime,
    });
    this.cdr.markForCheck();
  }
  onTimeUpdate() {
    if (this.liveStreamMode) return;
    this.currentTime = this.videoElRef.nativeElement.currentTime;
    this.cdr.markForCheck();
  }
  onLoadedMetadata() {
    if (this.liveStreamMode) {
      this.startLiveClock();
      this.cdr.markForCheck();
      return;
    }
    const d = this.videoElRef.nativeElement.duration;
    this.duration = Number.isFinite(d) ? d : 0;
    if (this.syncSessionId && Number.isFinite(d) && d > 0) {
      void this.sessions.saveDurationIfMissing(this.syncSessionId, this.duration);
    }
    this.cdr.markForCheck();
  }
  seekTo(seconds: number) {
    if (this.liveStreamMode) return;
    this.videoElRef.nativeElement.currentTime = seconds;
    this.currentTime = seconds;
    this.broadcastSync({ type: 'seek', currentTime: seconds });
  }
  onSeekBarInput(event: Event) {
    if (this.liveStreamMode) return;
    this.seekTo(+(event.target as HTMLInputElement).value);
  }
  setPlaybackRate(rate: number) {
    const next = Number(rate);
    if (!Number.isFinite(next) || next <= 0) return;
    this.playbackRate = next;
    const video = this.videoElRef?.nativeElement;
    if (video) {
      video.playbackRate = next;
    }
    if (!this.liveStreamMode) {
      this.broadcastSync({ type: 'speed', rate: next });
    }
    this.cdr.markForCheck();
  }

  toggleSpeedMenu(event?: MouseEvent): void {
    if (event) event.stopPropagation();
    this.isSpeedMenuOpen = !this.isSpeedMenuOpen;
    if (this.isSpeedMenuOpen) {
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
    this.isMuted = this.volume === 0 || video.muted;
    video.muted = this.volume === 0;
    this.showVolumeSlider = false;
    this.cdr.markForCheck();
  }

  toggleMute(event?: MouseEvent) {
    if (event) event.stopPropagation();
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    if (video.muted || this.isMuted || this.volume === 0) {
      this.volume = Math.max(this.volume, 1);
      video.volume = this.volume;
      video.muted = false;
      this.isMuted = false;
    } else {
      video.muted = true;
      this.isMuted = true;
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

    const video = this.videoElRef?.nativeElement;
    if (video) {
      if (!video.paused) {
        video.pause();
      } else {
        // Already paused — still push the freeze so a desynced player catches up.
        this.broadcastSync({
          type: 'playback',
          playing: false,
          currentTime: video.currentTime,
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
    if (this.liveStreamMode) return;
    const video = this.videoElRef.nativeElement;
    video.pause();
    const FRAME_DURATION = 1 / 30;
    video.currentTime = Math.min(Math.max(video.currentTime + direction * FRAME_DURATION, 0), this.duration);
    this.currentTime = video.currentTime;
    this.broadcastSync({ type: 'seek', currentTime: this.currentTime });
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
    this.loopStart = this.currentTime;
    this.normalizeLoop();
    this.cdr.markForCheck();
  }

  setLoopEnd(event?: MouseEvent) {
    if (event) event.stopPropagation();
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
    }
  }

  toggleLoop(event?: MouseEvent) {
    if (event) event.stopPropagation();
    if (!this.hasLoop) return;
    this.isLooping = !this.isLooping;
    if (this.isLooping) {
      this.loopLastTime = this.videoElRef.nativeElement.currentTime;
      this.startLoopMonitor();
    }
    this.cdr.markForCheck();
  }

  clearLoop(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.loopStart = null;
    this.loopEnd = null;
    this.isLooping = false;
    this.broadcastSync({ type: 'loop_clear' });
    this.cdr.markForCheck();
  }

  private startLoopMonitor() {
    if (this.loopRafId != null) return;
    const tick = () => {
      const video = this.videoElRef?.nativeElement;
      if (!video) {
        this.loopRafId = null;
        return;
      }
      const t = video.currentTime;
      // Only loop when playback *naturally* crosses B (small forward delta).
      // A large jump means the user manually seeked, which we must not fight.
      if (
        this.isLooping &&
        this.loopStart != null &&
        this.loopEnd != null &&
        !video.paused &&
        this.loopLastTime < this.loopEnd &&
        t >= this.loopEnd &&
        t - this.loopLastTime < 1
      ) {
        video.currentTime = this.loopStart;
        this.loopLastTime = this.loopStart;
        this.broadcastSync({ type: 'seek', currentTime: this.loopStart });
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
    this.isDrawMode = this.isToolbarOpen;
    if (this.isToolbarOpen) {
      // Ensure nothing sits above the canvas while drawing.
      this.isFlagMenuOpen = false;
      this.isLoopMenuOpen = false;
      this.showZoomPresetMenu = false;
      this.isZoomMode = false;
      this.zoomSelectionActive = false;
      this.zoomSelectionCenter = null;
      this.isSpeedMenuOpen = false;
      this.videoElRef.nativeElement.pause();
      // Re-sync canvas size so strokes map correctly after layout/zoom changes.
      this.syncCanvasSize();
    }
    this.cdr.markForCheck();
  }

  selectTool(tool: DrawTool, event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.currentTool = tool;
    this.isDrawMode = true;
    this.cdr.markForCheck();
  }

  selectDrawColor(color: string, event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.currentColor = color;
    this.isDrawMode = true;
    this.cdr.markForCheck();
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
    this.currentStroke = { tool: this.currentTool, points: [point], color: this.currentColor };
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
      this.strokes.push(this.currentStroke);
      this.redoStack = [];
      const drawEvent = {
        type: 'draw' as const,
        tool: this.currentStroke.tool,
        color: this.currentStroke.color,
        points: this.currentStroke.points.map((p) => ({ x: p.x, y: p.y })),
      };
      this.broadcastSync(drawEvent);
      this.bufferExplanationDraw(drawEvent);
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
      this.bufferExplanationDraw({ type: 'draw_undo' });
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
      this.bufferExplanationDraw({ type: 'draw_redo' });
      this.cdr.markForCheck();
    }
  }
  clearDrawing(event?: MouseEvent) {
    if (event) event.stopPropagation();
    this.strokes = [];
    this.redoStack = [];
    this.redrawStrokes();
    this.broadcastSync({ type: 'draw_clear' });
    this.bufferExplanationDraw({ type: 'draw_clear' });
    this.cdr.markForCheck();
  }

  private bufferExplanationDraw(
    event:
      | { type: 'draw'; tool: DrawTool; color: string; points: DrawPoint[] }
      | { type: 'draw_undo' }
      | { type: 'draw_redo' }
      | { type: 'draw_clear' }
  ): void {
    if (!this.isExplanationRecording) return;
    const relativeTimeMs = performance.now() - this.explanationRecordStartMs;
    const buffered: ExplanationDrawEventPayload = { ...event, relativeTimeMs };
    this.explanationDrawBuffer.push(buffered);
    console.log('[explanation] buffered draw event', buffered);
  }

  private pickAudioMimeType(): string | undefined {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
    ];
    for (const type of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
        return type;
      }
    }
    return undefined;
  }

  private releaseExplanationMic(): void {
    if (this.explanationMicStream) {
      for (const track of this.explanationMicStream.getTracks()) {
        track.stop();
      }
    }
    this.explanationMicStream = null;
  }

  /** Stop recorder + mic, keep draw buffer / video timestamp / audio blob for Save. */
  private async finalizeExplanationCapture(): Promise<void> {
    const durationSeconds = Math.max(
      0,
      (performance.now() - this.explanationRecordStartMs) / 1000
    );
    this.explanationDurationSeconds = Number(durationSeconds.toFixed(3));

    const recorder = this.explanationMediaRecorder;
    this.isExplanationRecording = false;
    this.explanationMediaRecorder = null;

    const blob = await new Promise<Blob | null>((resolve) => {
      if (!recorder || recorder.state === 'inactive') {
        const type = 'audio/webm';
        const fallback =
          this.explanationAudioChunks.length > 0
            ? new Blob(this.explanationAudioChunks, { type })
            : null;
        resolve(fallback);
        return;
      }
      recorder.onstop = () => {
        const type = recorder.mimeType || 'audio/webm';
        const next =
          this.explanationAudioChunks.length > 0
            ? new Blob(this.explanationAudioChunks, { type })
            : null;
        resolve(next);
      };
      try {
        recorder.stop();
      } catch {
        resolve(null);
      }
    });

    this.releaseExplanationMic();
    this.explanationAudioChunks = [];
    this.explanationRecordStartMs = 0;
    this.explanationPendingAudio = blob;
    this.explanationPendingSave = true;
  }

  private async uploadExplanationAudio(
    sessionId: string,
    blob: Blob
  ): Promise<string> {
    const extension = blob.type.includes('mp4')
      ? 'mp4'
      : blob.type.includes('ogg')
        ? 'ogg'
        : 'webm';
    const formData = new FormData();
    formData.append('file', blob, `explanation.${extension}`);

    const endpoint = `${API_BASE_URL}/sessions/${sessionId}/explanations/audio`;
    console.log('[explanation] uploading audio', {
      endpoint,
      bytes: blob.size,
      type: blob.type,
      filename: `explanation.${extension}`,
    });

    let resp: Response;
    try {
      resp = await fetch(endpoint, { method: 'POST', body: formData });
    } catch (networkErr) {
      console.error('[explanation] audio upload network error:', networkErr);
      throw new Error(
        `Audio upload network error: ${this.formatExplanationError(networkErr)}`
      );
    }

    const rawText = await resp.text();
    let body: { url?: string; filename?: string; error?: string } = {};
    try {
      body = rawText ? (JSON.parse(rawText) as typeof body) : {};
    } catch {
      body = { error: rawText.slice(0, 200) || undefined };
    }

    if (!resp.ok) {
      console.error('[explanation] audio upload HTTP error:', {
        status: resp.status,
        statusText: resp.statusText,
        body,
        rawText,
      });
      throw new Error(
        body.error ||
          `Audio upload failed (${resp.status} ${resp.statusText || ''})`.trim()
      );
    }
    if (body.url) return body.url;
    if (body.filename) {
      return `${API_BASE_URL}/sessions/${sessionId}/explanations/audio/${body.filename}`;
    }
    throw new Error('Audio upload succeeded but no URL was returned');
  }

  /** Full reset to Record-available state (Discard / after successful Save / destroy). */
  private async resetExplanationState(): Promise<void> {
    const recorder = this.explanationMediaRecorder;
    this.isExplanationRecording = false;
    this.explanationPendingSave = false;
    this.explanationAwaitingTitle = false;
    this.explanationTitleDraft = '';
    this.explanationSaving = false;
    this.explanationMediaRecorder = null;
    this.explanationPendingAudio = null;
    this.explanationDrawBuffer = [];
    this.explanationAudioChunks = [];
    this.explanationRecordStartMs = 0;
    this.explanationDurationSeconds = 0;
    this.explanationVideoTimestamp = 0;
    this.explanationRecordError = null;

    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
        try {
          recorder.stop();
        } catch {
          resolve();
        }
      });
    }
    this.releaseExplanationMic();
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
    const canvas = this.canvasElRef.nativeElement;
    this.ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const stroke of this.strokes) this.drawStroke(stroke);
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
    const newNote: Note = {
      id: this.genId(),
      timestamp: this.currentTime,
      text: trimmed,
      category: this.selectedCategory,
    };
    this.notes = [...this.notes, newNote].sort((a, b) => a.timestamp - b.timestamp);
    this.syncAnnotations();
    this.newNoteText = '';
    this.lastAnnotationMessage = `Added note at ${this.formatTime(newNote.timestamp)}`;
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

  private async finalizeNoteAdd(note: Note): Promise<void> {
    await this.persistSessionNote({
      id: note.id,
      category: note.category,
      text: note.text,
      videoTimestamp: note.timestamp,
    });

    let priorSessions: { sessionNumber: number }[] | undefined;
    if (note.category === 'mistake') {
      const match = await this.runRecurringCheck(note.text);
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
      priorSessions,
    });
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

  private async runRecurringCheck(text: string): Promise<RecurringMistakeMatch | null> {
    await this.resolvePairIds();
    const coachId = this.resolvedCoachId;
    const playerId = this.resolvedPlayerId;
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
    const video = this.videoElRef?.nativeElement;
    if (!video) return;
    if (!video.paused) {
      video.pause();
    } else {
      this.broadcastSync({
        type: 'playback',
        playing: false,
        currentTime: video.currentTime,
      });
    }
    this.isPlaying = false;
  }
  removeNote(id: string) {
    this.notes = this.notes.filter(n => n.id !== id);
    this.syncAnnotations();
    this.broadcastSync({ type: 'note_deleted', id });
    void this.deletePersistedSessionNote(id);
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
    const newFlag: Flag = {
      id: this.genId(),
      timestamp: this.currentTime,
      category,
    };
    this.flags = [...this.flags, newFlag].sort((a, b) => a.timestamp - b.timestamp);
    this.selectedCategory = category;
    this.syncAnnotations();
    this.lastAnnotationMessage = `Added flag at ${this.formatTime(newFlag.timestamp)}`;
    this.isFullscreenNotesOpen = this.isFullscreen ? true : this.isFullscreenNotesOpen;
    this.broadcastSync({
      type: 'note_added',
      id: newFlag.id,
      timestamp: newFlag.timestamp,
      category: newFlag.category,
      text: null,
      kind: 'flag',
    });
    void this.persistSessionNote({
      id: newFlag.id,
      category: newFlag.category,
      text: null,
      videoTimestamp: newFlag.timestamp,
    });
    this.cdr.markForCheck();
  }

  removeFlag(id: string) {
    this.flags = this.flags.filter(f => f.id !== id);
    this.syncAnnotations();
    this.broadcastSync({ type: 'note_deleted', id });
    void this.deletePersistedSessionNote(id);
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
            text,
            category: row.category,
          });
        } else {
          flags.push({
            id: row.id,
            timestamp: Number(row.video_timestamp) || 0,
            category: row.category,
          });
        }
      }
      this.notes = notes.sort((a, b) => a.timestamp - b.timestamp);
      this.flags = flags.sort((a, b) => a.timestamp - b.timestamp);
      this.syncAnnotations();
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

  categoryColor(category: FlagCategory): string {
    return this.categoryColors[category] ?? this.categoryColors.mistake;
  }

  formatTime(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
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
    this.cdr.markForCheck();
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
      text: n.text || '',
      category: n.category,
      kind: 'note' as const,
      priorSessionNumbers: n.priorSessionNumbers,
    }));
    const flagItems: AnnotationItem[] = this.flags.map((f) => ({
      id: f.id,
      timestamp: f.timestamp,
      text: '',
      category: f.category,
      kind: 'flag' as const,
    }));
    this.annotationItems = [...noteItems, ...flagItems].sort((a, b) => a.timestamp - b.timestamp);
  }

  private broadcastSync(event: SessionSyncEvent): void {
    if (!this.syncSessionId) return;
    this.sessionSync.broadcast(event);
  }

  /** Durable write — live sync remains Realtime broadcast. */
  private async persistSessionNote(args: {
    id: string;
    category: FlagCategory;
    text: string | null;
    videoTimestamp: number;
  }): Promise<void> {
    if (!this.syncSessionId) return;
    try {
      await this.sessionNotes.insertNote({
        id: args.id,
        sessionId: this.syncSessionId,
        videoTimestamp: args.videoTimestamp,
        category: args.category,
        text: args.text,
      });
    } catch (err) {
      console.error('[session_notes] persist failed', err);
    }
  }

  private async deletePersistedSessionNote(id: string): Promise<void> {
    if (!this.syncSessionId) return;
    try {
      await this.sessionNotes.deleteNote(id);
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
}
