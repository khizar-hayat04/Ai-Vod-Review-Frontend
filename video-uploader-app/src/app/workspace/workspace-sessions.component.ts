import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { SessionType } from '../sessions/session.model';
import {
  CoachPendingSoloSession,
  CoachSessionStatistics,
  CoachSessionStatsPeriod,
  CoachSessionsPageData,
  CoachWorkspaceSession,
} from './workspace.model';
import { WorkspaceService } from './workspace.service';

@Component({
  selector: 'app-workspace-sessions',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './workspace-sessions.component.html',
  styleUrl: './workspace-sessions.component.css',
})
export class WorkspaceSessionsComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly unreadySessions = signal<CoachPendingSoloSession[]>([]);
  readonly readySessions = signal<CoachPendingSoloSession[]>([]);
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
  private channel: RealtimeChannel | null = null;
  private loadVersion = 0;
  private statisticsVersion = 0;

  ngOnInit(): void {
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
    void this.load();
  }

  ngOnDestroy(): void {
    void this.workspace.removeChannel(this.channel);
    this.channel = null;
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
      const [sessions, page] = await Promise.all([
        this.workspace.listPendingSoloSessions(coachId),
        this.loadSessionsPage(coachId, this.recentPage()),
        this.loadStatistics(coachId),
      ]);
      if (version !== this.loadVersion) return;
      this.unreadySessions.set(sessions.unready);
      this.readySessions.set(sessions.ready);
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

  requestCancelSession(sessionId: string): void {
    if (this.cancellingSessionId()) return;
    this.cancelError.set(null);
    this.cancelSessionId.set(sessionId);
  }

  closeCancelDialog(): void {
    if (this.cancellingSessionId()) return;
    this.cancelSessionId.set(null);
    this.cancelError.set(null);
  }

  async confirmCancelSession(): Promise<void> {
    const sessionId = this.cancelSessionId();
    if (!sessionId || this.cancellingSessionId()) return;
    this.cancellingSessionId.set(sessionId);
    this.cancelError.set(null);
    try {
      await this.workspace.cancelUnreadySoloSession(sessionId);
      this.unreadySessions.update((sessions) =>
        sessions.filter((session) => session.sessionId !== sessionId)
      );
      this.cancelSessionId.set(null);
      void this.load(false);
    } catch (err) {
      console.error('[workspace] pending solo session cancellation failed', err);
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
}
