import { Component, computed, inject } from '@angular/core';
import { AuthService } from '../auth/auth.service';
import { PlayerProfileComponent } from './player-profile.component';
import { CoachOwnProfileComponent } from '../coaches/coach-own-profile.component';

/**
 * Role-aware /profile entry: players get the shareable training card,
 * coaches get the performance card (no Riot / game-account UI).
 */
@Component({
  selector: 'app-profile-hub',
  standalone: true,
  imports: [PlayerProfileComponent, CoachOwnProfileComponent],
  template: `
    @if (initializing()) {
      <p class="hub-status">Loading…</p>
    } @else if (isCoach()) {
      <app-coach-own-profile />
    } @else {
      <app-player-profile />
    }
  `,
  styles: `
    :host {
      display: block;
    }

    .hub-status {
      margin: 2rem;
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
  `,
})
export class ProfileHubComponent {
  private readonly auth = inject(AuthService);
  readonly initializing = this.auth.initializing;
  readonly isCoach = computed(() => this.auth.role() === 'coach');
}
