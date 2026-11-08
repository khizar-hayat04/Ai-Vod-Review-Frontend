import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { PlayerTeamRosterView } from '../teams/team.model';
import { TeamsService } from '../teams/teams.service';
import { ValorantStatsService } from '../valorant/valorant-stats.service';
import { ValorantStatsResponse } from '../valorant/valorant-stats.model';
import { errorMessage } from '../supabase/supabase-error';

@Component({
  selector: 'app-team-roster',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './team-roster.component.html',
  styleUrl: './team-roster.component.css',
})
export class TeamRosterComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly teams = inject(TeamsService);
  private readonly valorant = inject(ValorantStatsService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly roster = signal<PlayerTeamRosterView | null>(null);
  readonly ownStats = signal<ValorantStatsResponse | null>(null);

  readonly viewerId = computed(() => this.auth.user()?.id ?? null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const playerId = this.auth.user()?.id;
    const teamId = this.route.snapshot.paramMap.get('teamId');
    if (!playerId || !teamId) {
      this.error.set('Missing player or team id.');
      this.loading.set(false);
      return;
    }

    try {
      const view = await this.teams.getPlayerTeamRoster(teamId, playerId);
      if (!view) {
        this.error.set('Team not found, or you are not an accepted member.');
        this.roster.set(null);
        this.loading.set(false);
        return;
      }
      this.roster.set(view);
      try {
        this.ownStats.set(await this.valorant.getPlayerStats(playerId));
      } catch (err) {
        console.warn('[team-roster] own valorant stats failed', err);
        this.ownStats.set(null);
      }
    } catch (err) {
      console.error('[team-roster] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load team roster.'));
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const trimmed = name?.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : '?';
  }

  isSelf(playerId: string): boolean {
    return playerId === this.viewerId();
  }

  ownHandle(): string | null {
    const stats = this.ownStats();
    if (!stats?.linked) return null;
    const riot = stats.account?.riot_id?.trim();
    if (riot) return riot;
    const name = stats.account?.name?.trim();
    const tag = stats.account?.tag?.trim();
    if (name && tag) return `${name}#${tag}`;
    return name || null;
  }

  formatRr(rr: number | null | undefined): string {
    if (rr == null || !Number.isFinite(rr)) return '';
    return `${Math.round(rr)} RR`;
  }
}
