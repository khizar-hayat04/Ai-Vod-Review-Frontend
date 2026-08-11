import { Component, HostListener, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';

export type WorkspaceNavIcon =
  | 'users'
  | 'calendar'
  | 'teams'
  | 'trend'
  | 'coaches'
  | 'watch-later'
  | 'profile'
  | 'notes';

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
export class WorkspaceShellComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  readonly accountMenuOpen = signal(false);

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
    { label: 'Calendar', link: '/workspace/calendar', icon: 'calendar' },
    { label: 'Teams', link: '/workspace/teams', icon: 'teams' },
    { label: 'Student Improvement', link: '/workspace/improvement', icon: 'trend' },
  ];

  readonly playerNav: SidebarItem[] = [
    { label: 'My Coaches', link: '/workspace/coaches', icon: 'coaches' },
    { label: 'Watch Later', link: '/workspace/watch-later', icon: 'watch-later' },
    { label: 'My Teams', link: '/workspace/teams', icon: 'teams' },
    { label: 'Personal Notes', link: '/workspace/notes', icon: 'notes' },
  ];

  readonly navItems = computed(() =>
    this.isCoach() ? this.coachNav : this.isPlayer() ? this.playerNav : []
  );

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
