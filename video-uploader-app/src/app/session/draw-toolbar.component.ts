import {
  Component,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  inject,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { API_BASE_URL } from '../api.config';
import { ExplanationDrawEventPayload } from '../sessions/explanation.model';
import { ExplanationsService, ExplanationRow } from '../sessions/explanations.service';
import { DrawToolSync } from '../sessions/session-sync.model';
import { SoloNarrationService } from './solo-narration.service';

export type DrawToolbarTool = DrawToolSync;

@Component({
  selector: 'app-draw-toolbar',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './draw-toolbar.component.html',
  styleUrl: './draw-toolbar.component.css',
})
export class DrawToolbarComponent implements OnChanges, OnDestroy {
  /** When false, DRAW is disabled and the popover closes (can_draw revoked). */
  @Input() enabled = true;
  /** Live session id — Record/Save is shown whenever this is set. */
  @Input() sessionId: string | null = null;
  @Input() disableExplanationRecording = false;
  @Input() soloRecording = false;
  @Input() videoTimestamp = 0;
  /** Solo recording: live Session-timer seconds, read when the drawing is saved. */
  @Input() sessionClock: (() => number) | null = null;
  @Input() canUndo = false;
  @Input() canRedo = false;
  @Input() disabledTitle = 'Coach has not allowed drawing yet';

  @Input() isOpen = false;
  @Output() readonly isOpenChange = new EventEmitter<boolean>();

  @Output() readonly toolChange = new EventEmitter<DrawToolbarTool>();
  @Output() readonly colorChange = new EventEmitter<string>();
  @Output() readonly undo = new EventEmitter<MouseEvent>();
  @Output() readonly redo = new EventEmitter<MouseEvent>();
  @Output() readonly clear = new EventEmitter<MouseEvent>();
  @Output() readonly explanationSaved = new EventEmitter<ExplanationRow>();
  @Output() readonly requestClearCanvas = new EventEmitter<void>();

  private readonly explanations = inject(ExplanationsService);
  private readonly auth = inject(AuthService);
  private readonly soloNarration = inject(SoloNarrationService);
  private readonly http = inject(HttpClient);

  currentTool: DrawToolbarTool = 'pen';
  readonly drawColors = [
    { id: 'white', label: 'White', value: '#f5f5f5' },
    { id: 'red', label: 'Red', value: '#e74c3c' },
    { id: 'yellow', label: 'Yellow', value: '#f1c40f' },
    { id: 'cyan', label: 'Cyan', value: '#22d3ee' },
  ] as const;
  currentColor: string = this.drawColors[0].value;

  isRecording = false;
  explanationPendingSave = false;
  explanationAwaitingTitle = false;
  explanationTitleDraft = '';
  explanationSaving = false;
  explanationRecordError: string | null = null;
  private explanationVideoTimestamp = 0;
  private explanationRecordStartMs = 0;
  private explanationDurationSeconds = 0;
  private explanationDrawBuffer: ExplanationDrawEventPayload[] = [];
  private explanationAudioChunks: Blob[] = [];
  private explanationPendingAudio: Blob | null = null;
  private explanationMediaRecorder: MediaRecorder | null = null;
  private explanationMicStream: MediaStream | null = null;

  private soloSessionTimestamp(): number {
    const clock = this.sessionClock?.();
    if (typeof clock === 'number' && Number.isFinite(clock)) return Math.max(0, clock);
    return this.soloNarration.elapsedRecordingMs() / 1000;
  }

  get showExplanationRecord(): boolean {
    return !!this.sessionId && !this.disableExplanationRecording && !this.soloRecording;
  }

  get showExplanationSaveControls(): boolean {
    return this.isRecording || this.explanationPendingSave || this.explanationAwaitingTitle;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['enabled'] && !this.enabled) {
      this.forceClose();
    }
  }

  ngOnDestroy(): void {
    void this.resetExplanationState();
  }

  toggle(event?: MouseEvent): void {
    event?.stopPropagation();
    if (!this.enabled) return;
    this.setOpen(!this.isOpen);
  }

  close(): void {
    this.setOpen(false);
  }

  selectTool(tool: DrawToolbarTool, event?: MouseEvent): void {
    event?.stopPropagation();
    this.currentTool = tool;
    this.toolChange.emit(tool);
  }

  selectDrawColor(color: string, event?: MouseEvent): void {
    event?.stopPropagation();
    this.currentColor = color;
    this.colorChange.emit(color);
  }

  emitUndo(event?: MouseEvent): void {
    event?.stopPropagation();
    this.undo.emit(event);
  }

  emitRedo(event?: MouseEvent): void {
    event?.stopPropagation();
    this.redo.emit(event);
  }

  emitClear(event?: MouseEvent): void {
    event?.stopPropagation();
    this.clear.emit(event);
  }

  bufferDraw(
    event:
      | { type: 'draw'; tool: DrawToolbarTool; color: string; points: { x: number; y: number }[] }
      | { type: 'draw_undo' }
      | { type: 'draw_redo' }
      | { type: 'draw_clear' }
  ): void {
    if (!this.isRecording && !this.soloRecording) return;
    const relativeTimeMs = this.isRecording
      ? performance.now() - this.explanationRecordStartMs
      : 0;
    this.explanationDrawBuffer.push({ ...event, relativeTimeMs });
  }

  startSoloSave(event?: MouseEvent): void {
    event?.stopPropagation();
    if (this.explanationSaving || !this.canUndo) return;
    this.explanationRecordError = null;
    this.explanationVideoTimestamp = this.soloRecording
      ? this.soloSessionTimestamp()
      : this.videoTimestamp;
    this.explanationAwaitingTitle = true;
    this.explanationTitleDraft = '';
  }

  async startExplanationRecording(event?: MouseEvent): Promise<void> {
    event?.stopPropagation();
    if (
      !this.showExplanationRecord ||
      this.isRecording ||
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

      this.explanationVideoTimestamp = this.videoTimestamp;
      this.explanationRecordStartMs = performance.now();
      this.isRecording = true;
    } catch (err) {
      console.error('[explanation] mic / MediaRecorder failed (full error):', err);
      this.explanationRecordError =
        this.formatExplanationError(err) || 'Microphone access failed';
      this.releaseExplanationMic();
    }
  }

  async discardExplanationRecording(event?: MouseEvent): Promise<void> {
    event?.stopPropagation();
    if (this.explanationSaving) return;
    if (!this.isRecording && !this.explanationPendingSave && !this.explanationAwaitingTitle) return;
    await this.resetExplanationState();
  }

  async saveExplanationRecording(event?: MouseEvent): Promise<void> {
    event?.stopPropagation();
    if (this.explanationSaving || this.explanationAwaitingTitle) return;
    if (!this.isRecording && !this.explanationPendingSave) return;

    this.explanationRecordError = null;
    try {
      if (this.isRecording) {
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
      this.isRecording = false;
    }
  }

  onExplanationTitleInput(event: Event): void {
    this.explanationTitleDraft = (event.target as HTMLInputElement).value;
  }

  async confirmExplanationSave(event?: MouseEvent): Promise<void> {
    event?.stopPropagation();
    if (this.explanationSaving) return;
    if (!this.explanationAwaitingTitle && !this.explanationPendingSave) return;

    const sessionId = this.sessionId;
    const userId = this.auth.user()?.id;
    if (!sessionId || !userId) {
      this.explanationRecordError = 'Missing session or identity — cannot save.';
      return;
    }

    this.explanationSaving = true;
    this.explanationRecordError = null;

    try {
      if (this.isRecording) {
        await this.finalizeExplanationCapture();
      }

      const audioBlob = this.explanationPendingAudio;
      if (!this.soloRecording && (!audioBlob || audioBlob.size === 0)) {
        throw new Error('No audio was recorded — try recording again.');
      }

      const title = this.explanationTitleDraft.trim() || null;
      const audioUrl = (!this.soloRecording && audioBlob && audioBlob.size > 0)
        ? await this.uploadExplanationAudio(sessionId, audioBlob)
        : null;

      const row = await this.explanations.createExplanation({
        sessionId,
        videoTimestamp: this.explanationVideoTimestamp,
        durationSeconds: this.soloRecording ? 0 : this.explanationDurationSeconds,
        audioUrl,
        drawEvents: [...this.explanationDrawBuffer],
        title,
      });

      this.explanationSaved.emit(row);
      this.requestClearCanvas.emit();
      await this.resetExplanationState();
    } catch (err) {
      console.error('[explanation] save failed (full error object):', err);
      this.explanationRecordError =
        this.formatExplanationError(err) || 'Save failed — you can retry.';
      this.explanationPendingSave = true;
      this.explanationAwaitingTitle = true;
      this.isRecording = false;
    } finally {
      this.explanationSaving = false;
    }
  }

  private forceClose(): void {
    this.setOpen(false);
    void this.resetExplanationState();
  }

  private setOpen(open: boolean): void {
    if (this.isOpen === open) return;
    this.isOpen = open;
    this.isOpenChange.emit(open);
  }

  private pickAudioMimeType(): string | undefined {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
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

  private async finalizeExplanationCapture(): Promise<void> {
    const durationSeconds = Math.max(
      0,
      (performance.now() - this.explanationRecordStartMs) / 1000
    );
    this.explanationDurationSeconds = Number(durationSeconds.toFixed(3));

    const recorder = this.explanationMediaRecorder;
    this.isRecording = false;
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

  private async uploadExplanationAudio(sessionId: string, blob: Blob): Promise<string> {
    const extension = blob.type.includes('mp4')
      ? 'mp4'
      : blob.type.includes('ogg')
        ? 'ogg'
        : 'webm';
    const formData = new FormData();
    formData.append('file', blob, `explanation.${extension}`);

    const endpoint = `${API_BASE_URL}/sessions/${sessionId}/explanations/audio`;
    const accessToken = await this.auth.getAccessToken();
    if (!accessToken) throw new Error('Sign in before saving an explanation.');
    let body: { url?: string; filename?: string; error?: string };
    try {
      body = await firstValueFrom(this.http.post<typeof body>(endpoint, formData, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }));
    } catch (error) {
      const responseBody =
        error instanceof HttpErrorResponse && error.error && typeof error.error === 'object'
          ? (error.error as { error?: unknown })
          : null;
      const message =
        typeof responseBody?.error === 'string'
          ? responseBody.error
          : error instanceof HttpErrorResponse && error.status === 0
            ? `Audio upload network error: ${this.formatExplanationError(error)}`
            : this.formatExplanationError(error);
      throw new Error(message);
    }
    if (body.url) return body.url;
    if (body.filename) {
      return `${API_BASE_URL}/sessions/${sessionId}/explanations/audio/${body.filename}`;
    }
    throw new Error('Audio upload succeeded but no URL was returned');
  }

  private async resetExplanationState(): Promise<void> {
    const recorder = this.explanationMediaRecorder;
    this.isRecording = false;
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
}
