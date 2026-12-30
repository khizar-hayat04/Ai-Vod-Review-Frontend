import { CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { Component, EventEmitter, Input, OnDestroy, OnInit, Output, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import { AuthService } from '../auth/auth.service';
import { WorkspaceService } from '../workspace/workspace.service';
import { WorkspaceCoach } from '../workspace/workspace.model';

interface Metrics { percent?: number; speed?: number; eta?: number }
interface ReplayJob {
  id: string; filename: string; status: string; source_size: number; error?: string;
  chunk_size: number; progress: Metrics;
  roster?: Array<{ id: number; champion: string; name: string; team: string }>;
  chosen_player?: number;
}

export interface ReplayPreparation {
  game: 'league' | 'other';
  preparing: boolean;
  ready: boolean;
  state: string;
  job: ReplayJob | null;
}

@Component({
  selector: 'app-replay-preparation',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (coach || !sessionId) {
      <label>Game
        <select [value]="game()" (change)="selectGame($event)" [disabled]="busy() || !!job() && !!sessionId">
          <option value="other">Other game</option>
          <option value="league">League of Legends</option>
        </select>
      </label>
    }
    @if (game() === 'league' && !waiting() && !job()) {
      <label>Gameplay source
        <select [value]="replayMode() ? 'replay' : 'video'" (change)="selectMode($event)">
          <option value="video">Recorded Gameplay</option>
          <option value="replay">.rofl file</option>
        </select>
      </label>
    }
    @if ((game() === 'league' && replayMode() && !waiting()) || job()) {
      <section aria-label="Replay preparation">
        @if (!sessionId && !job()) {
          <fieldset>
            <legend>Send replay to connected coaches</legend>
            @for (coach of coaches(); track coach.coachId) {
              <label><input type="checkbox" (change)="toggleCoach(coach.coachId, $event)"> {{ coach.displayName }}</label>
            }
          </fieldset>
        }
        @if (!job() || job()?.status === 'uploading') {
          <label>{{ job() ? 'Select the same .rofl to resume' : 'Choose .rofl file' }}
            <input type="file" accept=".rofl" (change)="pick($event)" [disabled]="busy()">
          </label>
          <button type="button" (click)="send()" [disabled]="!file || busy() || !sessionId && !selectedCoaches.size && !job()">
            {{ job() ? 'Resume upload' : sessionId ? 'Upload replay' : 'Confirm and send replay' }}
          </button>
        }
        @if (job(); as replay) {
          <p>{{ replay.filename }}</p>
          <ol aria-live="polite">
            <li>Uploading replay
              @if (replay.status === 'uploading') {
                <progress max="100" [attr.value]="sourceMetrics().percent ?? null"></progress>
                {{ metrics(sourceMetrics(), false) }}
              } @else { · Uploaded }
            </li>
            <li>Converting replay · {{ label(replay.status) }}
              @if (replay.status === 'recording') { {{ metrics(replay.progress, true) }} }
            </li>
            <li>Uploading playable video
              @if (replay.status === 'video_upload') {
                <progress max="100" [attr.value]="replay.progress.percent ?? null"></progress>
                {{ metrics(replay.progress, false) }}
              } @else if (replay.status === 'ready') { · Ready }
            </li>
          </ol>
          @if ((replay.status === 'choose_player' || replay.status === 'awaiting_player_selection') && !replay.chosen_player) {
            @if (replay.roster?.length) {
              <label>Player to follow
                <select [value]="selectedPlayer() ?? ''" (change)="selectPlayer($event)">
                  <option value="">Choose player</option>
                  @for (option of replay.roster ?? []; track option.id) {
                    <option [value]="option.id">{{ option.champion }} · {{ option.name }} · {{ option.team }}</option>
                  }
                </select>
              </label>
              <button type="button" (click)="confirmPlayer()" [disabled]="selectedPlayer() === null || selectionBusy()">
                {{ selectionBusy() ? 'Confirming…' : 'Confirm player' }}
              </button>
            } @else {
              <p role="alert">The replay roster is unavailable. Retry preparation or contact support.</p>
            }
          }
          @if ((replay.status === 'choose_player' || replay.status === 'awaiting_player_selection') && replay.chosen_player) {
            <p role="status">Player confirmed. Preparing the camera…</p>
          }
          @if (replay.error) { <p role="alert">{{ replay.error }}</p> }
          @if (replay.status === 'failed' || replay.status === 'interrupted') {
            <button type="button" (click)="action('retry')">Retry preparation</button>
          }
          @if (['uploading', 'queued', 'failed', 'interrupted'].includes(replay.status)) {
            <button type="button" (click)="action('cancel')">{{ sessionId && coach ? 'Release media reservation' : 'Cancel replay' }}</button>
          }
          @if (!sessionId && replay.status === 'ready') {
            <button type="button" (click)="job.set(null)">Send another replay</button>
          }
        }
      </section>
    }
    @if (error()) { <p role="alert">{{ error() }}</p> }
  `,
})
export class ReplayPreparationComponent implements OnInit, OnDestroy {
  @Input() sessionId: string | null = null;
  @Input() coach = false;
  @Output() preparationChange = new EventEmitter<ReplayPreparation>();
  @Output() modeChange = new EventEmitter<boolean>();
  @Output() ready = new EventEmitter<void>();
  readonly game = signal<'league' | 'other'>('other');
  readonly job = signal<ReplayJob | null>(null);
  readonly sourceMetrics = signal<Metrics>({});
  readonly replayMode = signal(false);
  readonly waiting = signal(false);
  readonly coaches = signal<WorkspaceCoach[]>([]);
  readonly busy = signal(false);
  readonly selectedPlayer = signal<number | null>(null);
  readonly selectionBusy = signal(false);
  readonly error = signal('');
  readonly selectedCoaches = new Set<string>();
  file: File | null = null;

  private readonly auth = inject(AuthService);
  private readonly http = inject(HttpClient);
  private readonly workspace = inject(WorkspaceService);
  private timer?: ReturnType<typeof setInterval>;
  private requestInProgress = false;
  private joined = false;
  private transfer?: XMLHttpRequest;
  private stopped = false;
  private cancelRequested = false;

  ngOnInit(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 3000);
    const user = this.auth.user();
    if (!this.sessionId && user) {
      void this.workspace.listCoaches(user.id).then(list => this.coaches.set(list))
        .catch(error => this.error.set(this.message(error)));
    }
  }

  ngOnDestroy(): void {
    clearInterval(this.timer);
    this.stopped = true;
    this.transfer?.abort();
  }

  selectPlayer(event: Event): void {
    const value = Number((event.target as HTMLSelectElement).value);
    this.selectedPlayer.set(Number.isInteger(value) && value > 0 ? value : null);
    this.error.set('');
  }

  async confirmPlayer(): Promise<void> {
    const player = this.selectedPlayer();
    if (player === null || this.selectionBusy()) return;
    this.selectionBusy.set(true);
    try {
      await this.action('choose', { player });
    } finally {
      this.selectionBusy.set(false);
    }
  }

  private async request<T>(path: string, data?: unknown, method = data === undefined ? 'GET' : 'POST'): Promise<T> {
    const token = await this.auth.getAccessToken();
    if (!token) throw new Error('Sign in to prepare gameplay.');
    return firstValueFrom(this.http.request<T>(method, `${API_BASE_URL}/replays${path}`, {
      body: data, headers: { Authorization: `Bearer ${token}` },
    }));
  }

  private async refresh(): Promise<void> {
    if (this.requestInProgress || this.stopped) return;
    this.requestInProgress = true;
    try {
      if (this.sessionId) {
        const session = await this.request<ReplayPreparation>(`/sessions/${this.sessionId}`, !this.coach && !this.joined ? {} : undefined);
        this.joined = true;
        if (this.stopped) return;
        this.game.set(session.game);
        this.waiting.set(session.preparing || session.ready);
        if (!this.busy()) this.acceptJob(session.job);
        this.preparationChange.emit(session);
      } else if (!this.busy()) {
        const current = this.job();
        if (current) this.acceptJob(await this.request<ReplayJob>(`/jobs/${current.id}`));
        else {
          const jobs = await this.request<ReplayJob[]>('/gameplay');
          if (jobs.length) {
            this.game.set('league');
            this.acceptJob(jobs[0]);
          }
        }
      }
    } catch (error) {
      if (!this.stopped) this.error.set(this.message(error));
    } finally {
      this.requestInProgress = false;
    }
  }

  private acceptJob(job: ReplayJob | null): void {
    const previous = this.job();
    const wasReady = previous?.status === 'ready';
    const awaitingSelection = job?.status === 'awaiting_player_selection' || job?.status === 'choose_player';
    if (!job || job.id !== previous?.id || !awaitingSelection) {
      this.selectedPlayer.set(null);
    } else if (job.chosen_player) {
      this.selectedPlayer.set(job.chosen_player);
    }
    this.job.set(job);
    if (job) this.setMode(true);
    if (job?.status === 'ready' && !wasReady) this.ready.emit();
  }

  async selectGame(event: Event): Promise<void> {
    const game = (event.target as HTMLSelectElement).value as 'league' | 'other';
    try {
      if (this.sessionId) await this.request(`/sessions/${this.sessionId}`, { game }, 'PATCH');
      this.game.set(game);
      this.setMode(false);
    } catch (error) {
      (event.target as HTMLSelectElement).value = this.game();
      this.error.set(this.message(error));
    }
  }

  selectMode(event: Event): void {
    this.setMode((event.target as HTMLSelectElement).value === 'replay');
  }

  private setMode(value: boolean): void {
    this.replayMode.set(value);
    this.modeChange.emit(value);
  }

  toggleCoach(id: string, event: Event): void {
    if ((event.target as HTMLInputElement).checked) this.selectedCoaches.add(id);
    else this.selectedCoaches.delete(id);
  }

  pick(event: Event): void {
    this.file = (event.target as HTMLInputElement).files?.[0] ?? null;
  }

  async action(action: string, values = {}): Promise<void> {
    const job = this.job();
    if (!job) return;
    if (action === 'cancel') {
      this.cancelRequested = true;
      this.transfer?.abort();
    }
    try {
      await this.request(`/jobs/${job.id}/${action}`, values);
      if (action === 'cancel') {
        this.file = null;
        this.job.set(null);
        this.setMode(false);
      }
      this.error.set('');
    } catch (error) {
      this.error.set(this.message(error));
    }
    await this.refresh();
  }

  async send(): Promise<void> {
    const file = this.file;
    if (!file || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.cancelRequested = false;
    try {
      let replay = this.job();
      if (!replay) {
        replay = await this.request<ReplayJob>('/jobs', {
          session_id: this.sessionId, game: this.game(), coach_ids: [...this.selectedCoaches],
          filename: file.name, size: file.size, last_modified: file.lastModified,
        });
        this.acceptJob(replay);
      }
      if (replay.status !== 'uploading') return;
      if (replay.filename !== file.name || replay.source_size !== file.size) throw new Error('Select the original replay to resume.');
      const jobPath = `/jobs/${replay.id}`;
      const listed = await this.request<{parts: Array<{number: number; size: number}>; object_ready?: boolean}>(`${jobPath}/parts`, {});
      const existing = new Map(listed.parts.map(part => [part.number, part.size]));
      let confirmed = [...existing.values()].reduce((a, b) => a+b, 0);
      const resumed = confirmed;
      const started = performance.now();
      for (let offset = 0; !listed.object_ready && offset < file.size; offset += replay.chunk_size) {
        if (this.stopped || this.cancelRequested) return;
        const part = offset / replay.chunk_size + 1;
        const slice = file.slice(offset, offset + replay.chunk_size);
        if (existing.get(part) === slice.size) continue;
        for (let attempt = 0; ; attempt++) {
          const signed = await this.request<{url: string}>(`${jobPath}/sign`, {part});
          try {
            await this.put(signed.url, slice, loaded => {
              const transferred = confirmed + loaded;
              const speed = (transferred-resumed) / Math.max((performance.now()-started)/1000, .1);
              this.sourceMetrics.set({ percent: Math.min(99, 100*transferred/file.size), speed,
                                       eta: speed > 0 ? (file.size-transferred)/speed : undefined });
            });
            break;
          } catch (error) {
            if (this.stopped || this.cancelRequested || attempt === 2) throw error;
          }
        }
        confirmed += slice.size;
      }
      if (!this.stopped && !this.cancelRequested) this.acceptJob(await this.request<ReplayJob>(`${jobPath}/complete`, {}));
    } catch (error) {
      if (!this.stopped && !this.cancelRequested) this.error.set(this.message(error));
    } finally {
      this.busy.set(false);
    }
  }

  private put(url: string, part: Blob, report: (bytes: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.stopped || this.cancelRequested) { reject(new Error('Upload paused.')); return; }
      const xhr = new XMLHttpRequest();
      this.transfer = xhr;
      xhr.open('PUT', url);
      xhr.timeout = 120000;
      xhr.upload.onprogress = event => report(event.loaded);
      xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('R2 rejected a replay part.'));
      xhr.onerror = xhr.onabort = xhr.ontimeout = () => reject(new Error('Replay transfer interrupted. Select the same file to retry.'));
      xhr.send(part);
    });
  }

  label(status: string): string {
    return ({ uploading: 'Waiting for replay upload', queued: 'Queued / waiting for recording PC',
      busy: 'Waiting for recording PC or League to become idle', opening: 'Opening replay',
      choose_player: 'Choose player', awaiting_player_selection: 'Choose player',
      camera: 'Preparing camera', recording: 'Recording',
      finalizing: 'Finalizing video', video_upload: 'Complete', ready: 'Complete',
      interrupted: 'Recording PC disconnected', failed: 'Preparation failed' } as Record<string,string>)[status] ?? status;
  }

  metrics(metric: Metrics, recording: boolean): string {
    return [metric.percent == null ? '' : `${Math.round(metric.percent)}%`,
      metric.speed == null ? '' : recording ? `${metric.speed.toFixed(2)}× effective recording speed` : `${(metric.speed/1e6).toFixed(1)} MB/s`,
      metric.eta == null ? '' : `${Math.ceil(metric.eta)}s estimated remaining`].filter(Boolean).join(' · ');
  }

  private message(error: unknown): string {
    const response = error as { error?: {error?: string} };
    return response?.error?.error ?? (error instanceof Error ? error.message : 'Replay preparation is unavailable.');
  }
}
