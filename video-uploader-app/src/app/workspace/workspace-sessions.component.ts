import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { SessionType } from '../sessions/session.model';
import { SessionsService } from '../sessions/sessions.service';
import { SoloReviewStateService } from '../session/solo-review-state.service';
import { ConnectedStudentsInviteComponent } from '../session/connected-students-invite.component';
import {
  CoachPendingSoloSession,
  CoachSessionStatistics,
  CoachSessionStatsPeriod,
  CoachSessionsPageData,
  CoachReceivedGameplaySubmission,
  CoachWorkspaceSession,
} from './workspace.model';
import { WorkspaceService } from './workspace.service';

// Keep in sync with EXPIRY_HOURS in the backend's web_app.py.
const EXPIRY_HOURS = 48;

@Component({
  selector: 'app-workspace-sessions',
  standalone: true,
  imports: [CommonModule, ConnectedStudentsInviteComponent],
  templateUrl: './workspace-sessions.component.html',
  styleUrl: './workspace-sessions.component.css',
})
export class WorkspaceSessionsComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly workspace = inject(WorkspaceService);
  private readonly sessions = inject(SessionsService);
  private readonly soloReview = inject(SoloReviewStateService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly unreadySessions = signal<CoachPendingSoloSession[]>([]);
  readonly readySessions = signal<CoachPendingSoloSession[]>([]);
  readonly receivedGameplaySubmissions = signal<CoachReceivedGameplaySubmission[]>([]);
  readonly savedPausedSessions = signal<CoachWorkspaceSession[]>([]);
  readonly recentSessions = signal<CoachWorkspaceSession[]>([]);
  readonly recentPage = signal(1);
  readonly recentSessionCount = signal(0);
  readonly recentPageSize = signal(10);
  readonly statistics = signal<CoachSessionStatistics | null>(null);
  readonly statisticsPeriod = signal<CoachSessionStatsPeriod>('all_time');
  readonly statisticsLoading = signal(true);
  readonly statisticsError = signal<string | null>(null);
  readonly startingSessionId = signal<string | null>(null);
  readonly cancelSessionId = signal<string | null>(null);
  readonly cancellingSessionId = signal<string | null>(null);
  readonly cancelError = signal<string | null>(null);
  readonly cancellingReadySession = signal(false);
  readonly readyCancelReason = signal('');
  readonly continueError = signal<string | null>(null);
  readonly workspaceNotice = signal<string | null>(null);
  readonly continuingSessionId = signal<string | null>(null);
  readonly dismissingSessionId = signal<string | null>(null);
  readonly dismissError = signal<string | null>(null);
  readonly removeSessionId = signal<string | null>(null);
  readonly removingSessionId = signal<string | null>(null);
  readonly removeError = signal<string | null>(null);
  readonly finishingSessionId = signal<string | null>(null);
  readonly finishError = signal<string | null>(null);
  readonly finishedReview = signal<{ link: string; message: string; sessionId: string } | null>(null);
  readonly shareCopyError = signal<string | null>(null);
  readonly countdownNow = signal(Date.now());
  private channel: RealtimeChannel | null = null;
  private submissionChannel: RealtimeChannel | null = null;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private loadVersion = 0;
  private statisticsVersion = 0;

  ngOnInit(): void {
    const notice = typeof window !== 'undefined' ? window.history.state?.workspaceNotice : null;
    if (typeof notice === 'string') this.workspaceNotice.set(notice);
    this.countdownTimer = setInterval(() => this.countdownNow.set(Date.now()), 60_000);
    const coachId = this.auth.user()?.id;
    if (!coachId) {
      this.error.set('You must be signed in as a coach.');
      this.loading.set(false);
      return;
    }

    this.channel = this.workspace.subscribeToPendingSoloSessions(
      coachId,
      () => void this.load(false)
    );
    this.submissionChannel = this.workspace.subscribeToReceivedGameplaySubmissions(
      coachId,
      () => void this.load(false)
    );
    void this.load();
  }

  ngOnDestroy(): void {
    void this.workspace.removeChannel(this.channel);
    void this.workspace.removeChannel(this.submissionChannel);
    this.channel = null;
    this.submissionChannel = null;
    if (this.countdownTimer != null) clearInterval(this.countdownTimer);
    this.countdownTimer = null;
  }

  async load(showLoading = true): Promise<void> {
    const coachId = this.auth.user()?.id;
    if (!coachId) {
      this.error.set('You must be signed in as a coach.');
      this.loading.set(false);
      return;
    }

    const version = ++this.loadVersion;
    if (showLoading) this.loading.set(true);
    this.error.set(null);
    try {
      const [sessions, page, , submissions] = await Promise.all([
        this.workspace.listPendingSoloSessions(coachId),
        this.loadSessionsPage(coachId, this.recentPage()),
        this.loadStatistics(coachId),
        this.workspace.listReceivedGameplaySubmissions(coachId),
      ]);
      if (version !== this.loadVersion) return;
      this.unreadySessions.set(sessions.unready);
      this.readySessions.set(sessions.ready);
      this.receivedGameplaySubmissions.set(submissions);
      this.setHistoryPage(page);
    } catch (err) {
      if (version !== this.loadVersion) return;
      console.error('[workspace] pending solo sessions load failed', err);
      this.error.set(errorMessage(err, 'Failed to load sessions.'));
    } finally {
      if (version === this.loadVersion) this.loading.set(false);
    }
  }

  private async loadSessionsPage(coachId: string, pageNumber: number): Promise<CoachSessionsPageData> {
    let page = await this.workspace.listCoachSessionsPage(coachId, pageNumber);
    const totalPages = Math.max(1, Math.ceil(page.recentSessionCount / page.recentPageSize));
    if (page.recentPage > totalPages) {
      page = await this.workspace.listCoachSessionsPage(coachId, totalPages);
    }
    return page;
  }

  private setHistoryPage(page: CoachSessionsPageData): void {
    this.savedPausedSessions.set(page.continueSessions);
    this.recentSessions.set(page.recentSessions);
    this.recentSessionCount.set(page.recentSessionCount);
    this.recentPageSize.set(page.recentPageSize);
    this.recentPage.set(page.recentPage);
  }

  private async loadStatistics(coachId = this.auth.user()?.id ?? null): Promise<void> {
    if (!coachId) return;
    const version = ++this.statisticsVersion;
    this.statisticsLoading.set(true);
    this.statisticsError.set(null);
    try {
      const statistics = await this.workspace.getCoachSessionStatistics(
        coachId,
        this.statisticsPeriod()
      );
      if (version === this.statisticsVersion) this.statistics.set(statistics);
    } catch (err) {
      if (version !== this.statisticsVersion) return;
      console.error('[workspace] session statistics failed', err);
      this.statisticsError.set(errorMessage(err, 'Could not load session statistics.'));
    } finally {
      if (version === this.statisticsVersion) this.statisticsLoading.set(false);
    }
  }

  async setStatisticsPeriod(event: Event): Promise<void> {
    const value = (event.target as HTMLSelectElement).value;
    if (value !== 'all_time' && value !== 'this_month' && value !== 'last_30_days') return;
    this.statisticsPeriod.set(value);
    await this.loadStatistics();
  }

  async goToRecentPage(page: number): Promise<void> {
    const totalPages = this.totalRecentPages();
    if (page < 1 || page > totalPages || page === this.recentPage() || this.loading()) return;
    const coachId = this.auth.user()?.id;
    if (!coachId) return;

    const version = ++this.loadVersion;
    this.loading.set(true);
    this.error.set(null);
    try {
      const history = await this.loadSessionsPage(coachId, page);
      if (version === this.loadVersion) this.setHistoryPage(history);
    } catch (err) {
      if (version !== this.loadVersion) return;
      console.error('[workspace] recent sessions page failed', err);
      this.error.set(errorMessage(err, 'Failed to load sessions.'));
    } finally {
      if (version === this.loadVersion) this.loading.set(false);
    }
  }

  totalRecentPages(): number {
    return Math.max(1, Math.ceil(this.recentSessionCount() / this.recentPageSize()));
  }

  visibleRecentPages(): number[] {
    const total = this.totalRecentPages();
    const first = Math.max(1, Math.min(this.recentPage() - 2, total - 4));
    return Array.from({ length: Math.min(5, total) }, (_, index) => first + index);
  }

  async startSession(sessionId: string): Promise<void> {
    if (this.startingSessionId()) return;
    this.startingSessionId.set(sessionId);
    try {
      const navigated = await this.router.navigate(['/session', sessionId, 'host-live']);
      if (!navigated) {
        this.error.set('Could not open this session. Try again.');
        this.startingSessionId.set(null);
      }
    } catch (err) {
      console.error('[workspace] failed to open ready solo session', err);
      this.error.set(errorMessage(err, 'Could not open this session. Try again.'));
      this.startingSessionId.set(null);
    }
  }

  async reviewGameplaySubmission(submissionId: string): Promise<void> {
    if (this.startingSessionId()) return;
    this.startingSessionId.set(submissionId);
    try {
      const sessionId = await this.workspace.openGameplaySubmissionReview(submissionId);
      const navigated = await this.router.navigate(['/session', sessionId, 'host-live']);
      if (!navigated) this.error.set('Could not open this gameplay. Try again.');
    } catch (err) {
      console.error('[workspace] gameplay review open failed', err);
      this.error.set(errorMessage(err, 'Could not open this gameplay. Try again.'));
    } finally {
      this.startingSessionId.set(null);
    }
  }

  async dismissExpiredReadySession(sessionId: string): Promise<void> {
    if (this.dismissingSessionId()) return;
    this.dismissError.set(null);
    this.dismissingSessionId.set(sessionId);
    try {
      await this.workspace.dismissExpiredReadySoloSession(sessionId);
      this.readySessions.update((sessions) =>
        sessions.filter((session) => session.sessionId !== sessionId)
      );
      await this.load(false);
    } catch (err) {
      console.error('[workspace] expired Ready session dismissal failed', err);
      this.dismissError.set(this.dismissRequestError(err));
      await this.load(false);
    } finally {
      this.dismissingSessionId.set(null);
    }
  }

  dismissWorkspaceNotice(): void {
    this.workspaceNotice.set(null);
  }

  async continueSession(sessionId: string): Promise<void> {
    if (this.continuingSessionId()) return;
    this.continueError.set(null);
    this.continuingSessionId.set(sessionId);
    try {
      const newSessionId = await this.workspace.continueSavedSoloSession(sessionId);
      const navigated = await this.router.navigate(['/session', newSessionId, 'host-live']);
      if (!navigated) {
        this.continueError.set('This session can no longer be continued.');
        this.continuingSessionId.set(null);
        await this.load(false);
      }
    } catch (err) {
      console.error('[workspace] saved solo session continuation failed', err);
      this.continueError.set('This session can no longer be continued.');
      this.continuingSessionId.set(null);
      await this.load(false);
    }
  }

  requestRemovePausedSession(sessionId: string): void {
    if (this.removingSessionId() || this.finishingSessionId() || this.continuingSessionId()) return;
    this.removeError.set(null);
    this.removeSessionId.set(sessionId);
  }

  closeRemoveDialog(): void {
    if (this.removingSessionId()) return;
    this.removeSessionId.set(null);
    this.removeError.set(null);
  }

  async confirmRemovePausedSession(): Promise<void> {
    const sessionId = this.removeSessionId();
    if (!sessionId || this.removingSessionId()) return;
    this.removingSessionId.set(sessionId);
    this.removeError.set(null);
    try {
      await this.workspace.discardPausedRecordSession(sessionId);
      this.removeSessionId.set(null);
      await this.load(false);
    } catch (err) {
      console.error('[workspace] paused Record session removal failed', err);
      this.removeError.set(errorMessage(err, 'Could not remove this session.'));
    } finally {
      this.removingSessionId.set(null);
    }
  }

  async finishPausedSession(sessionId: string): Promise<void> {
    if (this.finishingSessionId() || this.removingSessionId() || this.continuingSessionId()) return;
    this.finishingSessionId.set(sessionId);
    this.finishError.set(null);
    this.shareCopyError.set(null);
    try {
      const session = await this.sessions.getSession(sessionId);
      const state = session?.review_state;
      if (
        !session ||
        session.session_type !== 'solo_recording' ||
        session.status !== 'live' ||
        state?.pauseUsed !== true ||
        state.sessionPaused !== true ||
        !state.continueLaterSavedAt ||
        state.endedAt ||
        state.continuedTo ||
        !session.narration_video_url?.trim()
      ) {
        throw new Error('This paused session can no longer be finished.');
      }

      const link = this.sessions.playerReviewLink(sessionId);
      if (!link) throw new Error('Could not generate the review link.');

      const durationSeconds = Number(state.durationSeconds ?? session.duration_seconds ?? 0);
      if (!Number.isFinite(durationSeconds)) {
        throw new Error('Could not read the saved session duration.');
      }

      this.soloReview.begin(session);
      await this.soloReview.finish(sessionId, durationSeconds);
      await this.sessions.saveCoachingDuration(sessionId, durationSeconds);
      const updated = await this.sessions.updateStatus(sessionId, 'reviewing', 'live');

      const message = !updated.player_id
        ? 'No student is attached to this session. Send this link to the student so they can view the review.'
        : this.sessions.lastSoloNotifyError
          ? 'Your review has been saved, but the student could not be notified. Send them this link so they can view the review.'
          : 'Your review has been saved and the student has been notified. They can view it using this link.';
      this.finishedReview.set({ link, message, sessionId });
      await this.load(false);
    } catch (err) {
      console.error('[workspace] paused Record session finish failed', err);
      this.finishError.set(errorMessage(err, 'Could not finish this session.'));
    } finally {
      this.finishingSessionId.set(null);
    }
  }

  async copyFinishedReviewLink(): Promise<void> {
    const link = this.finishedReview()?.link;
    if (!link) return;
    this.shareCopyError.set(null);
    try {
      await navigator.clipboard.writeText(link);
    } catch (err) {
      console.error('[workspace] review link copy failed', err);
      this.shareCopyError.set('Could not copy the link. You can copy it from the field above.');
    }
  }

  closeFinishedReview(): void {
    this.finishedReview.set(null);
    this.shareCopyError.set(null);
  }

  requestCancelSession(sessionId: string): void {
    if (this.cancellingSessionId()) return;
    this.cancelError.set(null);
    this.cancellingReadySession.set(false);
    this.readyCancelReason.set('');
    this.cancelSessionId.set(sessionId);
  }

  requestCancelReadySession(sessionId: string): void {
    if (this.cancellingSessionId() || this.isExpiredReadySession(
      this.readySessions().find((session) => session.sessionId === sessionId)?.videoUploadedAt ?? null
    )) return;
    this.cancelError.set(null);
    this.cancellingReadySession.set(true);
    this.readyCancelReason.set('');
    this.cancelSessionId.set(sessionId);
  }

  setReadyCancelReason(event: Event): void {
    this.readyCancelReason.set((event.target as HTMLTextAreaElement).value);
  }

  readyCancelReasonIsValid(): boolean {
    const length = Array.from(this.readyCancelReason().trim()).length;
    return length >= 1 && length <= 300;
  }

  readyCancelReasonLength(): number {
    return Array.from(this.readyCancelReason()).length;
  }

  closeCancelDialog(): void {
    if (this.cancellingSessionId()) return;
    this.cancelSessionId.set(null);
    this.cancelError.set(null);
    this.cancellingReadySession.set(false);
    this.readyCancelReason.set('');
  }

  async confirmCancelSession(): Promise<void> {
    const sessionId = this.cancelSessionId();
    if (!sessionId || this.cancellingSessionId()) return;
    const readyCancel = this.cancellingReadySession();
    const reason = this.readyCancelReason().trim();
    const reasonLength = Array.from(reason).length;
    if (readyCancel && (reasonLength < 1 || reasonLength > 300)) return;
    this.cancellingSessionId.set(sessionId);
    this.cancelError.set(null);
    try {
      if (readyCancel) {
        const notified = await this.workspace.cancelReadySoloSession(sessionId, reason);
        this.readySessions.update((sessions) =>
          sessions.filter((session) => session.sessionId !== sessionId)
        );
        if (!notified) {
          this.workspaceNotice.set("Session cancelled, but we couldn't notify the student.");
        }
      } else {
        await this.workspace.cancelUnreadySoloSession(sessionId);
        this.unreadySessions.update((sessions) =>
          sessions.filter((session) => session.sessionId !== sessionId)
        );
      }
      this.cancelSessionId.set(null);
      this.cancellingReadySession.set(false);
      this.readyCancelReason.set('');
      void this.load(false);
    } catch (err) {
      console.error('[workspace] solo session cancellation failed', err);
      this.cancelError.set(this.cancelRequestError(err));
      await this.load(false);
    } finally {
      this.cancellingSessionId.set(null);
    }
  }

  createdLabel(iso: string): string {
    return `Created ${this.timeAgo(iso)}`;
  }

  uploadedLabel(iso: string | null): string {
    return iso ? `Uploaded ${this.timeAgo(iso)}` : 'Uploaded earlier';
  }

  receivedLabel(iso: string): string {
    const receivedAt = new Date(iso);
    return Number.isFinite(receivedAt.getTime())
      ? `Received ${receivedAt.toLocaleString()}`
      : 'Received time unavailable';
  }

  expiryLabel(iso: string | null): string | null {
    if (!iso) return null;
    const uploadedAt = Date.parse(iso);
    if (!Number.isFinite(uploadedAt)) return null;
    return this.countdownLabel(uploadedAt + EXPIRY_HOURS * 60 * 60 * 1000);
  }

  isExpiredReadySession(iso: string | null): boolean {
    if (!iso) return false;
    const uploadedAt = Date.parse(iso);
    return Number.isFinite(uploadedAt) &&
      uploadedAt + EXPIRY_HOURS * 60 * 60 * 1000 <= this.countdownNow();
  }

  pausedExpiryLabel(iso: string | null): string | null {
    if (!iso) return null;
    const expiresAt = Date.parse(iso);
    if (!Number.isFinite(expiresAt)) return null;
    return this.countdownLabel(expiresAt);
  }

  pausedLabel(iso: string | null): string {
    return iso ? `Paused ${this.timeAgo(iso)}` : 'Paused time unknown';
  }

  isPausedExpiryWarning(iso: string | null): boolean {
    if (!iso) return false;
    const expiresAt = Date.parse(iso);
    return Number.isFinite(expiresAt) &&
      expiresAt - this.countdownNow() < 6 * 60 * 60 * 1000;
  }

  private countdownLabel(expiresAt: number): string {
    const remainingMs = expiresAt - this.countdownNow();
    if (remainingMs <= 0) return 'Expired, removal pending';
    const minutes = Math.ceil(remainingMs / 60_000);
    const hoursLeft = Math.floor(minutes / 60);
    const minutesLeft = minutes % 60;
    return `${hoursLeft}h ${minutesLeft}m left`;
  }

  isExpiryWarning(iso: string | null): boolean {
    if (!iso) return false;
    const uploadedAt = Date.parse(iso);
    if (!Number.isFinite(uploadedAt)) return false;
    const remainingMs = uploadedAt + EXPIRY_HOURS * 60 * 60 * 1000 - this.countdownNow();
    return remainingMs < 6 * 60 * 60 * 1000;
  }

  formatDuration(seconds: number | null): string | null {
    if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const remainingSeconds = total % 60;
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) {
      return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
    }
    return `${remainingSeconds}s`;
  }

  historyDuration(seconds: number | null): string {
    return this.formatDuration(seconds) ?? '—';
  }

  submissionDuration(seconds: number | null): string {
    return this.formatDuration(seconds) ?? 'Duration unavailable';
  }

  coachingHours(seconds: number): string {
    return `${(Math.max(0, seconds) / 3600).toFixed(1)}h`;
  }

  sessionTypeLabel(type: SessionType): string {
    switch (type) {
      case 'solo_recording':
        return 'Record Session';
      case 'live':
        return 'Live Session';
      case 'stream_review':
        return 'Stream Review';
      case 'team_review':
        return 'Team Review';
      case 'live_watch':
        return 'Live Watch';
      default:
        return 'Session';
    }
  }

  formatDate(iso: string): string {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return 'Unknown date';
    return date.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  countLabel(count: number, singular: string, plural: string): string {
    return count === 1 ? `1 ${singular}` : `${count} ${plural}`;
  }

  private timeAgo(iso: string): string {
    const timestamp = Date.parse(iso);
    if (!Number.isFinite(timestamp)) return 'time unknown';
    const minutes = Math.floor(Math.max(0, Date.now() - timestamp) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days === 1) return '1 day ago';
    if (days < 14) return `${days} days ago`;
    return new Date(timestamp).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  private cancelRequestError(err: unknown): string {
    if (
      err instanceof HttpErrorResponse &&
      err.error &&
      typeof err.error === 'object' &&
      typeof err.error.error === 'string' &&
      err.error.error.trim()
    ) {
      return err.error.error.trim();
    }
    return errorMessage(err, 'Could not cancel this session.');
  }

  private dismissRequestError(err: unknown): string {
    if (
      err instanceof HttpErrorResponse &&
      err.error &&
      typeof err.error === 'object' &&
      typeof err.error.error === 'string' &&
      err.error.error.trim()
    ) {
      return err.error.error.trim();
    }
    return errorMessage(err, 'Could not dismiss this session.');
  }
}
