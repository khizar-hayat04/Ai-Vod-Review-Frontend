import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';

export interface SessionProgressRow {
  session_id: string;
  player_id: string;
  last_position: number;
  viewed_at: string;
}

/**
 * Playback position per player per session. RLS restricts every row to
 * player_id = auth.uid(), so a coach reading this table sees nothing — the
 * "NEW" badge is therefore only meaningful in player-facing views.
 */
@Injectable({ providedIn: 'root' })
export class SessionProgressService {
  private readonly supabase = inject(SupabaseService).client;

  async getProgress(sessionId: string, playerId: string): Promise<SessionProgressRow | null> {
    const { data, error } = await this.supabase
      .from('session_progress')
      .select('session_id, player_id, last_position, viewed_at')
      .eq('session_id', sessionId)
      .eq('player_id', playerId)
      .maybeSingle();

    if (error) {
      console.warn('[progress] load failed', error);
      return null;
    }
    return (data as SessionProgressRow) ?? null;
  }

  async saveProgress(
    sessionId: string,
    playerId: string,
    lastPosition: number
  ): Promise<void> {
    const position = Number.isFinite(lastPosition) ? Math.max(0, lastPosition) : 0;
    const { error } = await this.supabase.from('session_progress').upsert(
      {
        session_id: sessionId,
        player_id: playerId,
        last_position: Number(position.toFixed(3)),
        viewed_at: new Date().toISOString(),
      },
      { onConflict: 'session_id,player_id' }
    );
    if (error) console.warn('[progress] save failed', error);
  }

  /** Session ids the player has opened at least once. */
  async listWatchedSessionIds(
    sessionIds: string[],
    playerId: string
  ): Promise<Set<string>> {
    if (sessionIds.length === 0) return new Set();

    const { data, error } = await this.supabase
      .from('session_progress')
      .select('session_id')
      .eq('player_id', playerId)
      .in('session_id', sessionIds);

    if (error) {
      console.warn('[progress] watched lookup failed', error);
      return new Set();
    }
    return new Set((data ?? []).map((row) => (row as { session_id: string }).session_id));
  }
}
