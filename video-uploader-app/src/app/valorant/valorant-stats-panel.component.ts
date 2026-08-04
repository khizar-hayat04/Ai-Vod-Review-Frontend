import { Component, Input, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ValorantStatsService } from './valorant-stats.service';
import {
  ValorantAgent,
  ValorantMatch,
  ValorantStatsResponse,
} from './valorant-stats.model';

type PanelState = 'loading' | 'not-linked' | 'unavailable' | 'ready';

@Component({
  selector: 'app-valorant-stats-panel',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './valorant-stats-panel.component.html',
  styleUrl: './valorant-stats-panel.component.css',
})
export class ValorantStatsPanelComponent implements OnInit {
  @Input({ required: true }) playerId!: string;

  private readonly valorant = inject(ValorantStatsService);

  readonly state = signal<PanelState>('loading');
  readonly stats = signal<ValorantStatsResponse | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.state.set('loading');
    this.stats.set(null);
    if (!this.playerId) {
      this.state.set('unavailable');
      return;
    }

    try {
      const res = await this.valorant.getPlayerStats(this.playerId);
      this.stats.set(res);
      if (!res?.linked) {
        this.state.set('not-linked');
      } else if (res.available === false) {
        this.state.set('unavailable');
      } else {
        this.state.set('ready');
      }
    } catch (err) {
      // A transport failure looks the same to the coach as an upstream one.
      console.error('[valorant] stats request failed', err);
      this.state.set('unavailable');
    }
  }

  matchResultLabel(match: ValorantMatch): string {
    if (match.result === 'win') return 'W';
    if (match.result === 'loss') return 'L';
    if (match.result === 'draw') return 'D';
    return '–';
  }

  formatRatio(value: number | null | undefined): string {
    return typeof value === 'number' ? value.toFixed(2) : '—';
  }

  formatPercent(value: number | null | undefined): string {
    return typeof value === 'number' ? `${value.toFixed(0)}%` : '—';
  }

  formatRr(rr: number | null | undefined): string {
    return typeof rr === 'number' ? `${rr} RR` : '';
  }

  agentSummary(agent: ValorantAgent): string {
    const games = agent.matches === 1 ? '1 game' : `${agent.matches} games`;
    return `${games} · ${this.formatPercent(agent.win_rate)} WR`;
  }

  matchScoreline(match: ValorantMatch): string {
    const parts = [match.score, match.map].filter(Boolean);
    return parts.join(' · ') || 'Result unavailable';
  }

  /** Relative age of the cached payload, e.g. 'updated 12 min ago'. */
  freshnessLabel(): string {
    const iso = this.stats()?.fetched_at;
    if (!iso) return '';
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return '';

    const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
    const age =
      minutes < 1 ? 'just now' : minutes === 1 ? '1 min ago' : `${minutes} min ago`;
    return this.stats()?.stale ? `last good data ${age}` : `updated ${age}`;
  }
}
