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
import { HttpClient, HttpEventType, HttpEvent } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { timeout, catchError } from 'rxjs/operators';
import { throwError, Subscription } from 'rxjs';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import { API_BASE_URL } from './api.config';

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

  sessionId: string | null = null;
  selectedFile: File | null = null;
  uploadState: 'idle' | 'uploading' | 'done' | 'error' = 'idle';
  uploadProgress = 0;
  errorMessage = '';
  private uploadSub: Subscription | null = null;
  // TEMP: see api.config.ts — switch back to Render before deploying.
  private readonly apiBaseUrl = API_BASE_URL;

  constructor(
    private route: ActivatedRoute,
    private http: HttpClient,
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
    this.selectedFile = input.files?.[0] ?? null;
  }

  upload() {
    if (!this.selectedFile || !this.sessionId) return;

    const user = this.auth.user();
    if (!user) {
      this.uploadState = 'error';
      this.errorMessage = 'You must be logged in to upload.';
      return;
    }

    this.uploadState = 'uploading';
    this.uploadProgress = 0;
    this.errorMessage = '';

    const sessionId = this.sessionId;
    const formData = new FormData();
    formData.append('file', this.selectedFile);

    this.uploadSub = this.http
      .post<{ message?: string; filename?: string; url?: string; video_url?: string }>(
        `${this.apiBaseUrl}/sessions/${sessionId}/upload`,
        formData,
        { reportProgress: true, observe: 'events' }
      )
      .pipe(
        timeout(120000),
        catchError((err) => {
          console.error('Upload failed or timed out', err);
          return throwError(() => err);
        })
      )
      .subscribe({
        next: (event: HttpEvent<{ message?: string; filename?: string; url?: string; video_url?: string }>) => {
          if (event.type === HttpEventType.UploadProgress && event.total) {
            this.uploadProgress = Math.round((event.loaded / event.total) * 100);
            this.cdr.markForCheck();
          } else if (event.type === HttpEventType.Response) {
            void this.finishUpload(
              sessionId,
              user.id,
              event.body?.video_url || event.body?.url || event.body?.filename
            );
          }
        },
        error: (err) => {
          this.uploadState = 'error';
          this.uploadSub = null;
          this.errorMessage =
            err.name === 'TimeoutError'
              ? 'Upload timed out. Check your connection and try again.'
              : err.status === 410
                ? 'This session has ended.'
                : err.status === 404
                  ? 'Session not found.'
                  : 'Upload failed. Try again.';
          this.cdr.markForCheck();
        },
      });
  }

  private async finishUpload(
    sessionId: string,
    playerId: string,
    videoUrlOrFilename: string | undefined
  ): Promise<void> {
    this.uploadSub = null;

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

  cancelUpload() {
    this.uploadSub?.unsubscribe();
    this.uploadSub = null;
    this.uploadState = 'idle';
    this.uploadProgress = 0;
    this.selectedFile = null;

    if (this.fileInputRef) {
      this.fileInputRef.nativeElement.value = '';
    }
    this.cdr.markForCheck();
  }

  ngOnDestroy() {
    this.uploadSub?.unsubscribe();
  }
}
