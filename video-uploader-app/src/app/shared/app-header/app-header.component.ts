import { Component, HostListener, computed, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { AuthService } from '../../auth/auth.service';

@Component({
  selector: 'app-header',
  standalone: true,
  imports: [RouterLink, RouterLinkActive],
  templateUrl: './app-header.component.html',
  styleUrl: './app-header.component.css',
})
export class AppHeaderComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  readonly isLoggedIn = this.auth.isLoggedIn;
  readonly profile = this.auth.profile;
  readonly isCoach = computed(() => this.auth.role() === 'coach');
  readonly isPlayer = computed(() => this.auth.role() === 'player');
  readonly menuOpen = signal(false);

  readonly displayName = computed(() => {
    const name = this.profile()?.display_name?.trim();
    return name || 'Account';
  });

  readonly avatarInitial = computed(() => {
    const name = this.displayName();
    return name && name !== 'Account' ? name.charAt(0).toUpperCase() : '?';
  });

  toggleMenu(event: Event): void {
    event.stopPropagation();
    this.menuOpen.update((open) => !open);
  }

  closeMenu(): void {
    this.menuOpen.set(false);
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    if (this.menuOpen()) this.closeMenu();
  }

  async logout(): Promise<void> {
    this.closeMenu();
    await this.auth.logout();
    await this.router.navigate(['/']);
  }
}
