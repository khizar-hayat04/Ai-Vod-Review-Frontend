import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';

/**
 * Triggers server-side capture of a fixed Valorant baseline per coach–player
 * pair. Failures are logged only — never block upload / claim / settings.
 */
@Injectable({ providedIn: 'root' })
export class BaselineService {
  private readonly http = inject(HttpClient);

  /** First pairing moment: capture only when this is their sole session together. */
  ensureForFirstSession(coachId: string | null | undefined, playerId: string | null | undefined): void {
    const coach = coachId?.trim();
    const player = playerId?.trim();
    if (!coach || !player) return;

    void firstValueFrom(
      this.http.post(`${API_BASE_URL}/baselines/ensure`, {
        coach_id: coach,
        player_id: player,
      })
    )
      .then((result) => {
        console.info('[baseline] ensure', result);
      })
      .catch((err) => {
        console.warn('[baseline] ensure failed', err);
      });
  }

  /** After Riot ID link: fill in baselines for every coach pair still missing one. */
  backfillForPlayer(playerId: string | null | undefined): void {
    const player = playerId?.trim();
    if (!player) return;

    void firstValueFrom(
      this.http.post(`${API_BASE_URL}/baselines/backfill-player`, {
        player_id: player,
      })
    )
      .then((result) => {
        console.info('[baseline] backfill', result);
      })
      .catch((err) => {
        console.warn('[baseline] backfill failed', err);
      });
  }
}
