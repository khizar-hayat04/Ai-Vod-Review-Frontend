import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpEvent, HttpEventType } from '@angular/common/http';
import { firstValueFrom, Subscription } from 'rxjs';

export type ResumableUploadStatus = 'idle' | 'uploading' | 'paused' | 'completed' | 'cancelled' | 'error';

export interface ResumableUploadResult {
  filename: string;
  url: string;
  video_url: string;
}

function uploadFailureMessage(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    const body = err.error;
    if (typeof body === 'string' && body.trim()) return body.trim();
    if (body && typeof body === 'object') {
      const msg = (body as { error?: unknown; message?: unknown }).error
        ?? (body as { message?: unknown }).message;
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
    }
    if (err.status === 0) {
      return 'Backend unreachable. Check your connection or API URL.';
    }
    return `Upload failed (HTTP ${err.status}).`;
  }
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return 'Upload failed. Try again.';
}

/**
 * Chunked gameplay upload with Pause (Stop) → Resume.
 * Progress only advances after a chunk is fully acknowledged by the server,
 * so Stop at ~50% resumes from that same point.
 */
@Injectable({ providedIn: 'root' })
export class ResumableUploadService {
  private readonly http = inject(HttpClient);

  createSession(args: {
    apiBaseUrl: string;
    sessionId: string;
    file: File;
    onProgress?: (percent: number) => void;
    authorizationToken?: string;
  }): ResumableUploadSession {
    return new ResumableUploadSession(this.http, args);
  }
}

export class ResumableUploadSession {
  readonly file: File;
  private readonly apiBaseUrl: string;
  private readonly sessionId: string;
  private readonly onProgress?: (percent: number) => void;
  private readonly authorizationToken?: string;

  private uploadId: string | null = null;
  private chunkSize = 2 * 1024 * 1024;
  private totalChunks = 0;
  /** Index of the next chunk to send (0-based). */
  private nextChunk = 0;
  private pauseRequested = false;
  private cancelRequested = false;
  private activeSub: Subscription | null = null;
  private runPromise: Promise<ResumableUploadResult | null> | null = null;

  status: ResumableUploadStatus = 'idle';
  progress = 0;
  lastError: string | null = null;

  constructor(
    private readonly http: HttpClient,
    args: {
      apiBaseUrl: string;
      sessionId: string;
      file: File;
      onProgress?: (percent: number) => void;
      authorizationToken?: string;
    }
  ) {
    this.apiBaseUrl = args.apiBaseUrl.replace(/\/$/, '');
    this.sessionId = args.sessionId;
    this.file = args.file;
    this.onProgress = args.onProgress;
    this.authorizationToken = args.authorizationToken;
  }

  private get requestOptions(): { headers?: Record<string, string> } {
    return this.authorizationToken
      ? { headers: { Authorization: `Bearer ${this.authorizationToken}` } }
      : {};
  }

  /** Start or resume after Stop. */
  start(): Promise<ResumableUploadResult | null> {
    if (this.runPromise && this.status === 'uploading') {
      return this.runPromise;
    }
    this.pauseRequested = false;
    this.cancelRequested = false;
    this.lastError = null;
    this.status = 'uploading';
    this.runPromise = this.run().finally(() => {
      this.runPromise = null;
    });
    return this.runPromise;
  }

  /** Pause after the current in-flight chunk is aborted; keep server-side progress. */
  stop(): void {
    if (this.status !== 'uploading') return;
    this.pauseRequested = true;
    this.activeSub?.unsubscribe();
    this.activeSub = null;
    this.status = 'paused';
    // Progress stays at last fully received chunk boundary.
    this.emitProgress();
  }

