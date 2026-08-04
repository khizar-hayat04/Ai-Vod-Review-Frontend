import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import { ValorantStatsResponse } from './valorant-stats.model';

/**
 * Valorant stats for a player, served by Flask.
 *
 * This has to go through the backend: RLS hides player_game_accounts from
 * everyone but the player, and the provider API key must stay server-side.
 * Flask also caches each player's stats for an hour.
 */
@Injectable({ providedIn: 'root' })
export class ValorantStatsService {
  private readonly http = inject(HttpClient);

  async getPlayerStats(playerId: string): Promise<ValorantStatsResponse> {
    return firstValueFrom(
      this.http.get<ValorantStatsResponse>(
        `${API_BASE_URL}/players/${encodeURIComponent(playerId)}/valorant-stats`
      )
    );
  }
}
