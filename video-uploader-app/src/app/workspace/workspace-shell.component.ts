import { Component, HostListener, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { WorkspaceService } from './workspace.service';

export type WorkspaceNavIcon =
  | 'users'
  | 'sessions'
  | 'calendar'
  | 'teams'
  | 'trend'
  | 'coaches'
  | 'watch-later'
  | 'gameplays'
  | 'profile'
  | 'notes'
  | 'notifications';

interface SidebarItem {
  label: string;
  link: string;
  icon: WorkspaceNavIcon;
  exact?: boolean;
}

@Component({
  selector: 'app-workspace-shell',
  standalone: true,
  imports: [CommonModule, RouterOutlet, RouterLink, RouterLinkActive, AppHeaderComponent],
  templateUrl: './workspace-shell.component.html',
  styleUrl: './workspace-shell.component.css',
})
export class WorkspaceShellComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly workspace = inject(WorkspaceService);
  private readonly notificationsApi = inject(NotificationsService);

  readonly accountMenuOpen = signal(false);
  readonly readySessionCount = signal(0);
  readonly unreadNotificationCount = this.notificationsApi.unreadCount;
  private pendingSessionsChannel: RealtimeChannel | null = null;
  private readyCountVersion = 0;

  ngOnInit(): void {
    const coachId = this.auth.user()?.id;
    if (!coachId || !this.isCoach()) return;
    this.pendingSessionsChannel = this.workspace.subscribeToPendingSoloSessions(
      coachId,
      () => void this.refreshReadySessionCount(coachId),
      'workspace-sidebar'
    );
    void this.refreshReadySessionCount(coachId);
  }

  ngOnDestroy(): void {
    void this.workspace.removeChannel(this.pendingSessionsChannel);
    this.pendingSessionsChannel = null;
  }

  readonly isCoach = computed(() => this.auth.role() === 'coach');
  readonly isPlayer = computed(() => this.auth.role() === 'player');

  readonly displayName = computed(() => {
    const name = this.auth.profile()?.display_name?.trim();
    return name || 'Account';
  });

  readonly avatarInitial = computed(() => {
    const name = this.displayName();
    return name && name !== 'Account' ? name.charAt(0).toUpperCase() : '?';
  });

  readonly coachNav: SidebarItem[] = [
    { label: 'Students', link: '/workspace/students', icon: 'users' },
    { label: 'Sessions', link: '/workspace/sessions', icon: 'sessions' },
    { label: 'Notifications', link: '/workspace/notifications', icon: 'notifications' },
    { label: 'Calendar', link: '/workspace/calendar', icon: 'calendar' },
    { label: 'Teams', link: '/workspace/teams', icon: 'teams' },
    { label: 'Student Improvement', link: '/workspace/improvement', icon: 'trend' },
  ];

  readonly playerNav: SidebarItem[] = [
    { label: 'My Coaches', link: '/workspace/coaches', icon: 'coaches' },
    { label: 'Notifications', link: '/workspace/notifications', icon: 'notifications' },
    { label: 'Watch Later', link: '/workspace/watch-later', icon: 'watch-later' },
    { label: 'Gameplays', link: '/workspace/gameplays', icon: 'gameplays' },
    { label: 'My Teams', link: '/workspace/teams', icon: 'teams' },
    { label: 'Personal Notes', link: '/workspace/notes', icon: 'notes' },
  ];

  readonly navItems = computed(() =>
    this.isCoach() ? this.coachNav : this.isPlayer() ? this.playerNav : []
  );

  private async refreshReadySessionCount(coachId: string): Promise<void> {
    const version = ++this.readyCountVersion;
    try {
      const sessions = await this.workspace.listPendingSoloSessions(coachId);
      if (version === this.readyCountVersion) {
        this.readySessionCount.set(sessions.ready.length);
      }
    } catch (err) {
      console.warn('[workspace] ready session badge refresh failed', err);
    }
  }

  readonly workspaceLabel = computed(() =>
    this.isCoach() ? 'COACH WORKSPACE' : 'PLAYER WORKSPACE'
  );

  toggleAccountMenu(event: Event): void {
    event.stopPropagation();
    this.accountMenuOpen.update((open) => !open);
  }

  closeAccountMenu(): void {
    this.accountMenuOpen.set(false);
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.accountMenuOpen()) this.closeAccountMenu();
  }

  async logout(): Promise<void> {
    this.closeAccountMenu();
    await this.auth.logout();
    await this.router.navigate(['/']);
  }
}
