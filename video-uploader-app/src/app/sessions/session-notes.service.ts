import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';

export type SessionNoteCategory = 'mistake' | 'good_play' | 'question';

export interface SessionNoteRow {
  id: string;
  session_id: string;
  video_timestamp: number;
  category: SessionNoteCategory;
  text: string | null;
  player_id: string | null;
  team_wide: boolean;
  player_display_name: string | null;
  created_at: string;
}

@Injectable({ providedIn: 'root' })
export class SessionNotesService {
  private readonly supabase = inject(SupabaseService).client;

  async listForSession(sessionId: string): Promise<SessionNoteRow[]> {
    const { data, error } = await this.supabase
      .from('session_notes')
      .select('*, player:profiles!player_id(display_name)')
      .eq('session_id', sessionId)
      .order('video_timestamp', { ascending: true });
    if (error) throw error;
    return (data ?? []).map((row) => this.mapRow(row));
  }

  async insertNote(args: {
    id: string;
    sessionId: string;
    videoTimestamp: number;
    category: SessionNoteCategory;
    text: string | null;
    playerId?: string | null;
    teamWide?: boolean;
  }): Promise<void> {
    const { error } = await this.supabase.from('session_notes').insert({
      id: args.id,
      session_id: args.sessionId,
      video_timestamp: args.videoTimestamp,
      category: args.category,
      text: args.text,
      player_id: args.playerId ?? null,
      team_wide: args.teamWide ?? false,
    });
    if (error) {
      console.error('[session_notes] insert failed', error);
      throw error;
    }
  }

  async updateNote(args: {
    id: string;
    sessionId: string;
    text?: string | null;
    category?: SessionNoteCategory;
    videoTimestamp?: number;
  }): Promise<void> {
    const patch: {
      text?: string | null;
      category?: SessionNoteCategory;
      video_timestamp?: number;
    } = {};
    if (args.text !== undefined) patch.text = args.text;
    if (args.category !== undefined) patch.category = args.category;
    if (args.videoTimestamp !== undefined) patch.video_timestamp = args.videoTimestamp;
    if (Object.keys(patch).length === 0) return;

    const { error } = await this.supabase
      .from('session_notes')
      .update(patch)
      .eq('id', args.id)
      .eq('session_id', args.sessionId);
    if (error) {
      console.error('[session_notes] update failed', error);
      throw error;
    }
  }

  async deleteNote(id: string, sessionId?: string): Promise<void> {
    let request = this.supabase.from('session_notes').delete().eq('id', id);
    if (sessionId) request = request.eq('session_id', sessionId);
    const { error } = await request;
    if (error) {
      console.error('[session_notes] delete failed', error);
      throw error;
    }
  }

  async deleteForSession(sessionId: string): Promise<void> {
    const { error } = await this.supabase.from('session_notes').delete().eq('session_id', sessionId);
    if (error) {
      console.error('[session_notes] session delete failed', error);
      throw error;
    }
  }

  private mapRow(row: Record<string, unknown>): SessionNoteRow {
    const player = row['player'] as
      | { display_name?: string | null }
      | { display_name?: string | null }[]
      | null
      | undefined;
    const profile = Array.isArray(player) ? player[0] : player;
    return {
      id: String(row['id'] ?? ''),
      session_id: String(row['session_id'] ?? ''),
      video_timestamp: Number(row['video_timestamp']) || 0,
      category: row['category'] as SessionNoteCategory,
      text: (row['text'] as string | null) ?? null,
      player_id: (row['player_id'] as string | null) ?? null,
      team_wide: row['team_wide'] === true,
      player_display_name: profile?.display_name?.trim() || null,
      created_at: String(row['created_at'] ?? ''),
    };
  }
}
