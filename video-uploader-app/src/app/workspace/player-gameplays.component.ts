import { ReplayPreparationComponent } from '../shared/replay-preparation.component';
import { CommonModule } from '@angular/common';
import { Component, HostListener, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { AuthService } from '../auth/auth.service';
import { ResumableUploadSession } from '../shared/resumable-upload.service';
import { WorkspaceService } from './workspace.service';
import { StudentGameplaySubmission, WorkspaceCoach } from './workspace.model';

declare global {
  interface FileSystemHandle {
    queryPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
    requestPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<'granted' | 'denied' | 'prompt'>;
  }

  interface FileSystemDirectoryHandle {
    entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  }

  interface Window {
    showDirectoryPicker?: (options?: {
      startIn?: 'videos';
      mode?: 'read';
    }) => Promise<FileSystemDirectoryHandle>;
  }
}

interface GameplayFile {
  file: File;
  relativePath: string;
  gameplayId: string;
}

const GAMEPLAYS_DATABASE = 'vodly_student_gameplays';
const GAMEPLAYS_STORE = 'folders';
const MAX_SUBFOLDER_DEPTH = 2;
const PAGE_SIZE = 20;
const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.mov', '.webm', '.avi'];

function openGameplaysDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser.'));
      return;
    }

    const request = indexedDB.open(GAMEPLAYS_DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(GAMEPLAYS_STORE)) {
        request.result.createObjectStore(GAMEPLAYS_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open local folder storage.'));
  });
}

function folderKey(studentId: string): string {
  return `student-folder:${studentId}`;
}

async function getSavedFolder(studentId: string): Promise<FileSystemDirectoryHandle | null> {
  const database = await openGameplaysDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(GAMEPLAYS_STORE, 'readonly');
    const request = transaction.objectStore(GAMEPLAYS_STORE).get(folderKey(studentId));
    let handle: FileSystemDirectoryHandle | null = null;
    request.onsuccess = () => {
      handle = (request.result as FileSystemDirectoryHandle | undefined) ?? null;
    };
    transaction.oncomplete = () => {
      database.close();
      resolve(handle);
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? request.error ?? new Error('Could not read the saved folder.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not read the saved folder.'));
    };
  });
}

async function saveFolder(studentId: string, handle: FileSystemDirectoryHandle): Promise<void> {
  const database = await openGameplaysDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(GAMEPLAYS_STORE, 'readwrite');
    transaction.objectStore(GAMEPLAYS_STORE).put(handle, folderKey(studentId));
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not save the selected folder.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not save the selected folder.'));
    };
  });
}

async function removeSavedFolder(studentId: string): Promise<void> {
  const database = await openGameplaysDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(GAMEPLAYS_STORE, 'readwrite');
    transaction.objectStore(GAMEPLAYS_STORE).delete(folderKey(studentId));
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onerror = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not clear the saved folder.'));
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error('Could not clear the saved folder.'));
    };
  });
}

function isDirectoryHandle(handle: FileSystemHandle): handle is FileSystemDirectoryHandle {
  return handle.kind === 'directory';
}

function isFileHandle(handle: FileSystemHandle): handle is FileSystemFileHandle {
  return handle.kind === 'file';
}

function exceptionName(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('name' in error)) return null;
  const name = error['name'];
  return typeof name === 'string' ? name : null;
}

function gameplayRequestError(error: unknown): string {
  if (error instanceof HttpErrorResponse) {
    const body = error.error;
    if (body && typeof body === 'object' && typeof body.error === 'string') {
      return body.error;
    }
    if (typeof body === 'string' && body.trim()) return body.trim();
  }
  return error instanceof Error && error.message.trim()
    ? error.message.trim()
    : 'Could not send this gameplay. Please try again.';
}

async function collectVideos(
  directory: FileSystemDirectoryHandle,
  depth: number,
  videos: GameplayFile[],
  parentPath = ''
): Promise<void> {
  for await (const [name, handle] of directory.entries()) {
    const relativePath = parentPath ? `${parentPath}/${name}` : name;
    if (isFileHandle(handle)) {
      if (VIDEO_EXTENSIONS.some((extension) => handle.name.toLowerCase().endsWith(extension))) {
        const file = await handle.getFile();
        const source = `${relativePath}\n${file.size}\n${file.lastModified}`;
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
        const gameplayId = Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, '0')
        ).join('');
        videos.push({ file, relativePath, gameplayId });
      }
    } else if (isDirectoryHandle(handle) && depth < MAX_SUBFOLDER_DEPTH) {
      await collectVideos(handle, depth + 1, videos, relativePath);
    }
  }
}

