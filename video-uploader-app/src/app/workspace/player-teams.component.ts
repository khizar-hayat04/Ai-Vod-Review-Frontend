import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { PlayerAcceptedTeam } from '../teams/team.model';
import { TeamsService } from '../teams/teams.service';

@Component({
  selector: 'app-player-teams',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    @if (loading()) {
      <p class="status-line">Loading teams…</p>
    } @else if (error()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Couldn't load teams</p>
        <p class="empty-desc">{{ error() }}</p>
        <button type="button" class="cta-button" (click)="load()">Retry</button>
      </section>
    } @else if (teams().length === 0) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">No teams yet</p>
        <p class="empty-desc">
          When you accept a coach's team invitation, it shows up here.
        </p>
      </section>
    } @else {
      <ul class="team-list">
        @for (team of teams(); track team.teamId) {
          <li>
            <a
              class="team-row hud-frame"
              [routerLink]="['/workspace/teams', team.teamId]"
            >
              <span class="avatar" aria-hidden="true">{{ initial(team.teamName) }}</span>
              <div class="team-row-copy">
                <h2 class="team-name">{{ team.teamName }}</h2>
                <p class="meta">Coach {{ team.coachDisplayName }}</p>
              </div>
              <span class="team-open-hint">Roster →</span>
            </a>
          </li>
        }
      </ul>
    }
  `,
  styles: `
    .empty-desc {
      color: var(--text-secondary);
      font-family: var(--font-body);
      max-width: 60ch;
      margin: 0.75rem 0 1.5rem;
    }
    .status-line {
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
    .empty-panel, .team-row {
      position: relative;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      padding: 1.15rem;
      margin-bottom: 0.75rem;
    }
    .team-list { list-style: none; margin: 0; padding: 0; }
    .team-row {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      text-decoration: none;
      color: inherit;
      cursor: pointer;
    }
    .team-row:hover .team-name,
    .team-row:hover .team-open-hint {
      color: var(--text-primary);
    }
    .team-row-copy { flex: 1; min-width: 0; }
    .team-open-hint {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .avatar {
      width: 2.4rem; height: 2.4rem; display: grid; place-items: center;
      background: var(--text-primary); color: var(--bg-primary);
      font-family: var(--font-heading); font-weight: 700;
    }
    .team-name {
      margin: 0 0 0.2rem;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.1rem;
      text-transform: uppercase;
    }
    .meta {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 0.72rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .empty-title {
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.25rem;
      margin: 0 0 0.5rem;
    }
    .cta-button {
      background: var(--text-primary);
      color: var(--bg-primary);
      border: none;
      font-family: var(--font-heading);
      font-weight: 600;
      padding: 0.55rem 0.95rem;
      cursor: pointer;
    }
  `,
})
export class PlayerTeamsComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly teamsApi = inject(TeamsService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly teams = signal<PlayerAcceptedTeam[]>([]);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.error.set('You must be signed in as a player.');
      this.loading.set(false);
      return;
    }
    try {
      this.teams.set(await this.teamsApi.listAcceptedTeams(playerId));
    } catch (err) {
      this.error.set(errorMessage(err, 'Failed to load teams.'));
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }
}
