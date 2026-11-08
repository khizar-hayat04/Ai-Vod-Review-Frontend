import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { TeamsService } from '../teams/teams.service';
import { SessionsService } from '../sessions/sessions.service';
import { ValorantStatsService } from '../valorant/valorant-stats.service';
import { ValorantStatsResponse } from '../valorant/valorant-stats.model';
import { errorMessage } from '../supabase/supabase-error';
import { WorkspaceService } from './workspace.service';
import { trackerGgValorantUrl } from '../profile/profile-share';
import { MistakeClusterGroup } from './workspace.model';
import { ReviewSession } from '../sessions/session.model';
import { formatElapsedMmSs } from '../session/session-timer';

interface AnalysisPlayer {
  playerId: string;
  displayName: string;
  mistakeCount: number;
  goodPlayCount: number;
  valorant: ValorantStatsResponse | null;
  standout: boolean;
  needsFocus: boolean;
}

interface BarRow {
  playerId: string;
  label: string;
  value: number;
  y: number;
  barWidth: number;
  standout: boolean;
}

interface BarChart {
  width: number;
  height: number;
  trackX: number;
  trackWidth: number;
  bars: BarRow[];
}

const BAR_CHART = {
  width: 640,
  rowHeight: 40,
  padLeft: 118,
  padRight: 44,
  padTop: 8,
  padBottom: 8,
  barHeight: 14,
} as const;