@Component({
  selector: 'app-player-gameplays',
  standalone: true,
  imports: [CommonModule, ReplayPreparationComponent],
  template: `
    <header class="page-header">
      <div>
        <p class="eyebrow">Student Workspace</p>
        <h1>Gameplays</h1>
        <p class="page-desc">Your files stay on your computer until you choose to send one.</p>
      </div>
    </header>

    <app-replay-preparation (ready)="loadSubmissions()" />

    @if (!supported()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Folder access unavailable</p>
        <p class="empty-desc">Your browser can't open folders. Use Chrome, Edge or Opera.</p>
      </section>
    } @else if (initializing()) {
      <p class="status-line">Checking saved folder…</p>
    } @else if (!directory()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Choose your gameplay folder</p>
        <p class="empty-desc">Choose the folder where your recorder saves gameplays</p>
        @if (error()) {
          <p class="error-line" role="alert">{{ error() }}</p>
        }
        @if (storageWarning()) {
          <p class="error-line" role="alert">{{ storageWarning() }}</p>
        }
        @if (submissionHistoryError()) {
          <p class="error-line" role="alert">{{ submissionHistoryError() }}</p>
        }
        <button type="button" class="cta-button" (click)="chooseFolder()" [disabled]="loading()">
          {{ loading() ? 'Opening folder…' : 'Choose folder' }}
        </button>
      </section>
    } @else {
      <section class="folder-panel hud-frame">
        <div class="folder-heading">
          <div class="folder-title">
            <p class="eyebrow">Saved folder</p>
            <h2>{{ directory()?.name }}</h2>
          </div>
          <div class="folder-actions">
            <button type="button" class="ghost-button" (click)="refresh()" [disabled]="loading()">
              Refresh
            </button>
            <button type="button" class="ghost-button" (click)="changeFolder()" [disabled]="loading()">
              Change folder
            </button>
          </div>
        </div>

        @if (needsPermission()) {
          <div class="permission-panel">
            <p class="empty-desc">Reconnect to view videos in this folder.</p>
            <button type="button" class="cta-button" (click)="reconnectFolder()" [disabled]="loading()">
              {{ loading() ? 'Reconnecting…' : 'Reconnect folder' }}
            </button>
          </div>
        }

        @if (error()) {
          <p class="error-line" role="alert">{{ error() }}</p>
        }
        @if (storageWarning()) {
          <p class="error-line" role="alert">{{ storageWarning() }}</p>
        }
        @if (submissionHistoryError()) {
          <p class="error-line" role="alert">{{ submissionHistoryError() }}</p>
        }
        @if (loading()) {
          <p class="status-line">Scanning for videos…</p>
        } @else if (!needsPermission() && videos().length === 0) {
          <p class="empty-hint">No videos found in this folder.</p>
        } @else if (!needsPermission()) {
          <ul class="video-list">
            @for (item of visibleVideos(); track item.file) {
              <li class="video-row">
                <div class="video-info">
                  <p class="video-name" [attr.title]="item.file.name">{{ item.file.name }}</p>
                  <p class="video-meta">
                    {{ formatSize(item.file.size) }} <span aria-hidden="true">·</span>
                    {{ formatDate(item.file.lastModified) }}
                  </p>
                  @if (sentCoachNames(item).length) {
                    <p class="submission-meta">
                      Sent to: {{ sentCoachNames(item).join(', ') }}
                    </p>
                  }
                </div>
                <div class="row-actions">
                  <button type="button" class="ghost-button" (click)="preview(item.file)">Preview</button>
                  <button
                    type="button"
                    class="ghost-button send-button"
                    [disabled]="submissionsLoading() || !!submissionHistoryError()"
                    (click)="openSend(item)"
                  >
                    Send
                  </button>
                </div>
              </li>
            }
          </ul>
          @if (visibleVideos().length < videos().length) {
            <button type="button" class="load-more" (click)="loadMore()">Load more</button>
          }
        }
      </section>
    }

    @if (previewFile(); as file) {
      <div class="modal-backdrop" (click)="closePreview()">
        <section
          class="preview-modal hud-frame"
          role="dialog"
          aria-modal="true"
          [attr.aria-label]="'Preview ' + file.name"
          (click)="$event.stopPropagation()"
        >
          <div class="modal-heading">
            <h2 [attr.title]="file.name">{{ file.name }}</h2>
            <button
              type="button"
              class="close-button"
              aria-label="Close preview"
              (click)="closePreview()"
            >
              ×
            </button>
          </div>
          <video class="preview-video" controls playsinline [src]="previewUrl()"></video>
        </section>
      </div>
    }

    @if (sendFile(); as item) {
      <div class="modal-backdrop" (click)="closeSend()">
        <section
          class="send-modal hud-frame"
          role="dialog"
          aria-modal="true"
          aria-label="Send gameplay to a coach"
          (click)="$event.stopPropagation()"
        >
          <div class="modal-heading">
            <h2>Send gameplay</h2>
            <button
              type="button"
              class="close-button"
              aria-label="Close send dialog"
              [disabled]="sendBusy()"
              (click)="closeSend()"
            >
              ×
            </button>
          </div>

          @if (sendComplete()) {
            <p class="send-success" role="status">
              {{ item.file.name }} was sent to {{ selectedCoachNames() }}.
            </p>
            <div class="modal-actions">
              <button type="button" class="cta-button" (click)="closeSend()">Done</button>
            </div>
          } @else if (sendStage() === 'choose') {
            <p class="send-intro" [attr.title]="item.file.name">{{ item.file.name }}</p>
            <p class="send-hint">Choose one or more connected coaches to receive this gameplay.</p>

            @if (coachesLoading()) {
              <p class="status-line">Loading connected coaches…</p>
            } @else if (connectedCoaches().length === 0) {
              <p class="empty-hint">No connected coaches yet. Connect with a coach before sending gameplay.</p>
            } @else {
              <div class="coach-list" role="group" aria-label="Connected coaches">
                @for (coach of connectedCoaches(); track coach.coachId) {
                  <button
                    type="button"
                    class="coach-option"
                    [class.selected]="isCoachSelected(coach)"
                    [class.already-sent]="isAlreadySent(item, coach)"
                    [disabled]="isAlreadySent(item, coach)"
                    [attr.aria-pressed]="isCoachSelected(coach)"
                    (click)="toggleCoach(coach)"
                  >
                    <span class="coach-avatar" aria-hidden="true">{{ initials(coach.displayName) }}</span>
                    <span class="coach-name">{{ coach.displayName }}</span>
                    @if (isAlreadySent(item, coach)) {
                      <span class="sent-label">Sent</span>
                    }
                  </button>
                }
              </div>
            }

            @if (sendError()) {
              <p class="error-line" role="alert">{{ sendError() }}</p>
            }
            <div class="modal-actions">
              <button type="button" class="ghost-button" (click)="closeSend()">Cancel</button>
              <button
                type="button"
                class="cta-button"
                [disabled]="selectedCoaches().length === 0 || coachesLoading()"
                (click)="continueSend()"
              >
                Continue
              </button>
            </div>
          } @else {
            <p class="send-confirmation">
              Send <strong>{{ item.file.name }}</strong> to
              <strong>{{ selectedCoachNames() }}</strong>?
            </p>
            @if (sendBusy()) {
              @if (preparingVideo()) {
                <p class="status-line">Reading video metadata…</p>
              } @else {
                <p class="status-line">Uploading gameplay… {{ sendProgress() }}%</p>
                <div class="progress-track" role="progressbar" [attr.aria-valuenow]="sendProgress()" aria-valuemin="0" aria-valuemax="100">
                  <span [style.width.%]="sendProgress()"></span>
                </div>
              }
            }
            @if (sendError()) {
              <p class="error-line" role="alert">{{ sendError() }}</p>
            }
            <div class="modal-actions">
              <button
                type="button"
                class="ghost-button"
                [disabled]="sendBusy()"
                (click)="sendStage.set('choose')"
              >
                Back
              </button>
              @if (sendBusy() && !preparingVideo()) {
                <button type="button" class="ghost-button" (click)="cancelUpload()">Cancel upload</button>
              }
              <button
                type="button"
                class="cta-button"
                [disabled]="sendBusy() || selectedCoaches().length === 0"
                (click)="confirmSend(item)"
              >
                {{ sendBusy() ? 'Sending…' : 'Send gameplay' }}
              </button>
            </div>
          }
        </section>
      </div>
    }
  `,
  styles: `
    :host { display: block; min-width: 0; }
    .page-header { margin-bottom: 1.15rem; }
    .eyebrow {
      margin: 0 0 0.35rem;
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 0.68rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1, h2, p { min-width: 0; }
    h1 {
      margin: 0;
      font-family: var(--font-heading);
      font-size: clamp(1.45rem, 3vw, 2rem);
      text-transform: uppercase;
    }
    .page-desc, .empty-desc {
      margin: 0.55rem 0 0;
      color: var(--text-secondary);
      font-family: var(--font-body);
      line-height: 1.45;
    }
    .empty-panel, .folder-panel {
      position: relative;
      max-width: 100%;
      margin-bottom: 0.85rem;
      padding: 1.15rem;
      overflow: hidden;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
    }
    .empty-title {
      margin: 0;
      font-family: var(--font-heading);
      font-size: 1.2rem;
      font-weight: 700;
    }
    .empty-desc { max-width: 60ch; margin-bottom: 1.1rem; }
    .cta-button, .ghost-button, .load-more {
      display: inline-flex;
      min-height: 2.25rem;
      align-items: center;
      justify-content: center;
      padding: 0.45rem 0.8rem;
      font-family: var(--font-heading);
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .cta-button {
      color: var(--bg-primary);
      background: var(--text-primary);
      border: 1px solid var(--text-primary);
    }
    .ghost-button, .load-more {
      color: var(--text-primary);
      background: transparent;
      border: 1px solid var(--border-subtle);
    }
    .ghost-button:hover:not(:disabled), .load-more:hover {
      border-color: var(--border-strong);
      background: rgba(255, 255, 255, 0.04);
    }
    button:disabled { cursor: default; opacity: 0.52; }
    .folder-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-bottom: 1rem;
    }
    .folder-title h2 {
      margin: 0;
      overflow: hidden;
      font-family: var(--font-heading);
      font-size: 1.1rem;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .folder-actions, .row-actions {
      display: flex;
      flex: 0 0 auto;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .permission-panel {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.75rem;
      margin: 0.5rem 0 1rem;
    }
    .permission-panel .empty-desc { margin: 0; }
    .status-line, .empty-hint {
      margin: 0.8rem 0 0;
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 0.78rem;
      letter-spacing: 0.04em;
    }
    .empty-hint { padding-top: 0.8rem; border-top: 1px solid var(--border-subtle); }
    .error-line {
      margin: 0.8rem 0;
      color: var(--accent-primary, #dc2626);
      font-family: var(--font-body);
      font-size: 0.88rem;
    }
    .video-list {
      margin: 0;
      padding: 0;
      list-style: none;
      border-top: 1px solid var(--border-subtle);
    }
    .video-row {
      display: flex;
      min-width: 0;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      padding: 0.85rem 0;
      border-bottom: 1px solid var(--border-subtle);
    }
    .video-info { min-width: 0; }
    .video-name {
      margin: 0;
      overflow: hidden;
      color: var(--text-primary);
      font-family: var(--font-body);
      font-size: 0.92rem;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .video-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin: 0.25rem 0 0;
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 0.68rem;
    }
    .submission-meta {
      margin: 0.3rem 0 0;
      color: var(--text-secondary);
      font-family: var(--font-body);
      font-size: 0.76rem;
    }
    .load-more { margin-top: 0.9rem; }
    .modal-backdrop {
      position: fixed;
      z-index: 1000;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 1rem;
      background: rgba(0, 0, 0, 0.78);
    }
    .preview-modal, .send-modal {
      width: min(100%, 62rem);
      max-height: 90vh;
      overflow: auto;
      padding: 1rem;
      background: var(--bg-surface);
      border: 1px solid var(--border-strong);
      box-shadow: 0 18px 60px rgba(0, 0, 0, 0.55);
    }
    .send-modal { width: min(100%, 34rem); }
    .modal-heading {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      margin-bottom: 0.8rem;
    }
    .modal-heading h2 {
      margin: 0;
      overflow: hidden;
      font-family: var(--font-heading);
      font-size: 1rem;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .close-button {
      flex: 0 0 auto;
      width: 2rem;
      height: 2rem;
      color: var(--text-primary);
      background: transparent;
      border: 1px solid var(--border-subtle);
      font-size: 1.4rem;
      cursor: pointer;
    }
    .preview-video {
      display: block;
      width: 100%;
      max-height: calc(90vh - 5rem);
      background: #000;
    }
    .send-intro, .send-confirmation, .send-hint {
      margin: 0.35rem 0 0;
      color: var(--text-secondary);
      font-family: var(--font-body);
      line-height: 1.45;
    }
    .send-intro {
      overflow: hidden;
      color: var(--text-primary);
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .send-confirmation { color: var(--text-primary); }
    .send-confirmation strong { overflow-wrap: anywhere; }
    .coach-list {
      display: grid;
      gap: 0.45rem;
      max-height: 16rem;
      margin-top: 0.9rem;
      overflow: auto;
    }
    .coach-option {
      display: flex;
      min-width: 0;
      align-items: center;
      gap: 0.7rem;
      padding: 0.55rem 0.65rem;
      color: var(--text-primary);
      text-align: left;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid var(--border-subtle);
      cursor: pointer;
    }
    .coach-option:hover:not(:disabled), .coach-option.selected {
      border-color: var(--border-strong);
      background: rgba(255, 255, 255, 0.07);
    }
    .coach-option:disabled { cursor: default; opacity: 0.58; }
    .coach-avatar {
      display: grid;
      flex: 0 0 2rem;
      width: 2rem;
      height: 2rem;
      place-items: center;
      color: var(--text-primary);
      background: var(--bg-primary);
      border: 1px solid var(--border-subtle);
      border-radius: 50%;
      font-family: var(--font-heading);
      font-size: 0.75rem;
    }
    .coach-name {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sent-label {
      flex: 0 0 auto;
      margin-left: auto;
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 0.68rem;
      text-transform: uppercase;
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0.55rem;
      margin-top: 1rem;
    }
    .send-success {
      margin: 0;
      color: var(--text-primary);
      font-family: var(--font-body);
      line-height: 1.5;
    }
    .progress-track {
      height: 0.3rem;
      margin-top: 0.45rem;
      overflow: hidden;
      background: rgba(255, 255, 255, 0.1);
      border-radius: 99px;
    }
    .progress-track span {
      display: block;
      height: 100%;
      background: var(--accent-primary, #dc2626);
      transition: width 120ms linear;
    }
    @media (max-width: 600px) {
      .folder-heading { align-items: flex-start; flex-direction: column; }
      .folder-actions { width: 100%; }
      .folder-actions .ghost-button { flex: 1 1 auto; }
      .video-row { align-items: flex-start; flex-direction: column; gap: 0.65rem; }
      .row-actions { width: 100%; }
      .row-actions .ghost-button { flex: 1 1 auto; }
      .permission-panel { align-items: flex-start; flex-direction: column; }
    }
  `,
})
export class PlayerGameplaysComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private readonly studentId = this.auth.user()?.id ?? null;
  private uploadSession: ResumableUploadSession | null = null;

  readonly supported = signal(
    typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'
  );
  readonly initializing = signal(true);
  readonly loading = signal(false);
  readonly directory = signal<FileSystemDirectoryHandle | null>(null);
  readonly needsPermission = signal(false);
  readonly videos = signal<GameplayFile[]>([]);
  readonly visibleCount = signal(PAGE_SIZE);
  readonly error = signal<string | null>(null);
  readonly storageWarning = signal<string | null>(null);
  readonly previewFile = signal<File | null>(null);
  readonly previewUrl = signal<string | null>(null);
  readonly submissions = signal<StudentGameplaySubmission[]>([]);
  readonly submissionsLoading = signal(true);
  readonly submissionHistoryError = signal<string | null>(null);
  readonly sendFile = signal<GameplayFile | null>(null);
  readonly connectedCoaches = signal<WorkspaceCoach[]>([]);
  readonly selectedCoaches = signal<WorkspaceCoach[]>([]);
  readonly coachesLoading = signal(false);
  readonly sendBusy = signal(false);
  readonly preparingVideo = signal(false);
  readonly sendProgress = signal(0);
  readonly sendComplete = signal(false);
  readonly sendError = signal<string | null>(null);
  readonly sendStage = signal<'choose' | 'confirm'>('choose');

  visibleVideos(): GameplayFile[] {
    return this.videos().slice(0, this.visibleCount());
  }

  ngOnInit(): void {
    if (!this.supported() || !this.studentId) {
      this.initializing.set(false);
      if (this.supported()) this.error.set('You must be signed in as a student.');
      return;
    }
    void this.restoreFolder();
    void this.loadSubmissions();
  }

  ngOnDestroy(): void {
    this.revokePreviewUrl();
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closePreview();
    this.closeSend();
  }

  async chooseFolder(): Promise<void> {
    if (!this.supported() || !this.studentId || this.loading()) return;
    this.error.set(null);
    this.storageWarning.set(null);
    this.loading.set(true);

    try {
      const handle = await window.showDirectoryPicker!({ startIn: 'videos', mode: 'read' });
      try {
        await saveFolder(this.studentId, handle);
      } catch (error) {
        console.error('[gameplays] failed to save folder handle', error);
        this.error.set("Couldn't remember this folder on this device. Check browser storage and try again.");
        return;
      }
      this.directory.set(handle);
      this.needsPermission.set(false);
      await this.scanFolder(handle);
    } catch (error) {
      if (exceptionName(error) !== 'AbortError') await this.handleFolderError(error);
    } finally {
      this.loading.set(false);
    }
  }

  async reconnectFolder(): Promise<void> {
    const handle = this.directory();
    if (!handle || this.loading()) return;
    this.error.set(null);
    this.storageWarning.set(null);
    this.loading.set(true);
    try {
      const permission = await handle.requestPermission({ mode: 'read' });
      if (permission !== 'granted') {
        this.needsPermission.set(true);
        this.error.set('Folder access was not granted. Try reconnecting or choose another folder.');
        return;
      }
      await this.scanFolder(handle);
    } catch (error) {
      await this.handleFolderError(error);
    } finally {
      this.loading.set(false);
    }
  }

  async refresh(): Promise<void> {
    const handle = this.directory();
    if (!handle || this.loading()) return;
    this.error.set(null);
    this.storageWarning.set(null);
    this.loading.set(true);
    try {
      const permission = await handle.queryPermission({ mode: 'read' });
      if (permission !== 'granted') {
        this.needsPermission.set(true);
        this.videos.set([]);
        return;
      }
      await this.scanFolder(handle);
    } catch (error) {
      await this.handleFolderError(error);
    } finally {
      this.loading.set(false);
    }
  }

  async changeFolder(): Promise<void> {
    if (!this.studentId || this.loading()) return;
    this.error.set(null);
    this.storageWarning.set(null);
    try {
      await removeSavedFolder(this.studentId);
      this.resetFolderState();
    } catch (error) {
      console.error('[gameplays] failed to clear saved folder', error);
      this.error.set("Couldn't clear the saved folder from this device. Please try again.");
    }
  }

  loadMore(): void {
    this.visibleCount.update((count) => count + PAGE_SIZE);
  }

  preview(file: File): void {
    this.revokePreviewUrl();
    this.previewUrl.set(URL.createObjectURL(file));
    this.previewFile.set(file);
  }

  closePreview(): void {
    this.previewFile.set(null);
    this.revokePreviewUrl();
  }

  sentCoachNames(item: GameplayFile): string[] {
    return this.submissions()
      .filter((submission) => submission.gameplayId === item.gameplayId)
      .map((submission) => submission.coachName);
  }

  isAlreadySent(item: GameplayFile, coach: WorkspaceCoach): boolean {
    return this.submissions().some(
      (submission) =>
        submission.gameplayId === item.gameplayId && submission.coachId === coach.coachId
    );
  }

  initials(name: string): string {
    return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('').toUpperCase();
  }

  async openSend(item: GameplayFile): Promise<void> {
    if (!this.studentId || this.sendBusy()) return;
    this.sendFile.set(item);
    this.connectedCoaches.set([]);
    this.selectedCoaches.set([]);
    this.sendStage.set('choose');
    this.sendComplete.set(false);
    this.sendError.set(null);
    this.sendProgress.set(0);
    this.coachesLoading.set(true);
    try {
      this.connectedCoaches.set(await this.workspace.listCoaches(this.studentId));
    } catch (error) {
      console.error('[gameplays] failed to load connected coaches', error);
      this.sendError.set('Could not load your connected coaches. Please try again.');
    } finally {
      this.coachesLoading.set(false);
    }
  }

  isCoachSelected(coach: WorkspaceCoach): boolean {
    return this.selectedCoaches().some((selected) => selected.coachId === coach.coachId);
  }

  selectedCoachNames(): string {
    return this.selectedCoaches().map((coach) => coach.displayName).join(', ');
  }

  toggleCoach(coach: WorkspaceCoach): void {
    const item = this.sendFile();
    if (!item || this.isAlreadySent(item, coach)) return;
    this.selectedCoaches.update((selected) => this.isCoachSelected(coach)
      ? selected.filter((entry) => entry.coachId !== coach.coachId)
      : [...selected, coach]);
    this.sendError.set(null);
  }

  continueSend(): void {
    if (!this.selectedCoaches().length || this.coachesLoading()) return;
    this.sendError.set(null);
    this.sendStage.set('confirm');
  }

  closeSend(): void {
    if (this.sendBusy()) return;
    this.sendFile.set(null);
    this.selectedCoaches.set([]);
    this.sendError.set(null);
    this.sendComplete.set(false);
    this.uploadSession = null;
  }

  async confirmSend(item: GameplayFile): Promise<void> {
    const coaches = this.selectedCoaches();
    if (!coaches.length || this.sendBusy()) return;

    this.sendBusy.set(true);
    this.sendError.set(null);
    this.sendProgress.set(0);
    try {
      let results: Array<{ submission_id?: string; submitted_at?: string; coachId: string }>;
      if (this.submissions().some((submission) => submission.gameplayId === item.gameplayId)) {
        results = await Promise.all(coaches.map(async (coach) => ({
          ...await this.workspace.linkExistingGameplaySubmission(coach.coachId, item.gameplayId),
          coachId: coach.coachId,
        })));
      } else {
        this.preparingVideo.set(true);
        const durationSeconds = await this.readVideoDuration(item.file);
        this.preparingVideo.set(false);
        const pendingKey = this.pendingUploadStorageKey(item, coaches);
        const uploadRef = sessionStorage.getItem(pendingKey) ?? crypto.randomUUID().replace(/-/g, '');
        sessionStorage.setItem(pendingKey, uploadRef);
        this.uploadSession = await this.workspace.createGameplaySubmissionUpload({
          uploadRef,
          coachIds: coaches.map((coach) => coach.coachId),
          gameplayId: item.gameplayId,
          relativePath: item.relativePath,
          file: item.file,
          lastModified: item.file.lastModified,
          durationSeconds,
          onProgress: (progress) => this.sendProgress.set(progress),
        });
        const uploaded = await this.uploadSession.start();
        if (!uploaded) throw new Error('The gameplay upload was interrupted.');
        sessionStorage.removeItem(pendingKey);
        if (!uploaded) throw new Error('The gameplay upload was interrupted.');
        results = (uploaded.submissions ?? [{ submission_id: uploaded.submission_id, submitted_at: uploaded.submitted_at }])
          .map((result, index) => ({ ...result, coachId: coaches[index]?.coachId ?? coaches[0].coachId }));
      }

      if (results.some((result) => !result.submission_id || !result.submitted_at)) {
        throw new Error('The server did not confirm the gameplay submission.');
      }
      this.submissions.update((current) => [
        ...results.map((result) => ({
          submissionId: result.submission_id!,
          coachId: result.coachId,
          coachName: coaches.find((coach) => coach.coachId === result.coachId)?.displayName ?? 'Coach',
          gameplayId: item.gameplayId,
          filename: item.file.name,
          submittedAt: result.submitted_at!,
        })),
        ...current.filter((submission) => !results.some((result) =>
          result.coachId === submission.coachId && submission.gameplayId === item.gameplayId)),
      ]);
      this.sendProgress.set(100);
      this.sendComplete.set(true);
      void this.loadSubmissions();
    } catch (error) {
      console.error('[gameplays] gameplay submission failed', error);
      this.sendError.set(gameplayRequestError(error));
      void this.loadSubmissions();
    } finally {
      this.preparingVideo.set(false);
      this.sendBusy.set(false);
      this.uploadSession = null;
    }
  }

  private pendingUploadStorageKey(item: GameplayFile, coaches: WorkspaceCoach[]): string {
    const coachKey = coaches.map((coach) => coach.coachId).sort().join(',');
    return `vodly-gameplay-r2:${this.studentId}:${item.gameplayId}:${coachKey}`;
  }

  async cancelUpload(): Promise<void> {
    const upload = this.uploadSession;
    const item = this.sendFile();
    const coaches = this.selectedCoaches();
    if (!upload || !item) return;
    try {
      await upload.cancel();
      sessionStorage.removeItem(this.pendingUploadStorageKey(item, coaches));
      this.sendError.set('Upload cancelled. Your local video was not changed.');
      this.sendStage.set('choose');
    } catch (error) {
      this.sendError.set(gameplayRequestError(error));
    }
  }

  formatSize(bytes: number): string {
    const gigabyte = 1024 ** 3;
    return bytes >= gigabyte
      ? `${(bytes / gigabyte).toFixed(2)} GB`
      : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  formatDate(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  formatDuration(seconds: number | null): string {
    if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return 'Duration unavailable';
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const remainingSeconds = total % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`
      : `${minutes}:${String(remainingSeconds).padStart(2, '0')}`;
  }

  async loadSubmissions(): Promise<void> {
    if (!this.studentId) return;
    this.submissionsLoading.set(true);
    this.submissionHistoryError.set(null);
    try {
      this.submissions.set(await this.workspace.listStudentGameplaySubmissions(this.studentId));
    } catch (error) {
      console.error('[gameplays] failed to load submission history', error);
      this.submissionHistoryError.set('Could not load gameplay submission history. Refresh the page to try again.');
    } finally {
      this.submissionsLoading.set(false);
    }
  }

  private readVideoDuration(file: File): Promise<number | null> {
    return new Promise((resolve) => {
      const video = document.createElement('video');
      const url = URL.createObjectURL(file);
      let settled = false;
      const finish = (duration: number | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
        resolve(duration);
      };
      const timeout = window.setTimeout(() => finish(null), 12_000);
      video.preload = 'metadata';
      video.onloadedmetadata = () => {
        finish(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
      };
      video.onerror = () => finish(null);
      video.src = url;
      video.load();
    });
  }

  private async restoreFolder(): Promise<void> {
    try {
      const handle = await getSavedFolder(this.studentId!);
      if (!handle) return;
      this.directory.set(handle);
      const permission = await handle.queryPermission({ mode: 'read' });
      if (permission === 'granted') {
        await this.scanFolder(handle);
      } else {
        this.needsPermission.set(true);
      }
    } catch (error) {
      await this.handleFolderError(error);
    } finally {
      this.initializing.set(false);
    }
  }

  private async scanFolder(handle: FileSystemDirectoryHandle): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const files: GameplayFile[] = [];
      await collectVideos(handle, 0, files);
      files.sort((a, b) => b.file.lastModified - a.file.lastModified);
      this.videos.set(files);
      this.visibleCount.set(PAGE_SIZE);
      this.needsPermission.set(false);
    } catch (error) {
      await this.handleFolderError(error);
    } finally {
      this.loading.set(false);
    }
  }

  private async handleFolderError(error: unknown): Promise<void> {
    const name = exceptionName(error);
    if (name === 'AbortError') return;
    if (name === 'NotFoundError') {
      this.resetFolderState();
      this.error.set("We can't find that folder. Choose it again.");
      if (this.studentId) {
        try {
          await removeSavedFolder(this.studentId);
        } catch (storageError) {
          console.error('[gameplays] failed to clear missing folder handle', storageError);
          this.storageWarning.set('The saved folder could not be cleared from this device.');
        }
      }
      return;
    }
    if (name === 'NotAllowedError') {
      this.needsPermission.set(true);
      this.error.set("This folder can't be opened. Pick a subfolder.");
      return;
    }
    console.error('[gameplays] folder access failed', error);
    this.error.set('Could not open this folder. Refresh or choose another folder.');
  }

  private resetFolderState(): void {
    this.closePreview();
    this.directory.set(null);
    this.needsPermission.set(false);
    this.videos.set([]);
    this.visibleCount.set(PAGE_SIZE);
  }

  private revokePreviewUrl(): void {
    const url = this.previewUrl();
    if (url) URL.revokeObjectURL(url);
    this.previewUrl.set(null);
  }
}
