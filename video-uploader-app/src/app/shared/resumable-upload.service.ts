import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpEvent, HttpEventType } from '@angular/common/http';
import { firstValueFrom, Subscription } from 'rxjs';

export type ResumableUploadStatus = 'idle' | 'uploading' | 'paused' | 'completed' | 'cancelled' | 'error';

export interface ResumableUploadResult {
  filename: string;
  url: string;
  video_url: string;
  submission_id?: string;
  submitted_at?: string;
  storage_provider?: 'cloudflare_r2';
  session_type?: string;
  submissions?: Array<{ submission_id: string; submitted_at: string }>;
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
    resourcePath?: string;
    initBody?: Record<string, unknown>;
    directMultipart?: boolean;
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
  private readonly resourcePath: string;
  private readonly initBody: Record<string, unknown>;
  private readonly directMultipart: boolean;

  private uploadId: string | null = null;
  private chunkSize = 2 * 1024 * 1024;
  private totalChunks = 0;
  /** Index of the next chunk to send (0-based). */
  private nextChunk = 0;
  private pauseRequested = false;
  private cancelRequested = false;
  private activeSub: Subscription | null = null;
  private readonly activePartSubscriptions = new Set<Subscription>();
  private readonly activePartCancellations = new Set<() => void>();
  private readonly completedParts = new Map<number, string>();
  private readonly partProgress = new Map<number, number>();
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
      resourcePath?: string;
      initBody?: Record<string, unknown>;
      directMultipart?: boolean;
    }
  ) {
    this.apiBaseUrl = args.apiBaseUrl.replace(/\/$/, '');
    this.sessionId = args.sessionId;
    this.file = args.file;
    this.onProgress = args.onProgress;
    this.authorizationToken = args.authorizationToken;
    this.resourcePath = args.resourcePath?.replace(/\/$/, '') ?? `/sessions/${this.sessionId}`;
    this.initBody = args.initBody ?? {};
    this.directMultipart = args.directMultipart ?? false;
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
    for (const sub of this.activePartSubscriptions) sub.unsubscribe();
    this.activePartSubscriptions.clear();
    for (const cancel of this.activePartCancellations) cancel();
    this.activePartCancellations.clear();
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
    for (const sub of this.activePartSubscriptions) sub.unsubscribe();
    this.activePartSubscriptions.clear();
    for (const cancel of this.activePartCancellations) cancel();
    this.activePartCancellations.clear();
    const id = this.uploadId;
    this.nextChunk = 0;
    this.progress = 0;
    this.status = 'cancelled';
    this.emitProgress();
    if (id) {
      try {
        await firstValueFrom(
          this.http.delete(`${this.apiBaseUrl}${this.resourcePath}/upload/${id}`, this.requestOptions)
        );
        this.uploadId = null;
      } catch (err) {
        this.status = 'error';
        this.lastError = uploadFailureMessage(err);
        if (this.directMultipart) {
          throw new Error(`Could not cancel the R2 upload. ${this.lastError}`);
        }
      }
    } else {
      this.uploadId = null;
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

      if (this.directMultipart) {
        return await this.runMultipart();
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
        `${this.apiBaseUrl}${this.resourcePath}/upload/init`,
        {
          ...this.initBody,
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

  private async runMultipart(): Promise<ResumableUploadResult | null> {
    if (!this.uploadId) throw new Error('Upload not initialized');

    const partsResponse = await firstValueFrom(
      this.http.get<{ parts: Array<{ part_number: number; etag: string; size: number }>; object_ready?: boolean }>(
        `${this.apiBaseUrl}${this.resourcePath}/upload/${encodeURIComponent(this.uploadId)}/parts`,
        this.requestOptions
      )
    );
    if (partsResponse.object_ready) {
      const result = await this.complete();
      this.status = 'completed';
      this.progress = 100;
      this.emitProgress();
      this.uploadId = null;
      return result;
    }
    this.completedParts.clear();
    for (const part of partsResponse.parts) {
      this.completedParts.set(part.part_number, part.etag);
    }

    let nextPart = 1;
    const worker = async (): Promise<void> => {
      while (!this.pauseRequested && !this.cancelRequested) {
        const partNumber = nextPart++;
        if (partNumber > this.totalChunks) return;
        if (this.completedParts.has(partNumber)) continue;
        const etag = await this.uploadPartWithRetry(partNumber);
        if (!etag || this.pauseRequested || this.cancelRequested) return;
        this.completedParts.set(partNumber, etag);
        this.partProgress.delete(partNumber);
        this.emitMultipartProgress();
      }
    };

    await Promise.all([worker(), worker(), worker()]);
    if (this.cancelRequested) return null;
    if (this.pauseRequested) {
      this.status = 'paused';
      return null;
    }
    if (this.completedParts.size !== this.totalChunks) {
      throw new Error('Some video parts were not uploaded. Resume to retry.');
    }

    const result = await this.complete();
    this.status = 'completed';
    this.progress = 100;
    this.emitProgress();
    this.uploadId = null;
    return result;
  }

  private async uploadPartWithRetry(partNumber: number): Promise<string | null> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.pauseRequested || this.cancelRequested) return null;
      try {
        const signed = await firstValueFrom(
          this.http.post<{ url: string }>(
            `${this.apiBaseUrl}${this.resourcePath}/upload/sign-part`,
            { upload_id: this.uploadId, part_number: partNumber },
            this.requestOptions
          )
        );
        const etag = await this.putPart(signed.url, partNumber);
        if (etag) return etag;
      } catch (err) {
        if (this.pauseRequested || this.cancelRequested) return null;
        lastError = err;
      }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
    }
    const detail = uploadFailureMessage(lastError);
    throw new Error(`Part ${partNumber} failed after 3 attempts. ${detail}`);
  }

  private putPart(url: string, partNumber: number): Promise<string | null> {
    if (this.pauseRequested || this.cancelRequested) return Promise.resolve(null);
    const start = (partNumber - 1) * this.chunkSize;
    const end = Math.min(this.file.size, start + this.chunkSize);
    const blob = this.file.slice(start, end);

    return new Promise<string | null>((resolve, reject) => {
      let settled = false;
      let subscription: Subscription | null = null;
      let cancelPart: (() => void) | null = null;
      const settle = (value: string | null, error?: unknown) => {
        if (settled) return;
        settled = true;
        if (subscription) this.activePartSubscriptions.delete(subscription);
        if (cancelPart) this.activePartCancellations.delete(cancelPart);
        this.partProgress.delete(partNumber);
        if (error !== undefined) reject(error);
        else resolve(value);
      };

      subscription = this.http.put(url, blob, {
        headers: { 'Content-Type': 'application/octet-stream' },
        reportProgress: true,
        observe: 'events',
        responseType: 'text',
      }).subscribe({
        next: (event: HttpEvent<string>) => {
          if (event.type === HttpEventType.UploadProgress) {
            this.partProgress.set(partNumber, Math.min(event.loaded, end - start));
            this.emitMultipartProgress();
          } else if (event.type === HttpEventType.Response) {
            const etag = event.headers.get('ETag');
            if (!etag) {
              settle(null, new Error('R2 did not return an ETag for the uploaded part.'));
            } else {
              settle(etag);
            }
          }
        },
        error: (err) => settle(null, err),
        complete: () => {
          if (!settled) settle(null, new Error('R2 did not acknowledge the uploaded part.'));
        },
      });
      this.activePartSubscriptions.add(subscription);
      cancelPart = () => {
        subscription?.unsubscribe();
        settle(null);
      };
      this.activePartCancellations.add(cancelPart);
    });
  }

  private emitMultipartProgress(): void {
    const completeBytes = Array.from(this.completedParts.keys()).reduce((sum, partNumber) => {
      const start = (partNumber - 1) * this.chunkSize;
      return sum + Math.min(this.chunkSize, this.file.size - start);
    }, 0);
    const activeBytes = Array.from(this.partProgress.values()).reduce((sum, value) => sum + value, 0);
    this.progress = this.file.size
      ? Math.min(99, Math.round(((completeBytes + activeBytes) / this.file.size) * 100))
      : 0;
    this.emitProgress();
  }

  private putChunk(chunkIndex: number): Promise<void> {
    if (!this.uploadId) {
      return Promise.reject(new Error('Upload not initialized'));
    }
    const start = chunkIndex * this.chunkSize;
    const end = Math.min(this.file.size, start + this.chunkSize);
    const blob = this.file.slice(start, end);

    const url =
      `${this.apiBaseUrl}${this.resourcePath}/upload/chunk` +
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
        `${this.apiBaseUrl}${this.resourcePath}/upload/complete`,
        { upload_id: this.uploadId },
        this.requestOptions
      )
    );
  }
}
