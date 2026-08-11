import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';

export interface WatchLaterItem {
  sessionId: string;
  addedAt: string;
  sessionDate: string | null;
  coachId: string | null;
  coachName: string;
}

type WatchLaterRow = {
  session_id: string;
  added_at: string;
  session:
    | {
        id: string;
        created_at: string | null;
        coach_id: string | null;
        coach: { display_name: string | null } | { display_name: string | null }[] | null;
      }
    | {
        id: string;
        created_at: string | null;
        coach_id: string | null;
        coach: { display_name: string | null } | { display_name: string | null }[] | null;
      }[]
    | null;
};

@Injectable({ providedIn: 'root' })
export class WatchLaterService {
  private readonly supabase = inject(SupabaseService).client;

  async listForPlayer(playerId: string): Promise<WatchLaterItem[]> {
    const { data, error } = await this.supabase
      .from('watch_later')
      .select(
        'session_id, added_at, session:sessions!session_id(id, created_at, coach_id, coach:profiles!coach_id(display_name))'
      )
      .eq('player_id', playerId)
      .order('added_at', { ascending: false });
    if (error) throw error;

    return ((data as WatchLaterRow[]) ?? []).map((row) => {
      const session = Array.isArray(row.session) ? row.session[0] : row.session;
      const coach = session
        ? Array.isArray(session.coach)
          ? session.coach[0]
          : session.coach
        : null;
      return {
        sessionId: row.session_id,
        addedAt: row.added_at,
        sessionDate: session?.created_at ?? null,
        coachId: session?.coach_id ?? null,
        coachName: coach?.display_name?.trim() || 'Coach',
      };
    });
  }

  async listSavedSessionIds(playerId: string): Promise<Set<string>> {
    const { data, error } = await this.supabase
      .from('watch_later')
      .select('session_id')
      .eq('player_id', playerId);
    if (error) throw error;
    return new Set(
      ((data as { session_id: string }[]) ?? []).map((row) => row.session_id)
    );
  }

  async isSaved(playerId: string, sessionId: string): Promise<boolean> {
    const { data, error } = await this.supabase
      .from('watch_later')
      .select('session_id')
      .eq('player_id', playerId)
      .eq('session_id', sessionId)
      .maybeSingle();
    if (error) throw error;
    return !!data;
  }

  async add(playerId: string, sessionId: string): Promise<void> {
    const { error } = await this.supabase.from('watch_later').upsert(
      {
        player_id: playerId,
        session_id: sessionId,
      },
      { onConflict: 'player_id,session_id', ignoreDuplicates: true }
    );
    if (error) throw error;
  }

  async remove(playerId: string, sessionId: string): Promise<void> {
    const { error } = await this.supabase
      .from('watch_later')
      .delete()
      .eq('player_id', playerId)
      .eq('session_id', sessionId);
    if (error) throw error;
  }

  /** Returns true if saved after toggle, false if removed. */
  async toggle(playerId: string, sessionId: string): Promise<boolean> {
    const saved = await this.isSaved(playerId, sessionId);
    if (saved) {
      await this.remove(playerId, sessionId);
      return false;
    }
    await this.add(playerId, sessionId);
    return true;
  }
}
