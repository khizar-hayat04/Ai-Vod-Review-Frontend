import { ReplayPreparationComponent } from './shared/replay-preparation.component';
import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  ElementRef,
  ViewChild,
  inject,
  computed,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { CommonModule } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import {
  PresentParticipant,
  SessionSyncService,
} from './sessions/session-sync.service';
import { ReviewSession, SessionStatus, SessionType } from './sessions/session.model';
import { CoachTeamView, TEAM_MAX_PLAYERS } from './teams/team.model';
import { TeamsService } from './teams/teams.service';
import { SupabaseService } from './supabase/supabase.service';
import { API_BASE_URL } from './api.config';
import { AppHeaderComponent } from './shared/app-header/app-header.component';
import { SessionPresenceRosterComponent } from './session/session-presence-roster.component';
import { ConnectedStudentsInviteComponent } from './session/connected-students-invite.component';
import { errorMessage } from './supabase/supabase-error';
import {
  ResumableUploadService,
  ResumableUploadSession,
} from './shared/resumable-upload.service';

type HostStep =
  | 'choose-mode'
  | 'choose-record-path'
  | 'choose-team-select'
  | 'choose-team-path'
  | 'session';

const QUICK_MESSAGES = [
  { id: '1min', label: '1 min', text: 'Coach will be there in 1 minute' },
  { id: '5min', label: '5 min', text: 'Coach will be there in 5 minutes' },
  { id: 'moment', label: 'Just a moment', text: 'Coach will be there in just a moment' },
] as const;

@Component({
  selector: 'app-host',
  standalone: true,
  imports: [
    ReplayPreparationComponent,
    CommonModule,
    AppHeaderComponent,
    SessionPresenceRosterComponent,
    ConnectedStudentsInviteComponent,
  ],
  templateUrl: './host.component.html',
  styleUrl: './host.component.css',
})
export class HostComponent implements OnInit, OnDestroy {
  @ViewChild('soloFileInput') soloFileInput?: ElementRef<HTMLInputElement>;

  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly sessionSync = inject(SessionSyncService);
  private readonly teams = inject(TeamsService);
  private readonly supabase = inject(SupabaseService).client;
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
  /** Team: PC upload vs stream. */
  readonly teamEntry = signal<'pc-upload' | 'stream' | null>(null);
  /** Selected registered team, or null for ad-hoc link-based Team Review. */
  readonly selectedTeamId = signal<string | null>(null);
  readonly coachTeams = signal<CoachTeamView[]>([]);
  readonly coachTeamsLoading = signal(false);
  /** How many accepted members were notified (registered-team sessions). */
  readonly teamInvitesSent = signal<number | null>(null);
  /** Team Path A: upload done — show watch link / invites + Proceed. */
  readonly teamReadyToProceed = signal(false);
  readonly uploadingSolo = signal(false);
  readonly replaySource = signal(false);
  readonly soloUploadPaused = signal(false);
  readonly soloUploadProgress = signal(0);
  selectedSoloFile: File | null = null;
  readonly shareConfirmed = signal(false);
  readonly confirmingShare = signal(false);
  readonly cancelingShareSession = signal(false);
  readonly showCancelShareConfirmation = signal(false);
  readonly cancelShareError = signal<string | null>(null);
  readonly pendingSoloCount = signal<{ count: number; max: number } | null>(null);
  private pendingCountRequest = 0;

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
  readonly isTeamReview = computed(() => this.sessionType() === 'team_review');
  readonly isStreamReview = computed(() => this.sessionType() === 'stream_review');
  /**
   * Stream Review intermediate page (link + presence + Proceed).
   * Explicit flag — do not rely only on session_type/status from the row,
   * which can leave an empty host panel if those fields are missing/unexpected.
   */
  readonly streamLobbyActive = signal(false);
  readonly isRegisteredTeamSession = computed(
    () => this.isTeamReview() && !!this.session()?.team_id
  );
  readonly selectedTeamName = computed(() => {
    const id = this.selectedTeamId();
    if (!id) return null;
    return this.coachTeams().find((t) => t.id === id)?.teamName ?? null;
  });

  readonly teamWatchLink = computed(() => {
    if (!this.sessionId || typeof window === 'undefined') return '';
    return `${window.location.origin}/session/${this.sessionId}/watch`;
  });

