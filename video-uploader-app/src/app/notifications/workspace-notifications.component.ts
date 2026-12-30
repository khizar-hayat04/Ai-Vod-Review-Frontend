import { CommonModule } from '@angular/common';
import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { SessionsService } from '../sessions/sessions.service';
import {
  AppNotification,
  isSoloReviewReadyPayload,
  isTeamReviewStartedPayload,
  isUnreadNotification,
  notificationBodyText,
} from './notification.model';
import { NotificationsService } from './notifications.service';

const PAGE_SIZE = 30;

@Component({
  selector: 'app-workspace-notifications',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './workspace-notifications.component.html',
  styleUrl: './workspace-notifications.component.css',
})
export class WorkspaceNotificationsComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly notificationsApi = inject(NotificationsService);
  private readonly sessions = inject(SessionsService);
  private readonly router = inject(Router);

  readonly notifications = signal<AppNotification[]>([]);
  readonly selectedTab = signal<'all' | 'unread'>('all');
  readonly loading = signal(true);
  readonly loadingMore = signal(false);
  readonly markingAllRead = signal(false);
  readonly error = signal<string | null>(null);
  readonly hasMore = signal(false);
  private channel: RealtimeChannel | null = null;
  private requestVersion = 0;
  private loadedLimit = PAGE_SIZE;

  ngOnInit(): void {
    const userId = this.auth.user()?.id;
    if (!userId) {
      this.loading.set(false);
      this.error.set('You must be signed in to view notifications.');
      return;
    }
    this.channel = this.notificationsApi.subscribeUser(userId, () => {
      void this.refreshLoadedNotifications();
    });
    void this.loadFirstPage();
  }

  ngOnDestroy(): void {
    void this.notificationsApi.removeChannel(this.channel);
    this.channel = null;
  }

  async selectTab(tab: 'all' | 'unread'): Promise<void> {
    if (this.selectedTab() === tab) return;
    this.selectedTab.set(tab);
    await this.loadFirstPage();
  }

  async loadMore(): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId || this.loadingMore() || !this.hasMore()) return;
    this.loadingMore.set(true);
    this.error.set(null);
    try {
      const next = await this.notificationsApi.listHistoryPage(
        userId,
        this.notifications().length,
        PAGE_SIZE,
        this.selectedTab() === 'unread'
      );
      this.notifications.update((rows) => {
        const existingIds = new Set(rows.map((row) => row.id));
        return [...rows, ...next.filter((row) => !existingIds.has(row.id))];
      });
      this.loadedLimit = this.notifications().length;
      this.hasMore.set(next.length === PAGE_SIZE);
    } catch (err) {
      console.error('[notifications] load more failed', err);
      this.error.set('Could not load more notifications. Please try again.');
    } finally {
      this.loadingMore.set(false);
    }
  }

  async markAllAsRead(): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId || this.markingAllRead()) return;
    this.markingAllRead.set(true);
    this.error.set(null);
    try {
      await this.notificationsApi.markAllHistoryRead(userId);
      const readAt = new Date().toISOString();
      this.notifications.update((rows) =>
        rows.map((row) =>
          isUnreadNotification(row) ? { ...row, readAt } : row
        )
      );
      if (this.selectedTab() === 'unread') {
        this.notifications.set([]);
        this.hasMore.set(false);
      }
    } catch (err) {
      console.error('[notifications] mark all as read failed', err);
      this.error.set('Could not mark notifications as read. Please try again.');
    } finally {
      this.markingAllRead.set(false);
    }
  }

  async openNotification(notification: AppNotification): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    if (!notification.readAt) {
      try {
        await this.notificationsApi.markRead(notification.id, userId);
        const readAt = new Date().toISOString();
        this.notifications.update((rows) =>
          rows.map((row) => row.id === notification.id ? { ...row, readAt } : row)
        );
      } catch (err) {
        console.error('[notifications] mark read failed', err);
        this.error.set('Could not mark this notification as read.');
        return;
      }
    }

    if (notification.type === 'connected_session_invite') {
      if (this.auth.role() !== 'player') {
        await this.navigateToWorkspaceFallback();
        return;
      }
      if (!(await this.router.navigate(['/workspace/coaches']))) {
        await this.navigateToWorkspaceFallback();
      }
      return;
    }

    if (
      notification.type === 'solo_review_ready' &&
      isSoloReviewReadyPayload(notification.payload)
    ) {
      if (this.auth.role() !== 'player') {
        await this.navigateToWorkspaceFallback();
        return;
      }
      try {
        const session = await this.sessions.getSession(notification.payload.session_id);
        if (session) {
          if (await this.router.navigate(['/session', session.id, 'watch'])) return;
        }
      } catch (err) {
        console.warn('[notifications] review session is unavailable', err);
      }
      await this.navigateToWorkspaceFallback();
      return;
    }

    if (
      notification.type === 'solo_upload_ready' ||
      notification.type === 'gameplay_submission_received' ||
      notification.type === 'solo_session_expiring'
    ) {
      if (!(await this.router.navigate(['/workspace/sessions']))) {
        await this.navigateToWorkspaceFallback();
      }
      return;
    }

    if (
      notification.type === 'team_review_started' &&
      isTeamReviewStartedPayload(notification.payload)
    ) {
      if (this.auth.role() !== 'player') {
        await this.navigateToWorkspaceFallback();
        return;
      }
      try {
        const session = await this.sessions.joinTeamReviewParticipant(
          notification.payload.session_id,
          userId
        );
        if (await this.router.navigate(['/session', session.id, 'watch'])) return;
      } catch (err) {
        console.warn('[notifications] team review session is unavailable', err);
      }
      await this.navigateToWorkspaceFallback();
    }
  }

  body(notification: AppNotification): string {
    return notificationBodyText(notification);
  }

  actionLabel(notification: AppNotification): string | null {
    if (notification.type === 'connected_session_invite') {
      return 'View pending invitation';
    }
    return notification.type === 'solo_upload_ready' ||
      notification.type === 'gameplay_submission_received'
      ? 'Open Coach Workspace Sessions'
      : null;
  }

  isUnread(notification: AppNotification): boolean {
    return isUnreadNotification(notification);
  }

  hasUnread(): boolean {
    return this.notifications().some(isUnreadNotification);
  }

  timeAgo(iso: string): string {
    const timestamp = Date.parse(iso);
    if (!Number.isFinite(timestamp)) return '';
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (elapsedSeconds < 60) return 'just now';
    const minutes = Math.floor(elapsedSeconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    const weeks = Math.floor(days / 7);
    if (weeks < 5) return `${weeks}w ago`;
    const months = Math.floor(days / 30);
    if (months < 12) return `${months}mo ago`;
    return `${Math.floor(days / 365)}y ago`;
  }

  private async loadFirstPage(): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    const version = ++this.requestVersion;
    this.loading.set(true);
    this.error.set(null);
    this.loadedLimit = PAGE_SIZE;
    try {
      const rows = await this.notificationsApi.listHistoryPage(
        userId,
        0,
        PAGE_SIZE,
        this.selectedTab() === 'unread'
      );
      if (version !== this.requestVersion) return;
      this.notifications.set(rows);
      this.hasMore.set(rows.length === PAGE_SIZE);
    } catch (err) {
      if (version !== this.requestVersion) return;
      console.error('[notifications] load failed', err);
      this.error.set('Could not load notifications. Please try again.');
    } finally {
      if (version === this.requestVersion) this.loading.set(false);
    }
  }

  private async refreshLoadedNotifications(): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    const version = ++this.requestVersion;
    try {
      const rows = await this.notificationsApi.listHistoryPage(
        userId,
        0,
        Math.max(PAGE_SIZE, this.loadedLimit),
        this.selectedTab() === 'unread'
      );
      if (version !== this.requestVersion) return;
      this.notifications.set(rows);
      this.hasMore.set(rows.length >= Math.max(PAGE_SIZE, this.loadedLimit));
    } catch (err) {
      console.warn('[notifications] realtime refresh failed', err);
    }
  }

  private async navigateToWorkspaceFallback(): Promise<void> {
    await this.router.navigate(
      this.auth.role() === 'coach' ? ['/workspace/sessions'] : ['/workspace']
    );
  }
}
