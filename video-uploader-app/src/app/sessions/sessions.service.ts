import { Injectable, inject } from '@angular/core';
import { RealtimeChannel } from '@supabase/supabase-js';
import { NotificationsService } from '../notifications/notifications.service';
import { SupabaseService } from '../supabase/supabase.service';
import {
  ReviewSession,
  SessionStatus,
  SessionType,
  TEAM_REVIEW_MAX_PLAYERS,
  TeamReviewSessionInvite,
} from './session.model';
import { BaselineService } from './baseline.service';

type SessionInviteJoin = {
  session_id: string;
  player_id: string;
  status: 'pending' | 'joined' | 'dismissed';
  invited_at: string;
  session:
    | {
        id: string;
        coach_id: string;
        status: SessionStatus;
        session_type: SessionType;
        team_id: string | null;
        coach?: { display_name: string | null } | { display_name: string | null }[] | null;
        team?: { team_name: string | null } | { team_name: string | null }[] | null;
      }
    | {
        id: string;
        coach_id: string;
        status: SessionStatus;
        session_type: SessionType;
        team_id: string | null;
        coach?: { display_name: string | null } | { display_name: string | null }[] | null;
        team?: { team_name: string | null } | { team_name: string | null }[] | null;
      }[]
    | null;
};

@Injectable({ providedIn: 'root' })
export class SessionsService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly baselines = inject(BaselineService);
  private readonly notifications = inject(NotificationsService);

  async createSession(
    coachId: string,
    sessionType: SessionType = 'live',
    options?: { status?: SessionStatus; teamId?: string | null }
  ): Promise<ReviewSession> {
    // Direct-join modes default to live; team Path A passes status: 'uploading'.
    const status: SessionStatus =
      options?.status ??
      (sessionType === 'stream_review' || sessionType === 'team_review'
        ? 'live'
        : 'uploading');

    const payload: Record<string, unknown> = {
      coach_id: coachId,
      status,
      session_type: sessionType,
      player_id: null,
    };
    // Only send team_id when set — avoids failing on DBs that lack the column yet.
    if (options?.teamId) {
      payload['team_id'] = options.teamId;
    }

    const { data, error } = await this.supabase
      .from('sessions')
      .insert(payload)
      .select('*')
      .single();

    if (error) throw error;
    return data as ReviewSession;
  }

  /**
   * Notify every accepted member of the session's registered team.
   * Writes session_invites + a team_review_started bell notification each.
   * No-op when the session has no team_id (ad-hoc / link flow).
   */
  async sendTeamReviewSessionInvites(sessionId: string): Promise<number> {
    const session = await this.getSession(sessionId);
    if (!session || session.session_type !== 'team_review' || !session.team_id) {
      return 0;
    }
    if (session.status !== 'live') {
      return 0;
    }

    const { data: members, error: membersError } = await this.supabase
      .from('team_members')
      .select('player_id')
      .eq('team_id', session.team_id)
      .eq('status', 'accepted');
    if (membersError) throw membersError;

    const playerIds = [
      ...new Set(
        ((members ?? []) as Array<{ player_id: string }>)
          .map((m) => m.player_id)
          .filter(Boolean)
      ),
    ];
    if (playerIds.length === 0) return 0;

    // Prefer plain inserts — upsert can require UPDATE RLS coaches don't have.
    let invited = 0;
    const inviteErrors: string[] = [];
    for (const playerId of playerIds) {
      const { error } = await this.supabase.from('session_invites').insert({
        session_id: sessionId,
        player_id: playerId,
        status: 'pending',
      });
      if (!error || error.code === '23505') {
        invited += 1;
        continue;
      }
      inviteErrors.push(error.message || String(error.code || error));
      console.warn('[sessions] session_invite insert failed', playerId, error);
    }
    if (invited === 0) {
      throw new Error(
        inviteErrors[0] || 'Could not create session invites for team members.'
      );
    }

    const [{ data: coach }, { data: team }] = await Promise.all([
      this.supabase
        .from('profiles')
        .select('display_name')
        .eq('id', session.coach_id)
        .maybeSingle(),
      this.supabase
        .from('teams')
        .select('team_name')
        .eq('id', session.team_id)
        .maybeSingle(),
    ]);
    const coachName =
      (coach as { display_name: string | null } | null)?.display_name?.trim() || 'Coach';
    const teamName =
      (team as { team_name: string | null } | null)?.team_name?.trim() || 'Team';

    let notified = 0;
    let lastNotifyError: string | null = null;
    for (const playerId of playerIds) {
      try {
        await this.notifications.createForUser(playerId, 'team_review_started', {
          session_id: sessionId,
          team_id: session.team_id,
          team_name: teamName,
          coach_name: coachName,
        });
        notified += 1;
      } catch (err) {
        lastNotifyError = err instanceof Error ? err.message : String(err);
        console.warn('[sessions] team_review_started notify failed', playerId, err);
      }
    }

    if (notified === 0) {
      // Invites exist (landing / My Coaches banners), but bell alerts failed.
      throw new Error(
        lastNotifyError
          ? `Session invites saved, but notifications failed: ${lastNotifyError}. Re-run supabase/notifications.sql.`
          : 'Session invites saved, but notifications failed. Re-run supabase/notifications.sql.'
      );
    }

    return playerIds.length;
  }

  async listPendingTeamReviewSessionInvites(
    playerId: string
  ): Promise<TeamReviewSessionInvite[]> {
    const { data, error } = await this.supabase
      .from('session_invites')
      .select(
        'session_id, player_id, status, invited_at, session:sessions!session_id(id, coach_id, status, session_type, team_id, coach:profiles!coach_id(display_name), team:teams!team_id(team_name))'
      )
      .eq('player_id', playerId)
      .eq('status', 'pending')
      .order('invited_at', { ascending: false });
    if (error) throw error;

    return ((data as SessionInviteJoin[]) ?? [])
      .map((row) => {
        const session = Array.isArray(row.session) ? row.session[0] : row.session;
        if (!session) return null;
        if (session.session_type !== 'team_review' || session.status !== 'live') {
          return null;
        }
        const coach = Array.isArray(session.coach) ? session.coach[0] : session.coach;
        const team = Array.isArray(session.team) ? session.team[0] : session.team;
        return {
          sessionId: session.id,
          playerId: row.player_id,
          status: row.status,
          invitedAt: row.invited_at,
          coachId: session.coach_id,
          coachDisplayName: coach?.display_name?.trim() || 'Coach',
          teamId: session.team_id,
          teamName: team?.team_name?.trim() || null,
        } satisfies TeamReviewSessionInvite;
      })
      .filter((x): x is TeamReviewSessionInvite => !!x);
  }

  async markSessionInviteJoined(sessionId: string, playerId: string): Promise<void> {
    const { error } = await this.supabase
      .from('session_invites')
      .update({
        status: 'joined',
        responded_at: new Date().toISOString(),
      })
      .eq('session_id', sessionId)
      .eq('player_id', playerId)
      .eq('status', 'pending');
    if (error) {
      console.warn('[sessions] mark session invite joined failed', error);
    }
  }

  /**
   * Join a team_review session via session_participants (max 5).
   * Rejoin after refresh is a no-op. Full sessions throw a clean error.
   * sessions.player_id stays null — participants table is source of truth.
   */
  async joinTeamReviewParticipant(
    sessionId: string,
    playerId: string
  ): Promise<ReviewSession> {
    const existing = await this.getSession(sessionId);
    if (!existing) {
      throw new Error('Session not found, or you do not have access.');
    }
    if (existing.session_type !== 'team_review') {
      throw new Error('This session is not a team review.');
    }
    if (existing.status !== 'live') {
      throw new Error('This session is not open to join.');
    }

    const { data: alreadyIn, error: lookupError } = await this.supabase
      .from('session_participants')
      .select('player_id')
      .eq('session_id', sessionId)
      .eq('player_id', playerId)
      .maybeSingle();

    console.log('[team-review] participant lookup:', alreadyIn, lookupError);

    if (lookupError) throw lookupError;
    if (alreadyIn) {
      await this.markSessionInviteJoined(sessionId, playerId);
      return existing;
    }

    const { error: insertError } = await this.supabase.from('session_participants').insert({
      session_id: sessionId,
      player_id: playerId,
    });

    console.log('[team-review] participant insert:', insertError);

    if (!insertError) {
      this.baselines.ensureForFirstSession(existing.coach_id, playerId);
      await this.markSessionInviteJoined(sessionId, playerId);
      return existing;
    }

    // Unique violation — concurrent rejoin / already seated.
    if (insertError.code === '23505') {
      await this.markSessionInviteJoined(sessionId, playerId);
      return existing;
    }

    // Cap enforced by RLS WITH CHECK — treat as full (and verify via count).
    const count = await this.countTeamReviewParticipants(sessionId);
    if (count >= TEAM_REVIEW_MAX_PLAYERS) {
      throw new Error('This session is full');
    }

    const msg = (insertError.message || '').toLowerCase();
    if (
      insertError.code === '42501' ||
      msg.includes('policy') ||
      msg.includes('row-level security') ||
      msg.includes('check')
    ) {
      throw new Error('This session is full');
    }

    throw insertError;
  }

  async countTeamReviewParticipants(sessionId: string): Promise<number> {
    const { count, error } = await this.supabase
      .from('session_participants')
      .select('*', { count: 'exact', head: true })
      .eq('session_id', sessionId);
    if (error) {
      console.warn('[sessions] team participant count failed', error);
      return 0;
    }
    return count ?? 0;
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
   * First player to open a coach-uploaded solo_recording watch link claims player_id.
   * Enables notes / flags / explanation RLS for player view mode.
   */
  async claimSoloRecordingPlayer(
    sessionId: string,
    playerId: string
  ): Promise<ReviewSession> {
    const existing = await this.getSession(sessionId);
    if (!existing) {
      throw new Error('Session not found, or you do not have access.');
    }
    if (existing.session_type !== 'solo_recording') {
      throw new Error('This session is not a recorded review.');
    }
    if (existing.status !== 'reviewing' && existing.status !== 'completed') {
      throw new Error('This recording is not ready for player review yet.');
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
      .eq('session_type', 'solo_recording')
      .is('player_id', null)
      .in('status', ['reviewing', 'completed'])
      .select('*')
      .maybeSingle();

    if (error) throw error;
    if (data) {
      const claimed = data as ReviewSession;
      this.baselines.ensureForFirstSession(claimed.coach_id, claimed.player_id);
      return claimed;
    }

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
    const session = data as ReviewSession;

    if (
      status === 'reviewing' &&
      session.session_type === 'solo_recording' &&
      session.player_id
    ) {
      try {
        await this.notifySoloReviewReady(session);
      } catch (err) {
        // Session already moved to reviewing — don't fail End Session.
        console.error('[sessions] solo_review_ready notification failed', err);
        this.lastSoloNotifyError = err instanceof Error ? err.message : String(err);
      }
    }

    return session;
  }

  /** Cleared/read by host-live after Finish Recording when notify fails. */
  lastSoloNotifyError: string | null = null;

  private async notifySoloReviewReady(session: ReviewSession): Promise<void> {
    if (!session.player_id) return;
    this.lastSoloNotifyError = null;
    const { data: coach } = await this.supabase
      .from('profiles')
      .select('display_name')
      .eq('id', session.coach_id)
      .maybeSingle();
    const coachName =
      (coach as { display_name: string | null } | null)?.display_name?.trim() || 'Coach';
    await this.notifications.createForUser(session.player_id, 'solo_review_ready', {
      session_id: session.id,
      coach_name: coachName,
    });
    console.log('[sessions] solo_review_ready notified', {
      sessionId: session.id,
      playerId: session.player_id,
    });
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

    // Temporary debug — Team Review join failures (RLS vs missing row).
    console.log('[team-review] session fetch result:', data, error);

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
