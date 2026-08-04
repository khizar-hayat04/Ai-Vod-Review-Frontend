import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  inject,
  computed,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpClient, HttpEvent, HttpEventType } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { firstValueFrom, Subscription, throwError } from 'rxjs';
import { catchError, timeout } from 'rxjs/operators';
import { RealtimeChannel } from '@supabase/supabase-js';
import { VideoSkeletonComponent } from './video-skeleton.component';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import { SessionSyncService } from './sessions/session-sync.service';
import { ReviewSession, SessionStatus, SessionType } from './sessions/session.model';
import { API_BASE_URL } from './api.config';
import { AppHeaderComponent } from './shared/app-header/app-header.component';

type HostStep = 'choose-mode' | 'choose-record-path' | 'session';

const QUICK_MESSAGES = [
  { id: '1min', label: '1 min', text: 'Coach will be there in 1 minute' },
  { id: '5min', label: '5 min', text: 'Coach will be there in 5 minutes' },
  { id: 'moment', label: 'Just a moment', text: 'Coach will be there in just a moment' },
] as const;

@Component({
  selector: 'app-host',
  standalone: true,
  imports: [CommonModule, VideoSkeletonComponent, AppHeaderComponent],
  templateUrl: './host.component.html',
  styleUrl: './host.component.css',
})
export class HostComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly sessionSync = inject(SessionSyncService);
  private readonly router = inject(Router);

  sessionId: string | null = null;
  shareLink = '';
  creating = false;
  deciding = false;
  declinedNotice = false;
  errorMessage = '';

  /** Wizard before a session exists. */
  readonly hostStep = signal<HostStep>('choose-mode');
  /** Solo: share link vs coach PC upload. */
  readonly soloEntry = signal<'share' | 'coach-upload' | null>(null);
  readonly uploadingSolo = signal(false);
  readonly soloUploadProgress = signal(0);
  selectedSoloFile: File | null = null;

  readonly session = signal<ReviewSession | null>(null);
  readonly status = computed<SessionStatus | null>(() => this.session()?.status ?? null);
  readonly sessionType = computed<SessionType | null>(
    () => this.session()?.session_type ?? null
  );
  readonly awaitingAccept = computed(() => this.status() === 'awaiting_coach_accept');
  readonly waitingUpload = computed(
    () => !!this.sessionId && this.status() === 'uploading' && !this.awaitingAccept()
  );
  readonly isSoloRecording = computed(() => this.sessionType() === 'solo_recording');

  readonly playerName = signal<string>('Player');
  readonly videoDurationSec = signal<number | null>(null);
  readonly playerOnline = signal(false);
  readonly showCancelForm = signal(false);
  readonly cancelReason = signal('');
  readonly lastQuickMessage = signal<string | null>(null);
  readonly sendingQuickMessage = signal(false);
  /** Ticks so relative time labels refresh. */
  readonly nowMs = signal(Date.now());

  readonly uploadedLabel = computed(() => {
    const ts = this.waitingSinceIso();
    if (!ts) return '—';
    return this.formatMinutesAgo(ts, this.nowMs());
  });

  readonly waitingLabel = computed(() => {
    const ts = this.waitingSinceIso();
    if (!ts) return '—';
    return this.formatWaitingDuration(ts, this.nowMs());
  });

  readonly videoDurationLabel = computed(() => {
    const sec = this.videoDurationSec();
    if (sec == null || !Number.isFinite(sec) || sec <= 0) return '—';
    return this.formatDuration(sec);
  });

  readonly quickMessages = QUICK_MESSAGES;

  private channel: RealtimeChannel | null = null;
  private waitingTickTimer: ReturnType<typeof setInterval> | null = null;
  private lobbyJoinedFor: string | null = null;
  private soloUploadSub: Subscription | null = null;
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
      this.hostStep.set('session');
      this.sessionId = routeSessionId;
      this.shareLink = `${window.location.origin}/upload/${this.sessionId}`;
      void this.loadAndSubscribe(routeSessionId);
    }
  }

  ngOnDestroy() {
    this.stopWaitingTick();
    this.soloUploadSub?.unsubscribe();
    void this.sessions.unsubscribe(this.channel);
    this.channel = null;
    void this.sessionSync.leave();
  }

  chooseLive(): void {
    void this.createSession('live');
  }

  chooseRecord(): void {
    this.errorMessage = '';
    this.declinedNotice = false;
    this.hostStep.set('choose-record-path');
    this.cdr.markForCheck();
  }

  /** Direct-join live room — no upload or accept step. */
  chooseStreamReview(): void {
    void this.createStreamReviewSession();
  }

  backToModeChoice(): void {
    if (this.creating || this.uploadingSolo()) return;
    this.hostStep.set('choose-mode');
    this.selectedSoloFile = null;
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  chooseShareUploadLink(): void {
    this.soloEntry.set('share');
    void this.createSession('solo_recording');
  }

  chooseUploadFromPc(): void {
    this.soloEntry.set('coach-upload');
    void this.createSession('solo_recording');
  }

  onSoloFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.selectedSoloFile = input.files?.[0] ?? null;
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  uploadSoloFromPc(): void {
    if (!this.selectedSoloFile || !this.sessionId || this.uploadingSolo()) return;

    this.uploadingSolo.set(true);
    this.soloUploadProgress.set(0);
    this.errorMessage = '';
    this.cdr.markForCheck();

    const sessionId = this.sessionId;
    const formData = new FormData();
    formData.append('file', this.selectedSoloFile);

    this.soloUploadSub = this.http
      .post<{ filename?: string; url?: string; video_url?: string }>(
        `${this.apiBaseUrl}/sessions/${sessionId}/upload`,
        formData,
        { reportProgress: true, observe: 'events' }
      )
      .pipe(
        timeout(120000),
        catchError((err) => {
          console.error('Solo upload failed', err);
          return throwError(() => err);
        })
      )
      .subscribe({
        next: (event: HttpEvent<{ filename?: string; url?: string; video_url?: string }>) => {
          if (event.type === HttpEventType.UploadProgress && event.total) {
            this.soloUploadProgress.set(Math.round((event.loaded / event.total) * 100));
            this.cdr.markForCheck();
          } else if (event.type === HttpEventType.Response) {
            void this.finishSoloCoachUpload(
              sessionId,
              event.body?.video_url || event.body?.url || event.body?.filename
            );
          }
        },
        error: (err) => {
          this.soloUploadSub = null;
          this.uploadingSolo.set(false);
          this.errorMessage =
            err.name === 'TimeoutError'
              ? 'Upload timed out. Check your connection and try again.'
              : 'Upload failed. Try again.';
          this.cdr.markForCheck();
        },
      });
  }

  private async finishSoloCoachUpload(
    sessionId: string,
    videoUrlOrFilename: string | undefined
  ): Promise<void> {
    this.soloUploadSub = null;
    if (!videoUrlOrFilename) {
      this.uploadingSolo.set(false);
      this.errorMessage = 'Upload succeeded but the server did not return a video URL.';
      this.cdr.markForCheck();
      return;
    }

    const videoUrl = videoUrlOrFilename.startsWith('http')
      ? videoUrlOrFilename
      : `${this.apiBaseUrl}/sessions/${sessionId}/video/${videoUrlOrFilename}`;
    try {
      const updated = await this.sessions.markCoachSoloUploadComplete({
        sessionId,
        videoUrl,
        durationSeconds: this.videoDurationSec(),
      });
      this.session.set(updated);
      await this.teardownLobby();
      await this.router.navigate(['/session', sessionId, 'host-live']);
    } catch (err) {
      console.error('Failed to finalize solo coach upload', err);
      this.uploadingSolo.set(false);
      this.errorMessage =
        'File uploaded, but updating the session failed. Try again or refresh.';
      this.cdr.markForCheck();
    }
  }

  async createSession(sessionType: SessionType): Promise<void> {
    const user = this.auth.user();
    if (!user) {
      this.errorMessage = 'You must be logged in to create a session.';
      return;
    }

    this.creating = true;
    this.declinedNotice = false;
    this.errorMessage = '';
    this.cdr.markForCheck();

    try {
      const created = await this.sessions.createSession(user.id, sessionType);

      // Align Flask upload directory with the Supabase session id.
      await firstValueFrom(
        this.http.post<{ session_id: string }>(`${this.apiBaseUrl}/sessions`, {
          session_id: created.id,
        })
      );

      this.sessionId = created.id;
      this.shareLink = `${window.location.origin}/upload/${this.sessionId}`;
      this.session.set(created);
      this.hostStep.set('session');
      this.startRealtime(created.id);
    } catch (err) {
      console.error('Failed to create session', err);
      this.errorMessage = 'Could not create a session. Check the backend connection and try again.';
      this.soloEntry.set(null);
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  /**
   * stream_review: create as live, share the watch link, go straight to host-live.
   */
  private async createStreamReviewSession(): Promise<void> {
    const user = this.auth.user();
    if (!user) {
      this.errorMessage = 'You must be logged in to create a session.';
      return;
    }

    this.creating = true;
    this.declinedNotice = false;
    this.errorMessage = '';
    this.cdr.markForCheck();

    try {
      const created = await this.sessions.createSession(user.id, 'stream_review');

      // Align Flask session id (voice room / future media use the same id).
      await firstValueFrom(
        this.http.post<{ session_id: string }>(`${this.apiBaseUrl}/sessions`, {
          session_id: created.id,
        })
      );

      this.sessionId = created.id;
      this.shareLink = `${window.location.origin}/session/${created.id}/watch`;
      this.session.set(created);
      await this.router.navigate(['/session', created.id, 'host-live']);
    } catch (err) {
      console.error('Failed to create stream review session', err);
      this.errorMessage = 'Could not create a session. Check the backend connection and try again.';
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  onPreviewMetadata(event: Event): void {
    const video = event.target as HTMLVideoElement;
    if (!video || !Number.isFinite(video.duration)) return;
    this.videoDurationSec.set(video.duration);
    this.cdr.markForCheck();
  }

  async acceptSession(): Promise<void> {
    if (!this.sessionId || this.deciding) return;
    this.deciding = true;
    this.errorMessage = '';
    this.cdr.markForCheck();

    try {
      await this.sessions.updateStatus(this.sessionId, 'live');
      await this.teardownLobby();
      await this.router.navigate(['/session', this.sessionId, 'host-live']);
    } catch (err) {
      console.error('Failed to start session', err);
      this.errorMessage = 'Could not start the session. Try again.';
      this.deciding = false;
      this.cdr.markForCheck();
    }
  }

  requestCancel(): void {
    this.showCancelForm.set(true);
    this.cancelReason.set('');
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  abortCancel(): void {
    if (this.deciding) return;
    this.showCancelForm.set(false);
    this.cancelReason.set('');
    this.cdr.markForCheck();
  }

  onCancelReasonInput(event: Event): void {
    this.cancelReason.set((event.target as HTMLTextAreaElement).value);
  }

  async confirmCancel(): Promise<void> {
    if (!this.sessionId || this.deciding) return;
    const reason = this.cancelReason().trim();
    if (!reason) {
      this.errorMessage = 'Please enter a reason for cancelling.';
      this.cdr.markForCheck();
      return;
    }

    this.deciding = true;
    this.errorMessage = '';
    this.cdr.markForCheck();

    try {
      await this.sessions.declineSession(this.sessionId, reason);
      await this.teardownLobby();
      this.resetToCreateState(true);
      await this.router.navigate(['/host']);
    } catch (err) {
      console.error('Failed to cancel session', err);
      this.errorMessage = 'Could not cancel the session. Try again.';
      this.deciding = false;
      this.cdr.markForCheck();
    }
  }

  async sendQuickMessage(presetId: (typeof QUICK_MESSAGES)[number]['id']): Promise<void> {
    const preset = QUICK_MESSAGES.find((p) => p.id === presetId);
    if (!preset || this.sendingQuickMessage()) return;
    this.sendingQuickMessage.set(true);
    try {
      await this.sessionSync.broadcastAsync({ type: 'coach_message', text: preset.text });
      this.lastQuickMessage.set(preset.text);
    } catch (err) {
      console.error('Failed to send coach message', err);
      this.errorMessage = 'Could not send message to the player.';
    } finally {
      this.sendingQuickMessage.set(false);
      this.cdr.markForCheck();
    }
  }

  private waitingSinceIso(): string | null {
    const s = this.session();
    return s?.uploaded_at || s?.created_at || null;
  }

  private async loadAndSubscribe(sessionId: string): Promise<void> {
    try {
      const row = await this.sessions.getSession(sessionId);
      if (row) {
        this.session.set(row);
        if (row.status === 'live') {
          await this.router.navigate(['/session', sessionId, 'host-live']);
          return;
        }
        if (row.status === 'awaiting_coach_accept') {
          await this.enterIncomingLobby(row);
        }
      }
    } catch (err) {
      console.error('Failed to load session', err);
    }
    this.startRealtime(sessionId);
    this.cdr.markForCheck();
  }

  private startRealtime(sessionId: string): void {
    void this.sessions.unsubscribe(this.channel);
    this.channel = this.sessions.subscribeToSession(sessionId, (updated) => {
      this.session.set(updated);
      if (updated.status === 'live') {
        void this.teardownLobby().then(() =>
          this.router.navigate(['/session', sessionId, 'host-live'])
        );
        return;
      }
      if (updated.status === 'awaiting_coach_accept') {
        void this.enterIncomingLobby(updated);
      }
      this.cdr.markForCheck();
    });
  }

  private async enterIncomingLobby(row: ReviewSession): Promise<void> {
    if (this.lobbyJoinedFor === row.id) {
      void this.loadPlayerName(row.player_id);
      this.startWaitingTick();
      return;
    }
    this.lobbyJoinedFor = row.id;
    this.showCancelForm.set(false);
    this.cancelReason.set('');
    this.videoDurationSec.set(null);
    this.startWaitingTick();
    void this.loadPlayerName(row.player_id);

    const coach = this.auth.user();
    try {
      await this.sessionSync.joinHostLobby(row.id, {
        onPlayerPresence: (online) => {
          this.playerOnline.set(online);
          this.cdr.markForCheck();
        },
        coach: {
          role: 'coach',
          userId: coach?.id,
          displayName: this.auth.profile()?.display_name ?? 'Coach',
        },
      });
    } catch (err) {
      console.error('Failed to join host lobby channel', err);
    }
  }

  private async loadPlayerName(playerId: string | null): Promise<void> {
    if (!playerId) {
      this.playerName.set('Player');
      return;
    }
    const name = await this.sessions.getDisplayName(playerId);
    this.playerName.set(name || 'Player');
    this.cdr.markForCheck();
  }

  private startWaitingTick(): void {
    this.stopWaitingTick();
    this.nowMs.set(Date.now());
    this.waitingTickTimer = setInterval(() => {
      this.nowMs.set(Date.now());
      this.cdr.markForCheck();
    }, 30_000);
  }

  private stopWaitingTick(): void {
    if (this.waitingTickTimer != null) {
      clearInterval(this.waitingTickTimer);
      this.waitingTickTimer = null;
    }
  }

  private async teardownLobby(): Promise<void> {
    this.stopWaitingTick();
    this.lobbyJoinedFor = null;
    await this.sessions.unsubscribe(this.channel);
    this.channel = null;
    await this.sessionSync.leave();
  }

  private resetToCreateState(showDeclinedNotice: boolean): void {
    this.sessionId = null;
    this.shareLink = '';
    this.session.set(null);
    this.creating = false;
    this.deciding = false;
    this.declinedNotice = showDeclinedNotice;
    this.errorMessage = '';
    this.hostStep.set('choose-mode');
    this.soloEntry.set(null);
    this.selectedSoloFile = null;
    this.uploadingSolo.set(false);
    this.soloUploadProgress.set(0);
    this.playerName.set('Player');
    this.videoDurationSec.set(null);
    this.playerOnline.set(false);
    this.showCancelForm.set(false);
    this.cancelReason.set('');
    this.lastQuickMessage.set(null);
    this.lobbyJoinedFor = null;
    this.cdr.markForCheck();
  }

  private formatMinutesAgo(iso: string, now: number): string {
    const mins = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
    if (mins < 1) return 'just now';
    if (mins === 1) return '1 minute ago';
    return `${mins} minutes ago`;
  }

  private formatWaitingDuration(iso: string, now: number): string {
    const mins = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
    if (mins < 1) return 'under a minute';
    if (mins === 1) return '1 minute';
    return `${mins} minutes`;
  }

  private formatDuration(totalSeconds: number): string {
    const sec = Math.floor(totalSeconds);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) {
      return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    }
    return `${m}:${s.toString().padStart(2, '0')}`;
  }
}
