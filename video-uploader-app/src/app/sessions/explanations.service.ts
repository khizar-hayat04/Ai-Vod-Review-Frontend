import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';
import { ExplanationDrawEventPayload } from './explanation.model';

export interface CreateExplanationArgs {
  sessionId: string;
  videoTimestamp: number;
  durationSeconds: number;
  audioUrl?: string | null;
  drawEvents: ExplanationDrawEventPayload[];
  /** Optional short label; null/empty stored as null. */
  title: string | null;
}

/** Matches the live explanations table (no coach_id — coach is via sessions.coach_id). */
export interface ExplanationRow {
  id: string;
  session_id: string;
  video_timestamp: number;
  duration_seconds: number | null;
  title: string | null;
  audio_url: string | null;
  draw_events: ExplanationDrawEventPayload[];
  created_at: string;
}

/** Display label for markers / lists — never blank. */
export function explanationDisplayTitle(exp: { title?: string | null }): string {
  const t = exp.title?.trim();
  return t || 'Explanation';
}

@Injectable({ providedIn: 'root' })
export class ExplanationsService {
  private readonly supabase = inject(SupabaseService).client;

  async createExplanation(args: CreateExplanationArgs): Promise<ExplanationRow> {
    const title = args.title?.trim() || null;
    const payload = {
      session_id: args.sessionId,
      video_timestamp: args.videoTimestamp,
      duration_seconds: args.durationSeconds,
      audio_url: args.audioUrl ?? null,
      draw_events: args.drawEvents,
      title,
    };

    console.log('[explanations] insert payload', payload);

    const { data, error } = await this.supabase
      .from('explanations')
      .insert(payload)
      .select('*')
      .single();

    if (error) {
      const detail = [error.message, error.details, error.hint, error.code]
        .filter(Boolean)
        .join(' | ');
      console.error('[explanations] createExplanation failed', error);
      throw new Error(detail || 'Failed to insert explanation');
    }
    return data as ExplanationRow;
  }

  async listForSession(sessionId: string): Promise<ExplanationRow[]> {
    const { data, error } = await this.supabase
      .from('explanations')
      .select('*')
      .eq('session_id', sessionId)
      .order('video_timestamp', { ascending: true });

    if (error) {
      const detail = [error.message, error.details, error.hint, error.code]
        .filter(Boolean)
        .join(' | ');
      console.error('[explanations] listForSession failed', error);
      throw new Error(detail || 'Failed to load explanations');
    }
    return (data as ExplanationRow[]) ?? [];
  }

  async updateExplanation(args: {
    id: string;
    sessionId: string;
    drawEvents?: ExplanationDrawEventPayload[];
    videoTimestamp?: number;
    title?: string | null;
  }): Promise<void> {
    const patch: {
      draw_events?: ExplanationDrawEventPayload[];
      video_timestamp?: number;
      title?: string | null;
    } = {};
    if (args.drawEvents !== undefined) patch.draw_events = args.drawEvents;
    if (args.videoTimestamp !== undefined) patch.video_timestamp = args.videoTimestamp;
    if (args.title !== undefined) patch.title = args.title?.trim() || null;
    if (Object.keys(patch).length === 0) return;

    const { error } = await this.supabase
      .from('explanations')
      .update(patch)
      .eq('id', args.id)
      .eq('session_id', args.sessionId);
    if (error) {
      console.error('[explanations] updateExplanation failed', error);
      throw error;
    }
  }

  async deleteExplanation(id: string, sessionId?: string): Promise<void> {
    let request = this.supabase.from('explanations').delete().eq('id', id);
    if (sessionId) request = request.eq('session_id', sessionId);
    const { error } = await request;
    if (error) {
      console.error('[explanations] deleteExplanation failed', error);
      throw error;
    }
  }
}