  readonly playerName = signal<string>('Player');
  readonly videoDurationSec = signal<number | null>(null);
  readonly playerOnline = signal(false);
  /** Stream lobby: joined students (avatar chips when they open the watch link). */
  readonly presentPlayers = signal<PresentParticipant[]>([]);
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
    const fromSession = this.session()?.duration_seconds;
    const sec =
      fromSession != null && Number.isFinite(fromSession) && fromSession > 0
        ? fromSession
        : this.videoDurationSec();
    if (sec == null || !Number.isFinite(sec) || sec <= 0) return '—';
    return this.formatDuration(sec);
  });

  readonly quickMessages = QUICK_MESSAGES;
  readonly copiedLink = signal<string | null>(null);
  private copiedResetTimer: ReturnType<typeof setTimeout> | null = null;

  private channel: RealtimeChannel | null = null;
  private waitingTickTimer: ReturnType<typeof setInterval> | null = null;
  private lobbyJoinedFor: string | null = null;
  private pendingVisibleAutoStartSessionId: string | null = null;
  private autoStartListenerAttached = false;
  private autoStartInProgress = false;
  private readonly onAutoStartVisibilityChange = (): void => {
    if (
      document.visibilityState !== 'visible' ||
      !this.pendingVisibleAutoStartSessionId ||
      this.autoStartInProgress
    ) {
      return;
    }
    const sessionId = this.pendingVisibleAutoStartSessionId;
    this.removeAutoStartVisibilityListener();
    void this.startUploadedSoloReview(sessionId);
  };
  private soloResumable: ResumableUploadSession | null = null;
  private readonly resumableUploads = inject(ResumableUploadService);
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
    this.removeAutoStartVisibilityListener();
    this.pendingVisibleAutoStartSessionId = null;
    this.stopWaitingTick();
    if (this.copiedResetTimer) clearTimeout(this.copiedResetTimer);
    void this.soloResumable?.cancel().catch((err) => console.error('Could not abort upload on page exit', err));
    this.soloResumable = null;
    void this.sessions.unsubscribe(this.channel);
    this.channel = null;
    void this.sessionSync.leave();
  }

  async copyLink(link: string): Promise<void> {
    const value = (link || '').trim();
    if (!value) return;
    const session = this.session();
    if (
      value === this.shareLink &&
      this.sessionId &&
      session?.session_type === 'solo_recording' &&
      session.student_upload_requested === true
    ) {
      if (!(await this.confirmShareLink())) return;
    }
    try {
      await navigator.clipboard.writeText(value);
      this.copiedLink.set(value);
      if (this.copiedResetTimer) clearTimeout(this.copiedResetTimer);
      this.copiedResetTimer = setTimeout(() => {
        this.copiedLink.set(null);
        this.cdr.markForCheck();
      }, 1600);
      this.cdr.markForCheck();
    } catch (err) {
      console.warn('[host] copy link failed', err);
    }
  }

  async doneWithShareLink(): Promise<void> {
    if (!this.sessionId || this.confirmingShare() || this.cancelingShareSession()) return;
    if (!(await this.confirmShareLink(true))) return;
    const navigated = await this.router.navigate(['/workspace/sessions']);
    if (!navigated) {
      this.errorMessage = 'The link was confirmed, but the Sessions page could not be opened.';
      this.cdr.markForCheck();
    }
  }

  goToWorkspace(): void {
    void this.router.navigate(['/workspace']);
  }

  async requestCancelShareLink(): Promise<void> {
    if (!this.sessionId || this.cancelingShareSession() || this.confirmingShare()) return;
    this.cancelShareError.set(null);
    if (this.shareConfirmed()) {
      this.showCancelShareConfirmation.set(true);
      return;
    }
    await this.cancelShareLinkSession();
  }

  async cancelConfirmedShareLink(): Promise<void> {
    if (!this.showCancelShareConfirmation()) return;
    await this.cancelShareLinkSession();
  }

  closeCancelShareConfirmation(): void {
    if (this.cancelingShareSession()) return;
    this.showCancelShareConfirmation.set(false);
    this.cancelShareError.set(null);
  }

  private async confirmShareLink(force = false): Promise<boolean> {
    const sessionId = this.sessionId;
    if (!sessionId) return false;
    if (this.shareConfirmed() && !force) return true;
    if (this.confirmingShare()) return false;

    this.confirmingShare.set(true);
    try {
      const { data, error } = await this.supabase.auth.getSession();
      if (error) throw error;
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error('You must be signed in to confirm this upload link.');
      await firstValueFrom(
        this.http.post(
          `${this.apiBaseUrl}/sessions/${encodeURIComponent(sessionId)}/confirm-share`,
          {},
          { headers: new HttpHeaders({ Authorization: `Bearer ${accessToken}` }) }
        )
      );
      this.shareConfirmed.set(true);
      this.session.update((session) => {
        if (!session) return session;
        return {
          ...session,
          link_shared_at: session.link_shared_at ?? new Date().toISOString(),
        };
      });
      this.errorMessage = '';
      return true;
    } catch (err) {
      console.error('[host] upload link confirmation failed', err);
      this.errorMessage = errorMessage(err, 'Could not confirm the upload link.');
      return false;
    } finally {
      this.confirmingShare.set(false);
      this.cdr.markForCheck();
    }
  }

  private async cancelShareLinkSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.cancelingShareSession()) return;
    this.cancelingShareSession.set(true);
    this.cancelShareError.set(null);
    try {
      const { data, error } = await this.supabase.auth.getSession();
      if (error) throw error;
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error('You must be signed in to cancel this session.');
      await firstValueFrom(
        this.http.delete(
          `${this.apiBaseUrl}/sessions/${encodeURIComponent(sessionId)}/cancel-unready`,
          { headers: new HttpHeaders({ Authorization: `Bearer ${accessToken}` }) }
        )
      );
      await this.teardownLobby();
      this.resetToCreateState(false);
      this.hostStep.set('choose-record-path');
      this.soloEntry.set(null);
      void this.loadPendingSoloCount();
    } catch (err) {
      console.error('[host] share-link session cancellation failed', err);
      this.cancelShareError.set(errorMessage(err, 'Could not cancel this session.'));
    } finally {
      this.cancelingShareSession.set(false);
      this.cdr.markForCheck();
    }
  }

  chooseLive(): void {
    void this.createSession('live');
  }

  chooseRecord(): void {
    this.errorMessage = '';
    this.declinedNotice = false;
    this.hostStep.set('choose-record-path');
    void this.loadPendingSoloCount();
    this.cdr.markForCheck();
  }

  private async loadPendingSoloCount(): Promise<void> {
    const requestId = ++this.pendingCountRequest;
    this.pendingSoloCount.set(null);
    try {
      const { data, error } = await this.supabase.auth.getSession();
      if (error) throw error;
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error('You must be signed in to load pending sessions.');
      const result = await firstValueFrom(
        this.http.get<{ count: number; max: number }>(
          `${this.apiBaseUrl}/sessions/pending-count`,
          { headers: new HttpHeaders({ Authorization: `Bearer ${accessToken}` }) }
        )
      );
      if (
        requestId === this.pendingCountRequest &&
        Number.isFinite(result.count) &&
        Number.isFinite(result.max) &&
        result.count >= 0 &&
        result.max > 0
      ) {
        this.pendingSoloCount.set({ count: result.count, max: result.max });
      }
    } catch (err) {
      if (requestId === this.pendingCountRequest) {
        console.warn('[host] pending solo session count failed', err);
        this.pendingSoloCount.set(null);
      }
    } finally {
      this.cdr.markForCheck();
    }
  }

  /** Direct-join live room — no upload or accept step. */
  chooseStreamReview(): void {
    void this.createDirectJoinSession('stream_review');
  }

  /** Multi-player — pick registered team (if any) or path. */
  chooseTeamReview(): void {
    this.errorMessage = '';
    this.declinedNotice = false;
    this.teamEntry.set(null);
    this.teamReadyToProceed.set(false);
    this.selectedTeamId.set(null);
    this.teamInvitesSent.set(null);
    void this.openTeamReviewEntry();
  }

  private async openTeamReviewEntry(): Promise<void> {
    const coachId = this.auth.user()?.id;
    if (!coachId) {
      this.errorMessage = 'You must be logged in to create a session.';
      this.cdr.markForCheck();
      return;
    }
    this.coachTeamsLoading.set(true);
    this.cdr.markForCheck();
    try {
      const list = await this.teams.listCoachTeams(coachId);
      this.coachTeams.set(list);
      this.hostStep.set('choose-team-select');
    } catch (err) {
      console.warn('[host] load coach teams failed', err);
      this.coachTeams.set([]);
      this.hostStep.set('choose-team-select');
    } finally {
      this.coachTeamsLoading.set(false);
      this.cdr.markForCheck();
    }
  }

  selectRegisteredTeam(teamId: string): void {
    this.selectedTeamId.set(teamId);
    this.teamEntry.set(null);
    this.hostStep.set('choose-team-path');
    this.cdr.markForCheck();
  }

  goToCreateTeam(): void {
    if (this.creating) return;
    void this.router.navigate(['/workspace/teams'], { queryParams: { register: '1' } });
  }

  teamAvatars(team: CoachTeamView): Array<{ playerId: string; displayName: string; pending: boolean }> {
    const accepted = team.members
      .filter((m) => m.status === 'accepted')
      .map((m) => ({ playerId: m.playerId, displayName: m.displayName, pending: false }));
    const pending = team.members
      .filter((m) => m.status === 'invited')
      .map((m) => ({ playerId: m.playerId, displayName: m.displayName, pending: true }));
    return [...accepted, ...pending].slice(0, TEAM_MAX_PLAYERS);
  }

  rosterSlots(team: CoachTeamView): Array<'accepted' | 'pending' | 'empty'> {
    const slots: Array<'accepted' | 'pending' | 'empty'> = [];
    const accepted = Math.min(TEAM_MAX_PLAYERS, team.acceptedCount);
    const pending = Math.min(TEAM_MAX_PLAYERS - accepted, team.pendingCount);
    for (let i = 0; i < accepted; i++) slots.push('accepted');
    for (let i = 0; i < pending; i++) slots.push('pending');
    while (slots.length < TEAM_MAX_PLAYERS) slots.push('empty');
    return slots;
  }

  memberInitial(name: string): string {
    const trimmed = name?.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : '?';
  }

  memberStatusLabel(team: CoachTeamView): string {
    const parts: string[] = [];
    if (team.acceptedCount) {
      parts.push(`${team.acceptedCount} accepted`);
    }
    if (team.pendingCount) {
      parts.push(`${team.pendingCount} pending`);
    }
    return parts.length ? parts.join(' · ') : 'No members yet';
  }

  chooseTeamUploadFromPc(): void {
    this.teamEntry.set('pc-upload');
    void this.createTeamUploadSession();
  }

  chooseTeamStreamGameplay(): void {
    this.teamEntry.set('stream');
    void this.createDirectJoinSession('team_review');
  }

  backToModeChoice(): void {
    if (this.creating || this.uploadingSolo()) return;
    this.hostStep.set('choose-mode');
    void this.cancelSoloFileSelection();
    this.soloEntry.set(null);
    this.teamEntry.set(null);
    this.selectedTeamId.set(null);
    this.teamReadyToProceed.set(false);
    this.teamInvitesSent.set(null);
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  /** Leave Live / Stream waiting lobby and return to the mode chooser. */
  async backFromWaitingLobby(): Promise<void> {
    if (this.creating || this.deciding || this.uploadingSolo()) return;
    const id = this.sessionId;
    this.deciding = true;
    this.errorMessage = '';
    this.cdr.markForCheck();
    try {
      await this.teardownLobby();
      if (id) {
        try {
          await this.sessions.deleteSession(id);
        } catch (err) {
          console.warn('[host] failed to remove abandoned session on back', err);
          try {
            await this.sessions.declineSession(id, 'Host returned to session options');
          } catch (declineErr) {
            console.warn('[host] failed to decline abandoned session on back', declineErr);
          }
        }
      }
    } finally {
      this.deciding = false;
      this.resetToCreateState(false);
      this.selectedTeamId.set(null);
      this.teamEntry.set(null);
      this.teamReadyToProceed.set(false);
      this.teamInvitesSent.set(null);
    }
  }

  backToTeamSelect(): void {
    if (this.creating) return;
    this.hostStep.set('choose-team-select');
    this.teamEntry.set(null);
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  proceedToTeamHostLive(): void {
    if (!this.sessionId) return;
    void this.router.navigate(['/session', this.sessionId, 'host-live']);
  }

  chooseShareUploadLink(): void {
    this.soloEntry.set('share');
    void this.createSession('solo_recording', { studentUploadRequested: true });
  }

  chooseUploadFromPc(): void {
    this.soloEntry.set('coach-upload');
    void this.createSession('solo_recording');
  }

  onSoloFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const next = input.files?.[0] ?? null;
    if (next !== this.selectedSoloFile) {
      void this.soloResumable?.cancel().catch((err) => console.error('Could not abort previous upload', err));
      this.soloResumable = null;
      this.soloUploadPaused.set(false);
      this.soloUploadProgress.set(0);
    }
    this.selectedSoloFile = next;
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  openSoloFilePicker(): void {
    if (this.uploadingSolo()) return;
    this.soloFileInput?.nativeElement.click();
  }

  /** Pause upload; progress stays at last completed chunk so Resume continues from there. */
  stopSoloUpload(): void {
    if (!this.uploadingSolo() || this.soloUploadPaused()) return;
    this.soloResumable?.stop();
    this.uploadingSolo.set(false);
    this.soloUploadPaused.set(true);
    this.soloUploadProgress.set(this.soloResumable?.progress ?? this.soloUploadProgress());
    this.errorMessage = '';
    this.cdr.markForCheck();
  }

  /** Clear selection and discard any partial server-side upload. */
  async cancelSoloFileSelection(): Promise<void> {
    try {
      await this.soloResumable?.cancel();
    } catch (err) {
      this.errorMessage = err instanceof Error ? err.message : 'Could not cancel the upload.';
      this.cdr.markForCheck();
      return;
    }
    this.soloResumable = null;
    this.uploadingSolo.set(false);
    this.soloUploadPaused.set(false);
    this.soloUploadProgress.set(0);
    this.selectedSoloFile = null;
    this.errorMessage = '';
    const input = this.soloFileInput?.nativeElement;
    if (input) input.value = '';
    this.cdr.markForCheck();
  }

  async uploadSoloFromPc(): Promise<void> {
    if (!this.selectedSoloFile || !this.sessionId) return;
    if (this.uploadingSolo()) return;

    const sessionId = this.sessionId;
    this.errorMessage = '';
    this.uploadingSolo.set(true);
    this.soloUploadPaused.set(false);

    if (!this.soloResumable || this.soloResumable.file !== this.selectedSoloFile) {
      try {
        const { data, error } = await this.supabase.auth.getSession();
        if (error) throw error;
        const accessToken = data.session?.access_token;
        if (!accessToken) throw new Error('You must be signed in to upload this video.');

        this.soloResumable = this.resumableUploads.createSession({
          apiBaseUrl: this.apiBaseUrl,
          sessionId,
          resourcePath: `/r2/sessions/${sessionId}`,
          file: this.selectedSoloFile,
          authorizationToken: accessToken,
          directMultipart: true,
          onProgress: (pct) => {
            this.soloUploadProgress.set(pct);
            this.cdr.markForCheck();
          },
        });
        this.soloUploadProgress.set(0);
      } catch (err) {
        console.error('Could not authenticate solo PC upload', err);
        this.uploadingSolo.set(false);
        this.errorMessage =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Could not authenticate this upload. Please try again.';
        this.cdr.markForCheck();
        return;
      }
    }

    this.cdr.markForCheck();
    void this.soloResumable.start().then(
      (result) => {
        if (!result) {
          // Paused or cancelled.
          if (this.soloResumable?.status === 'paused') {
            this.uploadingSolo.set(false);
            this.soloUploadPaused.set(true);
            this.soloUploadProgress.set(this.soloResumable.progress);
          }
          this.cdr.markForCheck();
          return;
        }
        this.soloResumable = null;
        this.soloUploadPaused.set(false);
        void this.finishSoloCoachUpload(
          sessionId,
          result.video_url || result.url,
          result.storage_provider === 'cloudflare_r2'
        );
      },
      (err) => {
        console.error('Solo upload failed', err);
        this.uploadingSolo.set(false);
        this.soloUploadPaused.set(false);
        this.errorMessage =
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Upload failed. Try again.';
        this.cdr.markForCheck();
      }
    );
  }

  private async finishSoloCoachUpload(
    sessionId: string,
    videoUrlOrFilename: string | undefined,
    sessionAlreadyCommitted = false
  ): Promise<void> {
    if (!videoUrlOrFilename) {
      this.uploadingSolo.set(false);
      this.errorMessage = 'Upload succeeded but the server did not return a video URL.';
      this.cdr.markForCheck();
      return;
    }

    try {
      const updated = sessionAlreadyCommitted
        ? await this.sessions.getSession(sessionId)
        : await this.sessions.markCoachSoloUploadComplete({
            sessionId,
            videoUrl: videoUrlOrFilename.startsWith('http')
              ? videoUrlOrFilename
              : `${this.apiBaseUrl}/sessions/${sessionId}/video/${videoUrlOrFilename}`,
            durationSeconds: this.videoDurationSec(),
          });
      if (!updated) throw new Error('The completed session could not be loaded.');
      this.session.set(updated);
      this.uploadingSolo.set(false);
      this.soloUploadPaused.set(false);
      if (updated.session_type === 'live') {
        await this.enterIncomingLobby(updated);
        return;
      }
      await this.teardownLobby();

      // Team Path A: stay on Host with share link / invites + Proceed.
      if (updated.session_type === 'team_review') {
        this.shareLink = `${window.location.origin}/session/${sessionId}/watch`;
        this.teamReadyToProceed.set(true);
        this.hostStep.set('session');
        if (updated.team_id) {
          void this.dispatchTeamReviewInvites(sessionId);
        } else {
          this.teamInvitesSent.set(null);
        }
        this.cdr.markForCheck();
        return;
      }

      await this.router.navigate(['/session', sessionId, 'host-live']);
    } catch (err) {
      console.error('Failed to finalize coach upload', err);
      this.uploadingSolo.set(false);
      this.soloUploadPaused.set(false);
      this.errorMessage =
        'File uploaded, but updating the session failed. Try again or refresh.';
      this.cdr.markForCheck();
    }
  }

  /** Team Path A: create uploading session, then show PC upload UI. */
  private async createTeamUploadSession(): Promise<void> {
    const user = this.auth.user();
    if (!user) {
      this.errorMessage = 'You must be logged in to create a session.';
      return;
    }

    this.creating = true;
    this.declinedNotice = false;
    this.errorMessage = '';
    this.teamReadyToProceed.set(false);
    this.cdr.markForCheck();

    try {
      let created: ReviewSession;
      try {
        created = await this.sessions.createSession(user.id, 'team_review', {
          status: 'uploading',
          teamId: this.selectedTeamId(),
        });
      } catch (err) {
        console.error('Failed to create team upload session (database)', err);
        this.errorMessage = this.sessionCreateError(err, 'database');
        this.teamEntry.set(null);
        return;
      }

      try {
        await this.registerSessionOnBackend(created.id);
      } catch (err) {
        console.error('Failed to create team upload session (backend)', err);
        this.errorMessage = this.sessionCreateError(err, 'backend');
        this.teamEntry.set(null);
        return;
      }

      this.sessionId = created.id;
      // Watch link / invites shown only after upload → status live (teamReadyToProceed).
      this.shareLink = '';
      this.teamInvitesSent.set(null);
      this.session.set(created);
      this.hostStep.set('session');
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  async createSession(
    sessionType: SessionType,
    options: { studentUploadRequested?: boolean } = {}
  ): Promise<void> {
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
      let created: ReviewSession;
      try {
        created = await this.sessions.createSession(user.id, sessionType, {
          studentUploadRequested: options.studentUploadRequested ?? false,
        });
      } catch (err) {
        console.error('Failed to create session (database)', err);
        this.errorMessage = this.sessionCreateError(err, 'database');
        this.soloEntry.set(null);
        return;
      }

      try {
        // Align Flask upload directory with the Supabase session id.
        await this.registerSessionOnBackend(
          created.id,
          options.studentUploadRequested ?? false
        );
      } catch (err) {
        console.error('Failed to create session (backend)', err);
        this.errorMessage = this.sessionCreateError(err, 'backend');
        this.soloEntry.set(null);
        return;
      }

      this.sessionId = created.id;
      this.shareLink = `${window.location.origin}/upload/${this.sessionId}`;
      this.session.set(created);
      this.shareConfirmed.set(!!created.link_shared_at);
      this.hostStep.set('session');
      this.startRealtime(created.id);
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  /**
   * stream_review / team_review (stream): stay on host with link + presence,
   * then Proceed → host-live (same lobby UX).
   */
  private async createDirectJoinSession(
    sessionType: Extract<SessionType, 'stream_review' | 'team_review'>
  ): Promise<void> {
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
      let created: ReviewSession;
      try {
        created = await this.sessions.createSession(user.id, sessionType, {
          teamId: sessionType === 'team_review' ? this.selectedTeamId() : null,
        });
      } catch (err) {
        console.error(`Failed to create ${sessionType} session (database)`, err);
        this.errorMessage = this.sessionCreateError(err, 'database');
        return;
      }

      try {
        // Align Flask session id (voice room / future media use the same id).
        await this.registerSessionOnBackend(created.id);
      } catch (err) {
        console.error(`Failed to create ${sessionType} session (backend)`, err);
        this.errorMessage = this.sessionCreateError(err, 'backend');
        return;
      }

      this.sessionId = created.id;
      this.shareLink = `${window.location.origin}/session/${created.id}/watch`;
      // Normalize in case the row is missing type/status from an older schema.
      this.session.set({
        ...created,
        session_type: created.session_type || sessionType,
        status: created.status || 'live',
      });

      if (sessionType === 'team_review' && created.team_id) {
        await this.dispatchTeamReviewInvites(created.id);
      }

      this.hostStep.set('session');
      this.playerOnline.set(false);
      this.streamLobbyActive.set(true);
      void this.enterStreamLobby({
        ...created,
        session_type: created.session_type || sessionType,
        status: created.status || 'live',
      });
      this.cdr.detectChanges();
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  /** Enter host-live after sharing the stream-review link (and seeing student status). */
  async proceedToStreamHostLive(): Promise<void> {
    if (!this.sessionId || this.deciding) return;
    this.deciding = true;
    this.errorMessage = '';
    this.cdr.markForCheck();
    try {
      this.streamLobbyActive.set(false);
      await this.teardownLobby();
      await this.router.navigate(['/session', this.sessionId, 'host-live']);
    } catch (err) {
      console.error('[host] proceed to stream host-live failed', err);
      this.streamLobbyActive.set(true);
      this.errorMessage = 'Could not open the stream review. Try again.';
      this.deciding = false;
      this.cdr.markForCheck();
    }
  }

  private sessionCreateError(err: unknown, step: 'database' | 'backend' = 'backend'): string {
    if (err instanceof HttpErrorResponse && err.status === 409) {
      const body = err.error as { error?: unknown; message?: unknown } | null;
      const message = body?.error ?? body?.message;
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
    const detail = errorMessage(err, '');
    const where =
      step === 'database'
        ? 'Database rejected the session'
        : `Backend unreachable at ${this.apiBaseUrl}`;
    if (!detail) {
      return `Could not create a session. ${where}.`;
    }
    return `Could not create a session. ${where}: ${detail}`;
  }

  private async registerSessionOnBackend(
    sessionId: string,
    studentUploadRequested = false
  ): Promise<void> {
    let headers: HttpHeaders | undefined;
    if (studentUploadRequested) {
      const { data, error } = await this.supabase.auth.getSession();
      if (error) throw error;
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error('You must be signed in to create a share-upload session.');
      headers = new HttpHeaders({ Authorization: `Bearer ${accessToken}` });
    }

    const requestOptions = headers ? { headers } : {};
    await firstValueFrom(
      this.http.post<{ session_id: string }>(
        `${this.apiBaseUrl}/sessions`,
        {
          session_id: sessionId,
          ...(studentUploadRequested ? { student_upload_requested: true } : {}),
        },
        requestOptions
      )
    );
  }

  private async dispatchTeamReviewInvites(sessionId: string): Promise<void> {
    try {
      const sent = await this.sessions.sendTeamReviewSessionInvites(sessionId);
      this.teamInvitesSent.set(sent);
      this.errorMessage = '';
    } catch (err) {
      console.error('[host] failed to send team review invites', err);
      this.teamInvitesSent.set(0);
      const detail = err instanceof Error ? err.message.trim() : '';
      this.errorMessage = detail
        ? `Session is ready, but inviting team members failed: ${detail}`
        : 'Session is ready, but inviting team members failed. You can still share the watch link.';
    }
    this.cdr.markForCheck();
  }

  async acceptSession(): Promise<void> {
    if (!this.sessionId || this.deciding) return;
    this.deciding = true;
    this.errorMessage = '';
    this.cdr.markForCheck();

    try {
      if (this.sessionType() === 'live' && !this.session()?.video_url) throw new Error('Wait for gameplay to be ready.');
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
        if (row.session_type === 'solo_recording' && row.status === 'uploading') {
          this.soloEntry.set(row.student_upload_requested ? 'share' : 'coach-upload');
        }
        this.shareConfirmed.set(!!row.link_shared_at);
        if (row.status === 'live') {
          if (this.isStudentUploadSolo(row)) {
            await this.requestUploadedSoloAutoStart(sessionId);
            return;
          } else {
            await this.router.navigate(['/session', sessionId, 'host-live']);
            return;
          }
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
      this.shareConfirmed.update((confirmed) => confirmed || !!updated.link_shared_at);
      if (updated.status === 'live') {
        if (this.isStudentUploadSolo(updated)) {
          void this.requestUploadedSoloAutoStart(sessionId);
        } else {
          void this.teardownLobby().then(() =>
            this.router.navigate(['/session', sessionId, 'host-live'])
          );
        }
        return;
      }
      if (updated.status === 'awaiting_coach_accept') {
        void this.enterIncomingLobby(updated);
      }
      this.cdr.markForCheck();
    });
  }

  private isStudentUploadSolo(row: ReviewSession): boolean {
    return row.session_type === 'solo_recording' && row.student_upload_requested === true;
  }

  private async requestUploadedSoloAutoStart(sessionId: string): Promise<void> {
    if (this.pendingVisibleAutoStartSessionId === sessionId || this.autoStartInProgress) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      await this.startUploadedSoloReview(sessionId);
      return;
    }

    this.pendingVisibleAutoStartSessionId = sessionId;
    if (typeof document !== 'undefined' && !this.autoStartListenerAttached) {
      document.addEventListener('visibilitychange', this.onAutoStartVisibilityChange);
      this.autoStartListenerAttached = true;
    }
  }

  private async startUploadedSoloReview(sessionId: string): Promise<void> {
    if (this.autoStartInProgress) return;
    this.autoStartInProgress = true;
    try {
      await this.teardownLobby();
      const current = await this.sessions.getSession(sessionId);
      if (!current || current.review_state?.startedAt) return;
      this.session.set(current);
      if (!this.isStudentUploadSolo(current) || current.status !== 'live') return;
      await this.router.navigate(['/session', sessionId, 'host-live']);
    } catch (err) {
      console.error('[host] automatic solo review start failed', err);
    } finally {
      this.pendingVisibleAutoStartSessionId = null;
      this.autoStartInProgress = false;
      this.cdr.markForCheck();
    }
  }

  private removeAutoStartVisibilityListener(): void {
    if (typeof document !== 'undefined' && this.autoStartListenerAttached) {
      document.removeEventListener('visibilitychange', this.onAutoStartVisibilityChange);
    }
    this.autoStartListenerAttached = false;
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
    this.videoDurationSec.set(
      row.duration_seconds != null &&
        Number.isFinite(row.duration_seconds) &&
        row.duration_seconds > 0
        ? row.duration_seconds
        : null
    );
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

  /** Stream Review pre-session: track whether the student has opened the watch link. */
  private async enterStreamLobby(row: ReviewSession): Promise<void> {
    if (this.lobbyJoinedFor === row.id) return;
    this.lobbyJoinedFor = row.id;
    this.playerOnline.set(false);
    this.presentPlayers.set([]);

    const coach = this.auth.user();
    try {
      await this.sessionSync.joinHostLobby(row.id, {
        onPlayerPresence: (online) => {
          this.playerOnline.set(online);
          this.cdr.markForCheck();
        },
        onRosterSync: (roster) => {
          this.presentPlayers.set(roster.filter((p) => p.role === 'player' && !!p.userId));
          this.cdr.markForCheck();
        },
        coach: {
          role: 'coach',
          userId: coach?.id,
          displayName: this.auth.profile()?.display_name ?? 'Coach',
        },
      });
    } catch (err) {
      console.error('[host] Failed to join stream review lobby', err);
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
    this.shareConfirmed.set(false);
    this.showCancelShareConfirmation.set(false);
    this.cancelShareError.set(null);
    this.creating = false;
    this.deciding = false;
    this.declinedNotice = showDeclinedNotice;
    this.errorMessage = '';
    this.hostStep.set('choose-mode');
    this.soloEntry.set(null);
    void this.soloResumable?.cancel().catch((err) => console.error('Could not abort upload while resetting host', err));
    this.soloResumable = null;
    this.selectedSoloFile = null;
    this.uploadingSolo.set(false);
    this.soloUploadPaused.set(false);
    this.soloUploadProgress.set(0);
    this.playerName.set('Player');
    this.videoDurationSec.set(null);
    this.playerOnline.set(false);
    this.presentPlayers.set([]);
    this.streamLobbyActive.set(false);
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