@Component({
  selector: 'app-team-analysis',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './team-analysis.component.html',
  styleUrl: './team-analysis.component.css',
})
export class TeamAnalysisComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly teams = inject(TeamsService);
  private readonly sessions = inject(SessionsService);
  private readonly workspace = inject(WorkspaceService);
  private readonly valorant = inject(ValorantStatsService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly teamId = signal<string | null>(null);
  readonly teamName = signal('');
  readonly logoUrl = signal<string | null>(null);
  readonly logoUploading = signal(false);
  readonly coachName = signal('');
  readonly players = signal<AnalysisPlayer[]>([]);
  readonly startingLive = signal(false);
  readonly startError = signal<string | null>(null);
  readonly expandedNotes = signal<Record<string, boolean>>({});
  readonly noteDrafts = signal<Record<string, string>>({});
  readonly noteSaving = signal<Record<string, boolean>>({});
  readonly noteSaved = signal<Record<string, boolean>>({});
  readonly noteErrors = signal<Record<string, string | null>>({});
  readonly teamMistakePatterns = signal<MistakeClusterGroup[]>([]);
  readonly patternsLoading = signal(false);
  readonly patternsError = signal<string | null>(null);
  readonly liveWatchSessions = signal<ReviewSession[]>([]);
  readonly deletingSessionId = signal<string | null>(null);
  readonly sessionHistoryError = signal<string | null>(null);

  readonly memberCount = computed(() => this.players().length);

  readonly mistakeBars = computed(() =>
    this.buildBarChart(
      this.players().map((p) => ({
        playerId: p.playerId,
        label: this.shortName(p.displayName),
        value: p.mistakeCount,
        standout: p.needsFocus,
      }))
    )
  );

  readonly goodPlayBars = computed(() =>
    this.buildBarChart(
      this.players().map((p) => ({
        playerId: p.playerId,
        label: this.shortName(p.displayName),
        value: p.goodPlayCount,
        standout: p.standout,
      }))
    )
  );

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.startError.set(null);
    const coachId = this.auth.user()?.id;
    const teamId = this.route.snapshot.paramMap.get('teamId');
    this.teamId.set(teamId);
    if (!coachId || !teamId) {
      this.error.set('Missing coach or team id.');
      this.loading.set(false);
      return;
    }

    try {
      const team = await this.teams.getCoachTeam(coachId, teamId);
      if (!team) {
        this.error.set('Team not found.');
        this.loading.set(false);
        return;
      }

      const accepted = team.members
        .filter((m) => m.status === 'accepted')
        .slice(0, 5);
      this.teamName.set(team.teamName);
      this.logoUrl.set(team.logoUrl);
      this.coachName.set(
        this.auth.profile()?.display_name?.trim() || 'Coach'
      );

      const playerIds = accepted.map((m) => m.playerId);
      const [noteStats, privateNotes, valorantResults] = await Promise.all([
        this.workspace.getTeamRosterNoteStats(coachId, playerIds),
        Promise.all(playerIds.map((id) => this.workspace.getNote(coachId, id))),
        Promise.all(
          playerIds.map(async (id) => {
            try {
              return await this.valorant.getPlayerStats(id);
            } catch (err) {
              console.warn('[team-analysis] valorant stats failed', id, err);
              return {
                linked: true,
                available: false,
                reason: 'Stats service unavailable',
              } satisfies ValorantStatsResponse;
            }
          })
        ),
      ]);
      await this.loadSessionHistory(coachId, teamId);

      const maxMistakes = Math.max(
        0,
        ...accepted.map(
          (m) => noteStats.byPlayer[m.playerId]?.mistakeCount ?? 0
        )
      );
      const maxGoodPlays = Math.max(
        0,
        ...accepted.map(
          (m) => noteStats.byPlayer[m.playerId]?.goodPlayCount ?? 0
        )
      );

      this.players.set(
        accepted.map((m, index) => {
          const counts = noteStats.byPlayer[m.playerId] ?? {
            mistakeCount: 0,
            goodPlayCount: 0,
          };
          return {
            playerId: m.playerId,
            displayName: m.displayName,
            mistakeCount: counts.mistakeCount,
            goodPlayCount: counts.goodPlayCount,
            valorant: valorantResults[index] ?? null,
            standout: maxGoodPlays > 0 && counts.goodPlayCount === maxGoodPlays,
            needsFocus: maxMistakes > 0 && counts.mistakeCount === maxMistakes,
          };
        })
      );
      const drafts: Record<string, string> = {};
      playerIds.forEach((id, index) => (drafts[id] = privateNotes[index] ?? ''));
      this.noteDrafts.set(drafts);
      await this.loadTeamMistakePatterns(noteStats.mistakes, accepted);
    } catch (err) {
      console.error('[team-analysis] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load team analysis.'));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadSessionHistory(coachId: string, teamId: string): Promise<void> {
    const sessions = await this.sessions.listTeamSessions(coachId, teamId);
    const retained = sessions.slice(0, 5);
    const expired = sessions.slice(5);
    if (expired.length > 0) {
      await Promise.all(expired.map((session) => this.sessions.deleteSession(session.id)));
    }
    this.liveWatchSessions.set(retained);
  }

  async removeSession(session: ReviewSession, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (this.deletingSessionId()) return;
    const confirmed = window.confirm('Remove this session from team history? This cannot be undone.');
    if (!confirmed) return;
    this.deletingSessionId.set(session.id);
    this.sessionHistoryError.set(null);
    try {
      await this.sessions.deleteSession(session.id);
      this.liveWatchSessions.update((items) => items.filter((item) => item.id !== session.id));
    } catch (err) {
      this.sessionHistoryError.set(errorMessage(err, 'Could not remove this session.'));
    } finally {
      this.deletingSessionId.set(null);
    }
  }

  private async loadTeamMistakePatterns(
    mistakes: Array<{ text: string; playerId: string; sessionDate: string; timestamp: number }>,
    accepted: Array<{ playerId: string; displayName: string }>
  ): Promise<void> {
    this.patternsLoading.set(true);
    this.patternsError.set(null);
    const names = new Map(accepted.map((player) => [player.playerId, player.displayName]));
    try {
      const groups = await this.workspace.clusterMistakes(
        mistakes.map((mistake) => ({
          text: mistake.text,
          session_date: mistake.sessionDate,
          timestamp: mistake.timestamp,
          player_id: mistake.playerId,
          player_name: names.get(mistake.playerId) ?? 'Unknown player',
        }))
      );
      this.teamMistakePatterns.set(
        groups.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
      );
    } catch (err) {
      console.error('[team-analysis] team mistake clustering failed', err);
      this.patternsError.set(errorMessage(err, 'Could not load team mistake patterns.'));
      this.teamMistakePatterns.set([]);
    } finally {
      this.patternsLoading.set(false);
    }
  }

  initial(name: string): string {
    const trimmed = name?.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : '?';
  }

  async uploadLogo(event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0] ?? null;
    const teamId = this.teamId();
    if (!file || !teamId || this.logoUploading()) return;
    if (file.type !== 'image/png') {
      this.startError.set('Team logos must be PNG files.');
      return;
    }
    this.logoUploading.set(true);
    this.startError.set(null);
    try {
      this.logoUrl.set(await this.teams.uploadLogo(teamId, file));
    } catch (err) {
      this.startError.set(errorMessage(err, 'Could not upload team logo.'));
    } finally {
      this.logoUploading.set(false);
    }
  }

  isNotesOpen(playerId: string): boolean {
    return !!this.expandedNotes()[playerId];
  }

  toggleNotes(playerId: string, event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.expandedNotes.update((notes) => ({ ...notes, [playerId]: !notes[playerId] }));
  }

  onNoteDraft(playerId: string, value: string): void {
    this.noteDrafts.update((notes) => ({ ...notes, [playerId]: value }));
    this.noteSaved.update((saved) => ({ ...saved, [playerId]: false }));
  }

  async saveNote(playerId: string, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    const coachId = this.auth.user()?.id;
    if (!coachId || this.noteSaving()[playerId]) return;
    const body = this.noteDrafts()[playerId] ?? '';
    this.noteSaving.update((saving) => ({ ...saving, [playerId]: true }));
    this.noteErrors.update((errors) => ({ ...errors, [playerId]: null }));
    try {
      await this.workspace.saveNote(coachId, playerId, body);
      this.noteDrafts.update((notes) => ({ ...notes, [playerId]: body.trim() }));
      this.noteSaved.update((saved) => ({ ...saved, [playerId]: true }));
    } catch (err) {
      console.error('[team-analysis] save private note failed', err);
      this.noteErrors.update((errors) => ({
        ...errors,
        [playerId]: errorMessage(err, 'Save failed'),
      }));
    } finally {
      this.noteSaving.update((saving) => ({ ...saving, [playerId]: false }));
    }
  }

  shortName(name: string): string {
    const trimmed = name.trim();
    return trimmed.length > 14 ? `${trimmed.slice(0, 13)}…` : trimmed;
  }

  valorantHandle(stats: ValorantStatsResponse | null): string | null {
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

  async startLiveWatch(): Promise<void> {
    const coachId = this.auth.user()?.id;
    const teamId = this.teamId();
    if (!coachId || !teamId || this.startingLive()) return;
    if (this.players().length === 0) {
      this.startError.set('Need at least one accepted player to start Live Watch.');
      return;
    }
    this.startingLive.set(true);
    this.startError.set(null);
    try {
      const created = await this.sessions.createSession(coachId, 'live_watch', {
        status: 'live',
        teamId,
      });
      await this.router.navigate(['/session', created.id, 'live-watch'], {
        queryParams: { setup: '1' },
      });
    } catch (err) {
      console.error('[team-analysis] start live watch failed', err);
      this.startError.set(errorMessage(err, 'Could not start Live Watch.'));
      this.startingLive.set(false);
    }
  }

  sessionDuration(session: ReviewSession): number {
    const seconds = Number(session.duration_seconds);
    return Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  }

  sessionDurationLabel(session: ReviewSession): string {
    return formatElapsedMmSs(this.sessionDuration(session));
  }

  trackerUrl(stats: ValorantStatsResponse | null): string | null {
    const handle = this.valorantHandle(stats);
    return handle ? trackerGgValorantUrl(handle) : null;
  }

  winLossLabel(stats: ValorantStatsResponse | null): string | null {
    const perf = stats?.linked ? stats.performance : null;
    if (!perf || (perf.wins == null && perf.losses == null)) return null;
    const wins = Number.isFinite(perf.wins) ? perf.wins : 0;
    const losses = Number.isFinite(perf.losses) ? perf.losses : 0;
    return `${wins}W – ${losses}L`;
  }

  matchSampleLabel(stats: ValorantStatsResponse | null): string {
    const matches = stats?.performance?.matches;
    if (matches && Number.isFinite(matches) && matches > 0) {
      return `Last ${matches} competitive`;
    }
    return 'Last 20 competitive';
  }

  private buildBarChart(
    rows: Array<{ playerId: string; label: string; value: number; standout: boolean }>
  ): BarChart | null {
    if (rows.length === 0) return null;
    const max = Math.max(1, ...rows.map((r) => r.value));
    const height =
      BAR_CHART.padTop + BAR_CHART.padBottom + rows.length * BAR_CHART.rowHeight;
    const trackX = BAR_CHART.padLeft;
    const trackWidth = BAR_CHART.width - BAR_CHART.padLeft - BAR_CHART.padRight;
    const bars: BarRow[] = rows.map((row, index) => ({
      ...row,
      y:
        BAR_CHART.padTop +
        index * BAR_CHART.rowHeight +
        (BAR_CHART.rowHeight - BAR_CHART.barHeight) / 2,
      barWidth: Math.max(4, (row.value / max) * trackWidth),
    }));
    return {
      width: BAR_CHART.width,
      height,
      trackX,
      trackWidth,
      bars,
    };
  }
}
