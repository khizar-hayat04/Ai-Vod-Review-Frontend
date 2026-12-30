import { ReplayPreparation, ReplayPreparationComponent } from './shared/replay-preparation.component';
import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  ViewChild,
  ElementRef,
  inject,
} from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { ActivatedRoute, Router } from '@angular/router';
import { CommonModule } from '@angular/common';
import { firstValueFrom } from 'rxjs';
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
  imports: [CommonModule, ReplayPreparationComponent],
  templateUrl: './guest-upload.component.html',
  styleUrl: './guest-upload.component.css'
})
export class GuestUploadComponent implements OnInit, OnDestroy {
  @ViewChild('fileInput') fileInputRef?: ElementRef<HTMLInputElement>;

  private readonly auth = inject(AuthService);
  private readonly http = inject(HttpClient);
  private readonly sessions = inject(SessionsService);
  private readonly router = inject(Router);
  private readonly resumableUploads = inject(ResumableUploadService);

  sessionId: string | null = null;
  selectedFile: File | null = null;
  replayMode = false;
  preparation: ReplayPreparation | null = null;
  uploadState: 'idle' | 'uploading' | 'paused' | 'done' | 'error' = 'idle';
  uploadProgress = 0;
  errorMessage = '';
  uploadLinkStatus: 'checking' | 'active' | 'inactive' | 'error' = 'checking';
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
      void this.checkUploadLink(routeSessionId);
    } else {
      this.errorMessage =
        'Open the upload link your coach shared (it looks like /upload/<session-id>).';
      this.uploadState = 'error';
      this.uploadLinkStatus = 'inactive';
    }
  }

  updatePreparation(preparation: ReplayPreparation): void {
    this.preparation = preparation;
    if (preparation.state === 'live' && preparation.ready && this.sessionId) {
      void this.router.navigate(['/session', this.sessionId, 'watch']);
    }
    this.cdr.markForCheck();
  }

  private async checkUploadLink(sessionId: string): Promise<void> {
    try {
      const response = await firstValueFrom(
        this.http.get<{ active: boolean }>(
          `${this.apiBaseUrl}/sessions/${encodeURIComponent(sessionId)}/upload/status`
        )
      );
      this.uploadLinkStatus = response.active ? 'active' : 'inactive';
      if (!response.active) this.errorMessage = 'This upload link is no longer active.';
    } catch (err) {
      if (err instanceof HttpErrorResponse && [400, 404, 409].includes(err.status)) {
        this.uploadLinkStatus = 'inactive';
        this.errorMessage = 'This upload link is no longer active.';
      } else {
        console.error('Failed to validate upload link', err);
        this.uploadLinkStatus = 'error';
        this.errorMessage = 'Could not verify this upload link. Check your connection and refresh.';
      }
    }
    this.cdr.markForCheck();
  }

  onFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const next = input.files?.[0] ?? null;
    if (next !== this.selectedFile) {
      void this.resumable?.cancel().catch((err) => console.error('Could not abort previous upload', err));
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
    try {
      await this.resumable?.cancel();
    } catch (err) {
      this.uploadState = 'error';
      this.errorMessage =
        err instanceof Error && err.message.trim() ? err.message : 'Could not cancel the upload.';
      this.cdr.markForCheck();
      return;
    }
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

  async upload() {
    if (!this.selectedFile || !this.sessionId || this.uploadLinkStatus !== 'active') return;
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
      try {
        const accessToken = await this.auth.getAccessToken();
        if (!accessToken) throw new Error('You must be signed in to upload.');
        this.resumable = this.resumableUploads.createSession({
          apiBaseUrl: this.apiBaseUrl,
          sessionId,
          resourcePath: `/r2/sessions/${sessionId}`,
          file: this.selectedFile,
          authorizationToken: accessToken,
          directMultipart: true,
          onProgress: (pct) => {
            this.uploadProgress = pct;
            this.cdr.markForCheck();
          },
        });
        this.uploadProgress = 0;
      } catch (err) {
        this.uploadState = 'error';
        this.errorMessage =
          err instanceof Error && err.message.trim() ? err.message : 'Could not authenticate this upload.';
        this.cdr.markForCheck();
        return;
      }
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
        void this.finishUpload(
          sessionId,
          user.id,
          result.video_url || result.url,
          result.storage_provider === 'cloudflare_r2'
        );
      },
      (err) => {
        console.error('Upload failed', err);
        this.uploadState = 'error';
        this.errorMessage =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Upload failed. Try again.';
        if (this.errorMessage === 'This upload link is no longer active.') {
          this.uploadLinkStatus = 'inactive';
        }
        this.cdr.markForCheck();
      }
    );
  }

  private async finishUpload(
    sessionId: string,
    playerId: string,
    videoUrlOrFilename: string | undefined,
    sessionAlreadyCommitted = false
  ): Promise<void> {
    if (!videoUrlOrFilename) {
      this.uploadState = 'error';
      this.errorMessage = 'Upload succeeded but the server did not return a video URL.';
      this.cdr.markForCheck();
      return;
    }

    try {
      const updated = sessionAlreadyCommitted
        ? await this.sessions.getSession(sessionId)
        : await this.sessions.markUploadComplete({
            sessionId,
            playerId,
            videoUrl: videoUrlOrFilename.startsWith('http')
              ? videoUrlOrFilename
              : `${this.apiBaseUrl}/sessions/${sessionId}/video/${videoUrlOrFilename}`,
          });
      if (!updated) throw new Error('The completed session could not be loaded.');
      this.uploadState = 'done';
      if (updated.session_type === 'solo_recording') {
        await this.router.navigate(['/session', sessionId, 'solo-waiting']);
      } else if (updated.status === 'live') {
        await this.router.navigate(['/session', sessionId, 'watch']);
      }
    } catch (err) {
      console.error('Failed to update session status', err);
      this.uploadState = 'error';
      try {
        const status = await firstValueFrom(
          this.http.get<{ active: boolean }>(
            `${this.apiBaseUrl}/sessions/${encodeURIComponent(sessionId)}/upload/status`
          )
        );
        if (!status.active) {
          this.uploadLinkStatus = 'inactive';
          this.errorMessage = 'This upload link is no longer active.';
        } else {
          this.errorMessage =
            'File uploaded, but updating session status failed. Ask your coach to refresh, or try again.';
        }
      } catch (statusError) {
        if (
          statusError instanceof HttpErrorResponse &&
          [400, 404].includes(statusError.status)
        ) {
          this.uploadLinkStatus = 'inactive';
          this.errorMessage = 'This upload link is no longer active.';
        } else {
          console.error('Could not recheck upload link after session update failed', statusError);
          this.errorMessage =
            'File uploaded, but updating session status failed. Ask your coach to refresh, or try again.';
        }
      }
    }

    this.cdr.markForCheck();
  }

  ngOnDestroy() {
    void this.resumable?.cancel().catch((err) => console.error('Could not abort upload on page exit', err));
    this.resumable = null;
  }
}
