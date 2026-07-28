import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';

export type SessionNoteCategory = 'mistake' | 'good_play' | 'question';

export interface SessionNoteRow {
  id: string;
  session_id: string;
  video_timestamp: number;
  category: SessionNoteCategory;
  text: string | null;
  created_at: string;
}

@Injectable({ providedIn: 'root' })
export class SessionNotesService {
  private readonly supabase = inject(SupabaseService).client;

  async listForSession(sessionId: string): Promise<SessionNoteRow[]> {
    const { data, error } = await this.supabase
      .from('session_notes')
      .select('*')
      .eq('session_id', sessionId)
      .order('video_timestamp', { ascending: true });
    if (error) throw error;
    return (data ?? []) as SessionNoteRow[];
  }

  async insertNote(args: {
    id: string;
    sessionId: string;
    videoTimestamp: number;
    category: SessionNoteCategory;
    text: string | null;
  }): Promise<void> {
    const { error } = await this.supabase.from('session_notes').insert({
      id: args.id,
      session_id: args.sessionId,
      video_timestamp: args.videoTimestamp,
      category: args.category,
      text: args.text,
    });
    if (error) {
      console.error('[session_notes] insert failed', error);
      throw error;
    }
  }

  async deleteNote(id: string): Promise<void> {
    const { error } = await this.supabase.from('session_notes').delete().eq('id', id);
    if (error) {
      console.error('[session_notes] delete failed', error);
      throw error;
    }
  }
}
