import {
  Component,
  HostListener,
  Input,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../../auth/auth.service';
import {
  AppNotification,
  isSoloReviewReadyPayload,
  isTeamInvitePayload,
  isTeamReviewStartedPayload,
  SoloSessionExpiringPayload,
  SoloUploadReadyPayload,
  isUnreadNotification,
  notificationBodyText,
} from '../../notifications/notification.model';
import { NotificationsService } from '../../notifications/notifications.service';
import { SessionsService } from '../../sessions/sessions.service';
import { TeamsService } from '../../teams/teams.service';
import { WatchLaterService } from '../../watch-later/watch-later.service';

@Component({
  selector: 'app-header',
  standalone: true,
  imports: [CommonModule, RouterLink, RouterLinkActive],
  templateUrl: './app-header.component.html',
  styleUrl: './app-header.component.css',
})
export class AppHeaderComponent implements OnInit, OnDestroy {
  /** Apply workspace header layout styling. */
  @Input() isWorkspace = false;
  /** Show display name next to the avatar trigger. */
  @Input() showUserName = false;
  /** Show the header account avatar/menu. */
  @Input() showAccount = true;

  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly notificationsApi = inject(NotificationsService);
  private readonly teams = inject(TeamsService);
  private readonly sessions = inject(SessionsService);
  private readonly watchLater = inject(WatchLaterService);

  readonly isLoggedIn = this.auth.isLoggedIn;
  readonly profile = this.auth.profile;
  readonly isCoach = computed(() => this.auth.role() === 'coach');
  readonly isPlayer = computed(() => this.auth.role() === 'player');
  readonly menuOpen = signal(false);
  readonly bellOpen = signal(false);
  readonly unreadCount = this.notificationsApi.unreadCount;
  readonly notifications = signal<AppNotification[]>([]);
  readonly notificationsLoading = signal(false);
  readonly actionBusyId = signal<string | null>(null);
  readonly watchLaterBusyId = signal<string | null>(null);
  /** Session IDs currently saved to Watch Later (for solo_review_ready buttons). */
  readonly watchLaterSavedIds = signal<ReadonlySet<string>>(new Set());

  private notifChannel: RealtimeChannel | null = null;
  private unreadPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onWindowFocus = (): void => {
    void this.refreshUnread();
  };
  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible') void this.refreshUnread();
  };

  readonly displayName = computed(() => {
    const name = this.profile()?.display_name?.trim();
    return name || 'Account';
  });

  readonly avatarInitial = computed(() => {
    const name = this.displayName();
    return name && name !== 'Account' ? name.charAt(0).toUpperCase() : '?';
  });

  ngOnInit(): void {
    void this.bootstrapNotifications();
  }

  ngOnDestroy(): void {
    void this.notificationsApi.removeChannel(this.notifChannel);
    this.notifChannel = null;
    if (this.unreadPollTimer != null) {
      clearInterval(this.unreadPollTimer);
      this.unreadPollTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', this.onWindowFocus);
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
  }

  private async bootstrapNotifications(): Promise<void> {
    const maxWait = 40;
    for (let i = 0; i < maxWait && this.auth.initializing(); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const userId = this.auth.user()?.id;
    if (!userId) return;
    await this.refreshUnread();
    this.notifChannel = this.notificationsApi.subscribeUser(userId, () => {
      void this.refreshUnread();
      if (this.bellOpen()) void this.loadNotifications(false);
    });
    // Fallback when Realtime publication isn't enabled yet.
    this.unreadPollTimer = setInterval(() => void this.refreshUnread(), 20_000);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', this.onWindowFocus);
      document.addEventListener('visibilitychange', this.onVisibility);
    }
  }

  private async refreshUnread(): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) {
      this.notificationsApi.unreadCount.set(0);
      return;
    }
    try {
      this.unreadCount.set(await this.notificationsApi.countUnread(userId));
    } catch (err) {
      console.warn('[header] unread count failed', err);
    }
  }

  async toggleBell(event: Event): Promise<void> {
    event.stopPropagation();
    this.closeMenu();
    const next = !this.bellOpen();
    this.bellOpen.set(next);
    if (next) {
      await this.loadNotifications(true);
    }
  }

  closeBell(): void {
    this.bellOpen.set(false);
  }

  private async loadNotifications(markRead: boolean): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    this.notificationsLoading.set(true);
    try {
      const list = await this.notificationsApi.listForUser(userId);
      this.notifications.set(list);
      await this.syncWatchLaterSaved(userId, list);
      if (markRead && list.some(isUnreadNotification)) {
        await this.notificationsApi.markAllRead(userId);
        this.notifications.set(
          list.map((n) => ({
            ...n,
            readAt: isUnreadNotification(n) ? new Date().toISOString() : n.readAt,
          }))
        );
      }
    } catch (err) {
      console.warn('[header] load notifications failed', err);
    } finally {
      this.notificationsLoading.set(false);
    }
  }

  private async syncWatchLaterSaved(
    userId: string,
    list: AppNotification[]
  ): Promise<void> {
    const soloSessionIds = list
      .filter((n) => this.isSoloReady(n) && isSoloReviewReadyPayload(n.payload))
      .map((n) => (n.payload as { session_id: string }).session_id);
    if (soloSessionIds.length === 0) {
      this.watchLaterSavedIds.set(new Set());
      return;
    }
    try {
      const saved = await this.watchLater.listSavedSessionIds(userId);
      this.watchLaterSavedIds.set(
        new Set(soloSessionIds.filter((id) => saved.has(id)))
      );
    } catch (err) {
      console.warn('[header] sync watch later failed', err);
    }
  }

  async dismissNotification(n: AppNotification): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId) return;
    this.notifications.update((list) => list.filter((row) => row.id !== n.id));
    try {
      await this.notificationsApi.dismiss(n.id, userId);
    } catch (err) {
      console.warn('[header] dismiss notification failed', err);
      await this.loadNotifications(false);
      await this.refreshUnread();
      return;
    }
  }

  isUnread(n: AppNotification): boolean {
    return isUnreadNotification(n);
  }

  isWatchLaterSaved(n: AppNotification): boolean {
    if (!isSoloReviewReadyPayload(n.payload)) return false;
    return this.watchLaterSavedIds().has(n.payload.session_id);
  }

  async saveWatchLater(n: AppNotification): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId || !isSoloReviewReadyPayload(n.payload)) return;
    if (this.isWatchLaterSaved(n) || this.watchLaterBusyId()) return;
    const sessionId = n.payload.session_id;
    this.watchLaterBusyId.set(n.id);
    this.watchLaterSavedIds.update((prev) => {
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
    try {
      await this.watchLater.add(userId, sessionId);
    } catch (err) {
      console.warn('[header] watch later failed', err);
      this.watchLaterSavedIds.update((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    } finally {
      this.watchLaterBusyId.set(null);
    }
  }

  async acceptTeamInvite(n: AppNotification): Promise<void> {
    await this.respondTeamInvite(n, 'accepted');
  }

  async declineTeamInvite(n: AppNotification): Promise<void> {
    await this.respondTeamInvite(n, 'declined');
  }

  private async respondTeamInvite(
    n: AppNotification,
    status: 'accepted' | 'declined'
  ): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId || !isTeamInvitePayload(n.payload) || n.payload.resolved) return;
    if (this.actionBusyId()) return;
    this.actionBusyId.set(n.id);
    try {
      await this.teams.respondToInvite(n.payload.team_id, userId, status);
      this.notifications.update((list) =>
        list.map((row) =>
          row.id === n.id
            ? {
                ...row,
                payload: { ...n.payload, resolved: status },
              }
            : row
        )
      );
    } catch (err) {
      console.warn('[header] team invite response failed', err);
    } finally {
      this.actionBusyId.set(null);
    }
  }

  async openSoloReview(n: AppNotification): Promise<void> {
    if (!isSoloReviewReadyPayload(n.payload)) return;
    this.closeBell();
    await this.router.navigate(['/session', n.payload.session_id, 'watch']);
  }

  async openSoloUploadSessions(n: AppNotification): Promise<void> {
    if (!this.isSoloUploadReady(n) && !this.isSoloSessionExpiring(n)) return;
    this.closeBell();
    const userId = this.auth.user()?.id;
    if (userId && !n.readAt) {
      try {
        await this.notificationsApi.markRead(n.id, userId);
        const readAt = new Date().toISOString();
        this.notifications.update((list) =>
          list.map((row) => (row.id === n.id ? { ...row, readAt } : row))
        );
        await this.refreshUnread();
      } catch (err) {
        console.warn('[header] mark solo upload notification read failed', err);
      }
    }
    await this.router.navigate(['/workspace/sessions']);
  }

  async joinTeamReviewSession(n: AppNotification): Promise<void> {
    if (!isTeamReviewStartedPayload(n.payload)) return;
    const userId = this.auth.user()?.id;
    if (!userId || this.actionBusyId()) return;
    this.actionBusyId.set(n.id);
    try {
      await this.sessions.joinTeamReviewParticipant(n.payload.session_id, userId);
      this.closeBell();
      await this.router.navigate(['/session', n.payload.session_id, 'watch']);
    } catch (err) {
      console.warn('[header] team review join failed', err);
    } finally {
      this.actionBusyId.set(null);
    }
  }

  onNotificationClick(n: AppNotification): void {
    if (n.type === 'solo_session_cancelled') {
      void this.markNotificationReadOnly(n);
    } else if (this.isSoloReady(n)) {
      void this.openSoloReview(n);
    } else if (this.isSoloUploadReady(n)) {
      void this.openSoloUploadSessions(n);
    } else if (this.isSoloSessionExpiring(n)) {
      void this.openSoloUploadSessions(n);
    } else if (this.isTeamReviewStarted(n)) {
      void this.joinTeamReviewSession(n);
    } else if (n.type === 'connected_session_invite') {
      void this.openConnectedSessionInvites(n);
    }
  }

  private async openConnectedSessionInvites(n: AppNotification): Promise<void> {
    if (this.auth.role() !== 'player') return;
    await this.markNotificationReadOnly(n);
    this.closeBell();
    const navigated = await this.router.navigate(['/workspace/coaches']);
    if (!navigated) {
      console.warn('[header] could not open pending connected-session invitation');
    }
  }

  private async markNotificationReadOnly(n: AppNotification): Promise<void> {
    const userId = this.auth.user()?.id;
    if (!userId || n.readAt) return;
    try {
      await this.notificationsApi.markRead(n.id, userId);
      const readAt = new Date().toISOString();
      this.notifications.update((list) =>
        list.map((row) => row.id === n.id ? { ...row, readAt } : row)
      );
      await this.refreshUnread();
    } catch (err) {
      console.warn('[header] mark session cancellation notification read failed', err);
    }
  }

  notificationBody(n: AppNotification): string {
    return notificationBodyText(n);
  }

  isTeamInvite(n: AppNotification): boolean {
    return n.type === 'team_invite' && isTeamInvitePayload(n.payload);
  }

  isSoloReady(n: AppNotification): boolean {
    return n.type === 'solo_review_ready' && isSoloReviewReadyPayload(n.payload);
  }

  isTeamReviewStarted(n: AppNotification): boolean {
    return n.type === 'team_review_started' && isTeamReviewStartedPayload(n.payload);
  }

  isSoloUploadReady(n: AppNotification): n is AppNotification & { payload: SoloUploadReadyPayload } {
    return (
      n.type === 'solo_upload_ready' &&
      typeof (n.payload as Partial<SoloUploadReadyPayload>).session_id === 'string' &&
      typeof (n.payload as Partial<SoloUploadReadyPayload>).student_name === 'string'
    );
  }

  isSoloSessionExpiring(
    n: AppNotification
  ): n is AppNotification & { payload: SoloSessionExpiringPayload } {
    const payload = n.payload as Partial<SoloSessionExpiringPayload>;
    return (
      n.type === 'solo_session_expiring' &&
      typeof payload.session_id === 'string' &&
      typeof payload.student_name === 'string' &&
      typeof payload.hours_left === 'number'
    );
  }

  inviteResolved(n: AppNotification): 'accepted' | 'declined' | null {
    if (!isTeamInvitePayload(n.payload)) return null;
    return n.payload.resolved ?? null;
  }

  formatWhen(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  toggleMenu(event: Event): void {
    event.stopPropagation();
    this.closeBell();
    this.menuOpen.update((open) => !open);
  }

  closeMenu(): void {
    this.menuOpen.set(false);
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.menuOpen()) this.closeMenu();
    if (this.bellOpen()) this.closeBell();
  }

  async logout(): Promise<void> {
    this.closeMenu();
    this.closeBell();
    await this.auth.logout();
    await this.router.navigate(['/']);
  }
}
