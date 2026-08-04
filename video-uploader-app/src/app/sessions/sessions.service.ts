import { Injectable, inject } from '@angular/core';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import { ReviewSession, SessionStatus, SessionType } from './session.model';
import { BaselineService } from './baseline.service';

@Injectable({ providedIn: 'root' })
export class SessionsService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly baselines = inject(BaselineService);

  async createSession(
    coachId: string,
    sessionType: SessionType = 'live'
  ): Promise<ReviewSession> {
    // stream_review skips upload/accept and starts live immediately.
    const status: SessionStatus =
      sessionType === 'stream_review' ? 'live' : 'uploading';

    const { data, error } = await this.supabase
      .from('sessions')
      .insert({
        coach_id: coachId,
        status,
        session_type: sessionType,
        player_id: null,
      })
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  /**
   * First player to open a stream_review watch link claims player_id.
   * Re-open by the same player is a no-op; a different player is rejected.
   */
  async claimStreamReviewPlayer(
    sessionId: string,
    playerId: string
  ): Promise<ReviewSession> {
    const existing = await this.getSession(sessionId);
    if (!existing) {
      throw new Error('Session not found, or you do not have access.');
    }
    if (existing.session_type !== 'stream_review') {
      throw new Error('This session is not a stream review.');
    }
    if (existing.player_id && existing.player_id !== playerId) {
      throw new Error('This session already belongs to another student.');
    }
    if (existing.player_id === playerId) {
      return existing;
    }

    const { data, error } = await this.supabase
      .from('sessions')
      .update({ player_id: playerId })
      .eq('id', sessionId)
      .eq('session_type', 'stream_review')
      .is('player_id', null)
      .select('*')
      .maybeSingle();

    if (error) throw error;
    if (data) {
      const claimed = data as ReviewSession;
      this.baselines.ensureForFirstSession(claimed.coach_id, claimed.player_id);
      return claimed;
    }

    // Race: another player claimed between our read and update.
    const raced = await this.getSession(sessionId);
    if (raced?.player_id === playerId) return raced;
    throw new Error('This session already belongs to another student.');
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
    const updated = data as ReviewSession;
    this.baselines.ensureForFirstSession(updated.coach_id, updated.player_id);
    return updated;
  }

  /**
   * Coach uploaded a VOD themselves (solo Path B) — no player_id.
   * Transitions straight to live/working state.
   */
  async markCoachSoloUploadComplete(args: {
    sessionId: string;
    videoUrl: string;
    durationSeconds?: number | null;
  }): Promise<ReviewSession> {
    const duration = Number(args.durationSeconds);
    const { data, error } = await this.supabase
      .from('sessions')
      .update({
        video_url: args.videoUrl,
        status: 'live' satisfies SessionStatus,
        uploaded_at: new Date().toISOString(),
        ...(Number.isFinite(duration) && duration > 0
          ? { duration_seconds: Number(duration.toFixed(3)) }
          : {}),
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

  /**
   * Persist wall-clock coaching time (voice connected → End Session).
   * Overwrites any prior VOD-length value so workspace shows call duration.
   */
  async saveCoachingDuration(sessionId: string, durationSeconds: number): Promise<void> {
    const sec = Math.max(0, Math.floor(Number(durationSeconds)));
    if (!Number.isFinite(sec) || sec <= 0) return;
    const { error } = await this.supabase
      .from('sessions')
      .update({ duration_seconds: sec })
      .eq('id', sessionId);
    if (error) console.warn('[sessions] failed to store coaching duration', error);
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

  /** Coach or player removes a session from their workspace (hard delete). */
  async deleteSession(sessionId: string): Promise<void> {
    const { error } = await this.supabase.from('sessions').delete().eq('id', sessionId);
    if (error) throw error;
  }

  /** Player hides a session from their workspace only — coach history stays. */
  async hideSessionForPlayer(sessionId: string): Promise<void> {
    const { error } = await this.supabase
      .from('sessions')
      .update({ hidden_from_player: true })
      .eq('id', sessionId);
    if (error) throw error;
  }

  /** Coach hides a session from their workspace only — player can still keep it. */
  async hideSessionForCoach(sessionId: string): Promise<void> {
    const { error } = await this.supabase
      .from('sessions')
      .update({ hidden_from_coach: true })
      .eq('id', sessionId);
    if (error) throw error;
  }

  /**
   * Store the VOD length the first time it is known — only when coaching call
   * duration has not already been written on End Session.
   */
  async saveDurationIfMissing(sessionId: string, durationSeconds: number): Promise<void> {
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return;
    const { error } = await this.supabase
      .from('sessions')
      .update({ duration_seconds: Number(durationSeconds.toFixed(3)) })
      .eq('id', sessionId)
      .is('duration_seconds', null);
    if (error) console.warn('[sessions] failed to store video duration', error);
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
