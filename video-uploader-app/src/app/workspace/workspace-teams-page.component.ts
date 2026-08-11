import { Component, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AuthService } from '../auth/auth.service';
import { WorkspaceTeamsComponent } from './workspace-teams.component';
import { PlayerTeamsComponent } from './player-teams.component';

/** Role-aware /workspace/teams — coach management or player memberships. */
@Component({
  selector: 'app-workspace-teams-page',
  standalone: true,
  imports: [CommonModule, WorkspaceTeamsComponent, PlayerTeamsComponent],
  template: `
    @if (isCoach()) {
      <app-workspace-teams />
    } @else {
      <app-player-teams />
    }
  `,
})
export class WorkspaceTeamsPageComponent {
  private readonly auth = inject(AuthService);
  readonly isCoach = computed(() => this.auth.role() === 'coach');
}
