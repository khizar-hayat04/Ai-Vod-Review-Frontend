import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  ViewChild,
  ElementRef,
  inject,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { CommonModule } from '@angular/common';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import { API_BASE_URL } from './api.config';
import {
  ResumableUploadService,
  ResumableUploadSession,
} from './shared/resumable-upload.service';

@Component({
  selector: 'app-guest-upload',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './guest-upload.component.html',
  styleUrl: './guest-upload.component.css'
})
export class GuestUploadComponent implements OnInit, OnDestroy {
  @ViewChild('fileInput') fileInputRef?: ElementRef<HTMLInputElement>;

  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly router = inject(Router);
  private readonly resumableUploads = inject(ResumableUploadService);

  sessionId: string | null = null;
  selectedFile: File | null = null;
  uploadState: 'idle' | 'uploading' | 'paused' | 'done' | 'error' = 'idle';
  uploadProgress = 0;
  errorMessage = '';
  private resumable: ResumableUploadSession | null = null;
  private readonly apiBaseUrl = API_BASE_URL;

  constructor(
    private route: ActivatedRoute,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    const routeSessionId = this.route.snapshot.paramMap.get('sessionId');
    if (routeSessionId) {
      this.sessionId = routeSessionId;
    } else {
      this.errorMessage =
        'Open the upload link your coach shared (it looks like /upload/<session-id>).';
      this.uploadState = 'error';
    }
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const next = input.files?.[0] ?? null;
    if (next !== this.selectedFile) {
      void this.resumable?.cancel();
      this.resumable = null;
      this.uploadProgress = 0;
      if (this.uploadState === 'paused' || this.uploadState === 'error') {
        this.uploadState = 'idle';
      }
    }
    this.selectedFile = next;
    if (this.selectedFile) {
      this.errorMessage = '';
    }
    this.cdr.markForCheck();
  }

  openFilePicker(): void {
    if (this.uploadState === 'uploading') return;
    this.fileInputRef?.nativeElement.click();
  }

  /** Pause; keep completed chunks so Resume continues from the same %. */
  stopUpload(): void {
    if (this.uploadState !== 'uploading') return;
    this.resumable?.stop();
    this.uploadState = 'paused';
    this.uploadProgress = this.resumable?.progress ?? this.uploadProgress;
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  /** Clear selection and discard partial upload. */
  async cancelFileSelection(): Promise<void> {
    await this.resumable?.cancel();
    this.resumable = null;
    this.uploadState = 'idle';
    this.uploadProgress = 0;
    this.selectedFile = null;
    this.errorMessage = '';
    const input = this.fileInputRef?.nativeElement;
    if (input) input.value = '';
    this.cdr.markForCheck();
  }

  /** @deprecated alias kept for any leftover template refs */
  cancelUpload() {
    void this.cancelFileSelection();
  }

  upload() {
    if (!this.selectedFile || !this.sessionId) return;
    if (this.uploadState === 'uploading') return;

    const user = this.auth.user();
    if (!user) {
      this.uploadState = 'error';
      this.errorMessage = 'You must be logged in to upload.';
      return;
    }

    const sessionId = this.sessionId;
    this.errorMessage = '';
    this.uploadState = 'uploading';

    if (!this.resumable || this.resumable.file !== this.selectedFile) {
      this.resumable = this.resumableUploads.createSession({
        apiBaseUrl: this.apiBaseUrl,
        sessionId,
        file: this.selectedFile,
        onProgress: (pct) => {
          this.uploadProgress = pct;
          this.cdr.markForCheck();
        },
      });
      this.uploadProgress = 0;
    }

    this.cdr.markForCheck();
    void this.resumable.start().then(
      (result) => {
        if (!result) {
          if (this.resumable?.status === 'paused') {
            this.uploadState = 'paused';
            this.uploadProgress = this.resumable.progress;
          }
          this.cdr.markForCheck();
          return;
        }
        this.resumable = null;
        void this.finishUpload(sessionId, user.id, result.video_url || result.url);
      },
      (err) => {
        console.error('Upload failed', err);
        this.uploadState = 'error';
        this.errorMessage =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Upload failed. Try again.';
        this.cdr.markForCheck();
      }
    );
  }

  private async finishUpload(
    sessionId: string,
    playerId: string,
    videoUrlOrFilename: string | undefined
  ): Promise<void> {
    if (!videoUrlOrFilename) {
      this.uploadState = 'error';
      this.errorMessage = 'Upload succeeded but the server did not return a video URL.';
      this.cdr.markForCheck();
      return;
    }

    const videoUrl = videoUrlOrFilename.startsWith('http')
      ? videoUrlOrFilename
      : `${this.apiBaseUrl}/sessions/${sessionId}/video/${videoUrlOrFilename}`;

    try {
      const updated = await this.sessions.markUploadComplete({ sessionId, playerId, videoUrl });
      this.uploadState = 'done';
      if (updated.session_type === 'solo_recording') {
        await this.router.navigate(['/session', sessionId, 'solo-waiting']);
      } else {
        await this.router.navigate(['/session', sessionId, 'watch']);
      }
    } catch (err) {
      console.error('Failed to update session status', err);
      this.uploadState = 'error';
      this.errorMessage =
        'File uploaded, but updating session status failed. Ask your coach to refresh, or try again.';
    }

    this.cdr.markForCheck();
  }

  ngOnDestroy() {
    void this.resumable?.cancel();
    this.resumable = null;
  }
}