  /** Abort and discard the server-side partial upload. */
  async cancel(): Promise<void> {
    this.cancelRequested = true;
    this.pauseRequested = false;
    this.activeSub?.unsubscribe();
    this.activeSub = null;
    const id = this.uploadId;
    this.uploadId = null;
    this.nextChunk = 0;
    this.progress = 0;
    this.status = 'cancelled';
    this.emitProgress();
    if (id) {
      try {
        await firstValueFrom(
          this.http.delete(`${this.apiBaseUrl}/sessions/${this.sessionId}/upload/${id}`)
        );
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  private emitProgress(): void {
    this.onProgress?.(this.progress);
  }

  private setProgressFromChunks(): void {
    if (!this.file.size) {
      this.progress = 0;
      return;
    }
    const completedBytes = Math.min(this.file.size, this.nextChunk * this.chunkSize);
    this.progress = Math.round((completedBytes / this.file.size) * 100);
    this.emitProgress();
  }

  private async run(): Promise<ResumableUploadResult | null> {
    try {
      if (!this.uploadId) {
        await this.init();
      }

      while (this.nextChunk < this.totalChunks) {
        if (this.cancelRequested) return null;
        if (this.pauseRequested) {
          this.status = 'paused';
          this.setProgressFromChunks();
          return null;
        }

        const index = this.nextChunk;
        await this.putChunk(index);
        if (this.cancelRequested) return null;
        if (this.pauseRequested) {
          // Aborted mid-chunk: do not advance nextChunk — resume retries this index.
          this.status = 'paused';
          this.setProgressFromChunks();
          return null;
        }
        this.nextChunk = index + 1;
        this.setProgressFromChunks();
      }

      const result = await this.complete();
      this.status = 'completed';
      this.progress = 100;
      this.emitProgress();
      this.uploadId = null;
      return result;
    } catch (err) {
      if (this.pauseRequested && !this.cancelRequested) {
        this.status = 'paused';
        this.setProgressFromChunks();
        return null;
      }
      this.status = 'error';
      this.lastError = uploadFailureMessage(err);
      throw new Error(this.lastError);
    }
  }

  private async init(): Promise<void> {
    const body = await firstValueFrom(
      this.http.post<{ upload_id: string; chunk_size: number; total_chunks: number }>(
        `${this.apiBaseUrl}/sessions/${this.sessionId}/upload/init`,
        {
          filename: this.file.name,
          size: this.file.size,
          content_type: this.file.type || 'application/octet-stream',
        },
        this.requestOptions
      )
    );
    this.uploadId = body.upload_id;
    this.chunkSize = body.chunk_size;
    this.totalChunks = body.total_chunks;
    this.nextChunk = 0;
    this.setProgressFromChunks();
  }

  private putChunk(chunkIndex: number): Promise<void> {
    if (!this.uploadId) {
      return Promise.reject(new Error('Upload not initialized'));
    }
    const start = chunkIndex * this.chunkSize;
    const end = Math.min(this.file.size, start + this.chunkSize);
    const blob = this.file.slice(start, end);

    const url =
      `${this.apiBaseUrl}/sessions/${this.sessionId}/upload/chunk` +
      `?upload_id=${encodeURIComponent(this.uploadId)}` +
      `&chunk_index=${chunkIndex}`;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.activeSub = null;
        fn();
      };

      this.activeSub = this.http
        .put(url, blob, {
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Upload-Id': this.uploadId!,
            'X-Chunk-Index': String(chunkIndex),
            ...(this.requestOptions.headers ?? {}),
          },
          reportProgress: true,
          observe: 'events',
        })
        .subscribe({
          next: (event: HttpEvent<unknown>) => {
            if (event.type === HttpEventType.UploadProgress && event.total) {
              const chunkRatio = event.loaded / event.total;
              const base = chunkIndex * this.chunkSize;
              const loaded = base + chunkRatio * (end - start);
              this.progress = Math.min(
                99,
                Math.round((loaded / this.file.size) * 100)
              );
              this.emitProgress();
            } else if (event.type === HttpEventType.Response) {
              settle(() => resolve());
            }
          },
          error: (err) => {
            if (this.pauseRequested || this.cancelRequested) {
              settle(() => resolve());
              return;
            }
            settle(() => reject(err));
          },
          complete: () => {
            // Response path usually settles via next; keep a safety settle.
            settle(() => resolve());
          },
        });

      // If unsubscribe() happens without an error event, still settle.
      const sub = this.activeSub;
      if (sub) {
        const originalUnsubscribe = sub.unsubscribe.bind(sub);
        sub.unsubscribe = () => {
          originalUnsubscribe();
          if (this.pauseRequested || this.cancelRequested) {
            settle(() => resolve());
          }
        };
      }
    });
  }

  private async complete(): Promise<ResumableUploadResult> {
    if (!this.uploadId) {
      throw new Error('Upload not initialized');
    }
    return firstValueFrom(
      this.http.post<ResumableUploadResult>(
        `${this.apiBaseUrl}/sessions/${this.sessionId}/upload/complete`,
        { upload_id: this.uploadId },
        this.requestOptions
      )
    );
  }
}
