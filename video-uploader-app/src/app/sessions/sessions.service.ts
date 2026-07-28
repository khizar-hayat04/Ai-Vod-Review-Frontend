import { Injectable, inject } from '@angular/core';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import { ReviewSession, SessionStatus, SessionType } from './session.model';

@Injectable({ providedIn: 'root' })
export class SessionsService {
  private readonly supabase = inject(SupabaseService).client;

  async createSession(
    coachId: string,
    sessionType: SessionType = 'live'
  ): Promise<ReviewSession> {
    const { data, error } = await this.supabase
      .from('sessions')
      .insert({
        coach_id: coachId,
        status: 'uploading' satisfies SessionStatus,
        session_type: sessionType,
        player_id: null,
      })
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  /**
   * Guest (or claimed player) finished uploading.
   * Live sessions → awaiting_coach_accept; solo_recording → live (skip accept).
   */
  async markUploadComplete(args: {
    sessionId: string;
    playerId: string;
    videoUrl: string;
  }): Promise<ReviewSession> {
    const existing = await this.getSession(args.sessionId);
    const nextStatus: SessionStatus =
      existing?.session_type === 'solo_recording' ? 'live' : 'awaiting_coach_accept';

    const { data, error } = await this.supabase
      .from('sessions')
      .update({
        player_id: args.playerId,
        video_url: args.videoUrl,
        status: nextStatus,
        uploaded_at: new Date().toISOString(),
      })
      .eq('id', args.sessionId)
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  /**
   * Coach uploaded a VOD themselves (solo Path B) — no player_id.
   * Transitions straight to live/working state.
   */
  async markCoachSoloUploadComplete(args: {
    sessionId: string;
    videoUrl: string;
  }): Promise<ReviewSession> {
    const { data, error } = await this.supabase
      .from('sessions')
      .update({
        video_url: args.videoUrl,
        status: 'live' satisfies SessionStatus,
        uploaded_at: new Date().toISOString(),
      })
      .eq('id', args.sessionId)
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  async updateStatus(sessionId: string, status: SessionStatus): Promise<ReviewSession> {
    const { data, error } = await this.supabase
      .from('sessions')
      .update({ status })
      .eq('id', sessionId)
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  async declineSession(sessionId: string, cancelReason: string): Promise<ReviewSession> {
    const reason = cancelReason.trim();
    if (!reason) {
      throw new Error('Cancel reason is required');
    }
    const { data, error } = await this.supabase
      .from('sessions')
      .update({
        status: 'declined' satisfies SessionStatus,
        cancel_reason: reason,
      })
      .eq('id', sessionId)
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  async getSession(sessionId: string): Promise<ReviewSession | null> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('*')
      .eq('id', sessionId)
      .maybeSingle();

    if (error) throw error;
    return (data as ReviewSession) ?? null;
  }

  async getDisplayName(userId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from('profiles')
      .select('display_name')
      .eq('id', userId)
      .maybeSingle();

    if (error) {
      console.warn('Failed to load profile display name', error);
      return null;
    }
    const name = (data as { display_name?: string | null } | null)?.display_name;
    return name?.trim() || null;
  }

  /** Solo recordings ready for the player that haven't been banner-notified yet. */
  async listUnseenReadySoloReviews(playerId: string): Promise<
    Array<ReviewSession & { coach_display_name: string }>
  > {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('*, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .eq('session_type', 'solo_recording')
      .eq('status', 'reviewing')
      .is('notified_at', null)
      .order('uploaded_at', { ascending: false });

    if (error) throw error;

    return (data ?? []).map((row) => {
      const r = row as ReviewSession & {
        coach: { display_name: string | null } | { display_name: string | null }[] | null;
      };
      const coach = Array.isArray(r.coach) ? r.coach[0] : r.coach;
      return {
        ...r,
        coach_display_name: coach?.display_name?.trim() || 'Coach',
      };
    });
  }

  async markSessionNotified(sessionId: string): Promise<void> {
    const { error } = await this.supabase
      .from('sessions')
      .update({ notified_at: new Date().toISOString() })
      .eq('id', sessionId);
    if (error) throw error;
  }

  /** Subscribe to UPDATE events for a single session row. */
  subscribeToSession(
    sessionId: string,
    onUpdate: (session: ReviewSession) => void
  ): RealtimeChannel {
    return this.supabase
      .channel(`session-${sessionId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'sessions',
          filter: `id=eq.${sessionId}`,
        },
        (payload) => {
          onUpdate(payload.new as ReviewSession);
        }
      )
      .subscribe();
  }

  async unsubscribe(channel: RealtimeChannel | null): Promise<void> {
    if (!channel) return;
    await this.supabase.removeChannel(channel);
  }
}
