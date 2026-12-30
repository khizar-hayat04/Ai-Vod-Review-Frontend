import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import { API_BASE_URL } from '../api.config';
import {
  CoachNoteRow,
  CoachPendingSoloSession,
  CoachReminder,
  CoachSessionStatistics,
  CoachSessionStatsPeriod,
  CoachSessionsPageData,
  CoachWorkspaceSession,
  MistakeClusterGroup,
  MistakeClusterInput,
  PlayerEndorsement,
  PlayerPersonalNote,
  PlayerTestimonial,
  WorkspaceCoach,
  WorkspaceCoachConnectionPreview,
  WorkspaceCoachDetail,
  WorkspaceMistakeNote,
  WorkspaceExplanationNote,
  WorkspaceResumeSession,
  TeamRosterNoteStats,
  WorkspaceStudent,
  WorkspaceStudentDetail,
  WorkspaceStudentSession,
  StudentGameplaySubmission,
  CoachReceivedGameplaySubmission,
} from './workspace.model';
import { SessionStatus, SessionType, SoloReviewState } from '../sessions/session.model';
import { SessionNoteCategory } from '../sessions/session-notes.service';
import { explanationDisplayTitle } from '../sessions/explanations.service';
import { SessionProgressService } from '../sessions/session-progress.service';
import { ResumableUploadService, ResumableUploadSession, ResumableUploadResult } from '../shared/resumable-upload.service';

interface CoachReminderRow {
  id: string;
  coach_id: string;
  reminder_date: string;
  reminder_time: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface GameplaySubmissionQueryRow {
  id: string;
  student_id: string;
  coach_id: string;
  gameplay_id: string;
  filename: string;
  duration_seconds: number | string | null;
  submitted_at: string;
  coach?: SessionListRow['coach'];
  student?: SessionListRow['player'];
}

const REMINDERS_LOCAL_PREFIX = 'vod-coach-reminders:';

interface SessionListRow {
  id: string;
  player_id: string | null;
  coach_id?: string | null;
  created_at: string;
  status: SessionStatus;
  session_type?: string | null;
  duration_seconds?: number | string | null;
  narration_video_url?: string | null;
  player?: { display_name: string | null } | { display_name: string | null }[] | null;
  coach?: { display_name: string | null } | { display_name: string | null }[] | null;
}

interface PendingSoloSessionRow {
  id: string;
  player_id: string | null;
  created_at: string;
  status: SessionStatus;
  video_url: string | null;
  video_uploaded_at: string | null;
  student_upload_requested: boolean | null;
  link_shared_at: string | null;
  duration_seconds: number | string | null;
  review_state: SoloReviewState | null;
  player: { display_name: string | null } | { display_name: string | null }[] | null;
}

interface MistakeNoteQueryRow {
  id: string;
  text: string | null;
  video_timestamp: number | string;
  session_id: string;
  category: SessionNoteCategory;
  player_id?: string | null;
}

interface ExplanationQueryRow {
  id: string;
  title: string | null;
  video_timestamp: number | string;
  session_id: string;
}

interface CoachStudentConnectionRow {
  coach_id?: string;
  student_id?: string;
  coach?: SessionListRow['coach'];
  student?: SessionListRow['player'];
}

/** Categories surfaced as their own workspace panel. */
type PanelNoteCategory = Extract<SessionNoteCategory, 'mistake' | 'good_play'>;

const PANEL_NOTE_CATEGORIES: PanelNoteCategory[] = ['mistake', 'good_play'];

const WORKSPACE_STATUSES: SessionStatus[] = ['reviewing', 'completed'];
const RECENT_SESSION_PAGE_SIZE = 10;

@Injectable({ providedIn: 'root' })
export class WorkspaceService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly http = inject(HttpClient);
  private readonly progress = inject(SessionProgressService);
  private readonly resumableUploads = inject(ResumableUploadService);

  /**
   * Fuzzy-groups note texts server-side. `minCount` is the smallest group size
   * worth returning — 2 keeps only recurring patterns, 1 includes one-offs.
   */
  async clusterMistakes(
    mistakes: MistakeClusterInput[],
    minCount = 2
  ): Promise<MistakeClusterGroup[]> {
    const res = await firstValueFrom(
      this.http.post<{ groups: MistakeClusterGroup[] }>(`${API_BASE_URL}/mistakes/cluster`, {
        mistakes,
        min_count: minCount,
      })
    );
    return res?.groups ?? [];
  }

  async listStudents(coachId: string): Promise<WorkspaceStudent[]> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('id, player_id, created_at, status, player:profiles!player_id(display_name)')
      .eq('coach_id', coachId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false)
      .not('player_id', 'is', null)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const rows = (data ?? []) as SessionListRow[];
    const byPlayer = new Map<
      string,
      { displayName: string; sessionCount: number; lastSessionAt: string }
    >();

    for (const row of rows) {
      const playerId = row.player_id;
      if (!playerId) continue;
      const existing = byPlayer.get(playerId);
      const displayName = this.pickDisplayName(row.player) || 'Student';
      if (!existing) {
        byPlayer.set(playerId, {
          displayName,
          sessionCount: 1,
          lastSessionAt: row.created_at,
        });
      } else {
        existing.sessionCount += 1;
        // rows are newest-first; keep first lastSessionAt
      }
    }

    await this.mergeTeamReviewStudents(coachId, byPlayer);

    const { data: connections, error: connectionsError } = await this.supabase
      .from('coach_student_connections')
      .select('student_id, student:profiles!student_id(display_name)')
      .eq('coach_id', coachId);
    if (connectionsError) throw connectionsError;

    for (const connection of (connections ?? []) as CoachStudentConnectionRow[]) {
      const playerId = connection.student_id;
      if (!playerId || byPlayer.has(playerId)) continue;
      byPlayer.set(playerId, {
        displayName: this.pickDisplayName(connection.student) || 'Student',
        sessionCount: 0,
        lastSessionAt: '',
      });
    }

    const notes = await this.listNotesForCoach(coachId);
    const noteByPlayer = new Map(
      notes.map((n) => [n.player_id, (n.notes ?? '').toString()])
    );

    return [...byPlayer.entries()]
      .map(([playerId, info]) => ({
        playerId,
        displayName: info.displayName,
        sessionCount: info.sessionCount,
        lastSessionAt: info.lastSessionAt || null,
        noteBody: noteByPlayer.get(playerId) ?? '',
      }))
      .sort((a, b) =>
        (b.lastSessionAt ?? '').localeCompare(a.lastSessionAt ?? '')
      );
  }

  async createCoachConnectionCode(): Promise<{ code: string; expiresAt: string }> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in as a coach to add a student.');

    const result = await firstValueFrom(
      this.http.post<{ code: string; expires_at: string }>(
        `${API_BASE_URL}/coaches/connection-codes`,
        {},
        { headers: { Authorization: `Bearer ${accessToken}` } }
      )
    );
    if (!result.code || !result.expires_at) {
      throw new Error('The server returned an invalid connection code.');
    }
    return { code: result.code, expiresAt: result.expires_at };
  }

  async previewCoachConnectionCode(
    code: string
  ): Promise<WorkspaceCoachConnectionPreview> {
    const result = await this.postStudentConnectionCode<{
      coach?: {
        id?: string;
        display_name?: string;
        username?: string | null;
        avatar_url?: string | null;
      };
    }>('/students/connection-codes/preview', code);
    const coach = result?.coach;
    if (!coach?.id || !coach.display_name) {
      throw new Error('The server returned an invalid coach profile.');
    }
    return {
      coachId: coach.id,
      displayName: coach.display_name,
      username: coach.username ?? null,
      avatarUrl: coach.avatar_url ?? null,
    };
  }

  async redeemCoachConnectionCode(code: string): Promise<void> {
    const result = await this.postStudentConnectionCode<{ connected?: boolean }>(
      '/students/connection-codes/redeem',
      code
    );
    if (result?.connected !== true) {
      throw new Error('The server did not confirm the coach connection.');
    }
  }

  private async postStudentConnectionCode<T>(path: string, code: string): Promise<T> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in as a student to add a coach.');

    return firstValueFrom(
      this.http.post<T>(
        `${API_BASE_URL}${path}`,
        { code },
        { headers: { Authorization: `Bearer ${accessToken}` } }
      )
    );
  }

  async listPendingSoloSessions(
    coachId: string
  ): Promise<{ unready: CoachPendingSoloSession[]; ready: CoachPendingSoloSession[] }> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select(
        'id, player_id, created_at, status, video_url, video_uploaded_at, student_upload_requested, link_shared_at, duration_seconds, review_state, player:profiles!player_id(display_name)'
      )
      .eq('coach_id', coachId)
      .eq('session_type', 'solo_recording')
      .eq('student_upload_requested', true)
      .in('status', ['uploading', 'live']);

    if (error) throw error;

    const unready: CoachPendingSoloSession[] = [];
    const ready: CoachPendingSoloSession[] = [];
    for (const row of (data ?? []) as PendingSoloSessionRow[]) {
      const state = row.review_state;
      if (state?.startedAt || state?.endedAt) continue;

      const session: CoachPendingSoloSession = {
        sessionId: row.id,
        playerName: this.pickDisplayName(row.player) || null,
        createdAt: row.created_at,
        videoUploadedAt: row.video_uploaded_at,
        durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
      };
      const hasVideo = !!row.video_url?.trim();
      if (
        row.status === 'uploading' &&
        !!row.link_shared_at &&
        !hasVideo &&
        row.player_id === null &&
        row.video_uploaded_at === null
      ) {
        unready.push(session);
      } else if (row.status === 'live' && hasVideo && row.player_id !== null) {
        ready.push(session);
      }
    }

    unready.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    ready.sort((a, b) => {
      if (!a.videoUploadedAt) return b.videoUploadedAt ? 1 : 0;
      if (!b.videoUploadedAt) return -1;
      return Date.parse(a.videoUploadedAt) - Date.parse(b.videoUploadedAt);
    });
    return { unready, ready };
  }

  async cancelUnreadySoloSession(sessionId: string): Promise<void> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to cancel this session.');

    await firstValueFrom(
      this.http.delete(`${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/cancel-unready`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
    );
  }

  async cancelReadySoloSession(sessionId: string, reason: string): Promise<boolean> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to cancel this session.');

    const result = await firstValueFrom(
      this.http.request<{ notified?: boolean }>(
        'DELETE',
        `${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/cancel`,
        {
          body: { reason: reason.trim() },
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      )
    );
    return result.notified === true;
  }

  async dismissExpiredReadySoloSession(sessionId: string): Promise<void> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to dismiss this session.');

    await firstValueFrom(
      this.http.delete(
        `${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/dismiss-expired-ready`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      )
    );
  }

  subscribeToPendingSoloSessions(
    coachId: string,
    onChange: () => void,
    subscriber = 'sessions-page'
  ): RealtimeChannel {
    return this.supabase
      .channel(`coach-pending-solo-sessions:${subscriber}:${coachId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'sessions',
          filter: `coach_id=eq.${coachId}`,
        },
        () => onChange()
      )
      .subscribe();
  }

  subscribeToCoachStudentConnections(
    userId: string,
    role: 'coach' | 'player',
    onChange: () => void,
    subscriber = 'workspace'
  ): RealtimeChannel {
    const column = role === 'coach' ? 'coach_id' : 'student_id';
    return this.supabase
      .channel(`coach-student-connections:${role}:${subscriber}:${userId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'coach_student_connections',
          filter: `${column}=eq.${userId}`,
        },
        () => onChange()
      )
      .subscribe();
  }

  async removeChannel(channel: RealtimeChannel | null): Promise<void> {
    if (!channel) return;
    await this.supabase.removeChannel(channel);
  }

  /**
   * Coach Sessions page: unfinished Record sessions + completed/reviewing history.
   * Scoped to this coach via coach_id (RLS also requires auth.uid() = coach_id).
   */
  async listCoachSessionsPage(coachId: string, page = 1): Promise<CoachSessionsPageData> {
    const { data: authData, error: authError } = await this.supabase.auth.getSession();
    if (authError) throw authError;
    const accessToken = authData.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to load coach sessions.');

    try {
      await firstValueFrom(
        this.http.post(
          `${API_BASE_URL}/sessions/expire-paused`,
          {},
          { headers: { Authorization: `Bearer ${accessToken}` } }
        )
      );
    } catch (cleanupError) {
      console.warn(
        '[workspace] expired Record session cleanup failed; scheduled cleanup will retry',
        cleanupError
      );
    }

    type PageRow = SessionListRow & {
      uploaded_at?: string | null;
      review_state?: SoloReviewState | null;
      narration_video_url?: string | null;
      team_id?: string | null;
      team?: { team_name: string | null } | { team_name: string | null }[] | null;
    };

    const currentPage = Math.max(1, Math.floor(page));
    const start = (currentPage - 1) * RECENT_SESSION_PAGE_SIZE;
    const [continueResponse, recentResponse] = await Promise.all([
      this.supabase
        .from('sessions')
        .select(
          'id, player_id, created_at, uploaded_at, status, session_type, duration_seconds, review_state, narration_video_url, team_id, player:profiles!player_id(display_name), team:teams!team_id(team_name)'
        )
        .eq('coach_id', coachId)
        .eq('hidden_from_coach', false)
        .eq('session_type', 'solo_recording')
        .eq('status', 'live')
        .filter('review_state->>pauseUsed', 'eq', 'true')
        .filter('review_state->>sessionPaused', 'eq', 'true')
        .order('created_at', { ascending: false }),
      this.supabase
        .from('sessions')
        .select(
          'id, player_id, created_at, status, session_type, duration_seconds, review_state, team_id, player:profiles!player_id(display_name), team:teams!team_id(team_name)',
          { count: 'exact' }
        )
        .eq('coach_id', coachId)
        .eq('hidden_from_coach', false)
        .in('status', WORKSPACE_STATUSES)
        .order('created_at', { ascending: false })
        .range(start, start + RECENT_SESSION_PAGE_SIZE - 1),
    ]);

    if (continueResponse.error) throw continueResponse.error;
    if (recentResponse.error) throw recentResponse.error;

    const resumable = ((continueResponse.data ?? []) as PageRow[])
      .filter((row) => {
        const state = row.review_state;
        const deadline = state?.pauseExpiresAt ? Date.parse(state.pauseExpiresAt) : NaN;
        return state?.pauseUsed === true &&
          state.sessionPaused === true &&
          !!state.continueLaterSavedAt &&
          !!row.narration_video_url?.trim() &&
          !state.continuedTo &&
          !state.endedAt &&
          Number.isFinite(deadline) &&
          deadline > Date.now();
      })
      .map((row) => ({
        ...this.mapCoachWorkspaceSession(row),
        playerName: this.pickDisplayName(row.player) ?? '',
        partNumber: row.review_state?.partNumber ?? 1,
      }))
      .sort(
        (a, b) =>
          Date.parse(a.pauseExpiresAt ?? '') - Date.parse(b.pauseExpiresAt ?? '')
      );

    const recentSessions = ((recentResponse.data ?? []) as PageRow[])
      .map((row) => this.mapCoachWorkspaceSession(row));

    await this.attachNoteAndFlagCounts(recentSessions);

    return {
      continueSessions: resumable,
      recentSessions,
      recentSessionCount: recentResponse.count ?? 0,
      recentPage: currentPage,
      recentPageSize: RECENT_SESSION_PAGE_SIZE,
    };
  }

  async continueSavedSoloSession(sessionId: string): Promise<string> {
    const { data, error } = await this.supabase.rpc('continue_saved_solo_record_session', {
      p_session_id: sessionId,
    });
    if (error) throw error;
    if (typeof data !== 'string' || !data) {
      throw new Error('Continuation did not return a session id.');
    }
    return data;
  }

  async getCoachSessionStatistics(
    coachId: string,
    period: CoachSessionStatsPeriod
  ): Promise<CoachSessionStatistics> {
    const { data, error } = await this.supabase.rpc('coach_session_statistics', {
      p_coach_id: coachId,
      p_period: period,
    });
    if (error) throw error;
    return data as CoachSessionStatistics;
  }

  async discardPausedRecordSession(sessionId: string): Promise<void> {
    const { data: authData, error: authError } = await this.supabase.auth.getSession();
    if (authError) throw authError;
    const accessToken = authData.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to discard a session.');

    await firstValueFrom(
      this.http.delete(`${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/discard-paused`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
    );
  }

  private mapCoachWorkspaceSession(row: SessionListRow & {
    uploaded_at?: string | null;
    review_state?: SoloReviewState | null;
    team_id?: string | null;
    team?: { team_name: string | null } | { team_name: string | null }[] | null;
  }): CoachWorkspaceSession {
    const reviewState = row.review_state ?? null;
    const durationFromState = Number(reviewState?.durationSeconds);
    const durationFromRow = Number(row.duration_seconds);
    const durationSeconds =
      Number.isFinite(durationFromState) && durationFromState > 0
        ? durationFromState
        : Number.isFinite(durationFromRow) && durationFromRow > 0
          ? durationFromRow
          : null;
    const lastSeek = reviewState?.seeks?.length
      ? reviewState.seeks[reviewState.seeks.length - 1]?.at
      : null;
    const lastActivityAt = [
      lastSeek,
      reviewState?.pausedAt,
      row.uploaded_at,
      reviewState?.startedAt,
      row.created_at,
    ]
      .filter((value): value is string => !!value)
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? row.created_at;
    const sessionType = (row.session_type || 'live') as SessionType;
    return {
      sessionId: row.id,
      playerName: this.sessionClientLabel(row, sessionType),
      sessionType,
      createdAt: row.created_at,
      lastActivityAt,
      pausedAt: reviewState?.pausedAt ?? null,
      durationSeconds,
      pauseExpiresAt: reviewState?.sessionPaused ? reviewState.pauseExpiresAt ?? null : null,
      canResume: reviewState?.pauseUsed === true && reviewState.sessionPaused === true,
      noteCount: 0,
      flagCount: 0,
    };
  }

  async getStudentDetail(
    coachId: string,
    playerId: string
  ): Promise<WorkspaceStudentDetail | null> {
    const { data: sessionRows, error: sessionsError } = await this.supabase
      .from('sessions')
      .select('id, created_at, duration_seconds, player:profiles!player_id(display_name)')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false)
      .order('created_at', { ascending: false });

    if (sessionsError) throw sessionsError;
    const oneToOne = (sessionRows ?? []) as SessionListRow[];
    const teamRows = await this.listTeamSessionsForPair(coachId, playerId, 'coach');
    const rows = this.mergeSessionRows([...oneToOne, ...teamRows]);
    const { data: connectionRows, error: connectionError } = await this.supabase
      .from('coach_student_connections')
      .select('student_id, student:profiles!student_id(display_name)')
      .eq('coach_id', coachId)
      .eq('student_id', playerId)
      .limit(1);
    if (connectionError) throw connectionError;
    const connection = (connectionRows ?? [])[0] as CoachStudentConnectionRow | undefined;
    if (rows.length === 0 && !connection) return null;

    const sessions = rows.length
      ? await this.buildSessionsWithMistakes(rows, undefined, playerId)
      : [];
    const mistakeCount = sessions.reduce((sum, s) => sum + s.mistakes.length, 0);
    const displayName =
      this.pickDisplayName(oneToOne[0]?.player) ||
      this.pickDisplayName(connection?.student) ||
      (await this.lookupDisplayName(playerId)) ||
      'Student';

    return {
      playerId,
      displayName,
      sessionCount: rows.length,
      mistakeCount,
      lastSessionAt: rows[0]?.created_at ?? null,
      sessions,
    };
  }

  /**
   * Mistake / good-play totals for a roster, across every session this coach
   * has had with those players (1:1 + Team Review notes attributed to them).
   * Not scoped to a single team's sessions.
   */
  async getTeamRosterNoteStats(
    coachId: string,
    playerIds: string[]
  ): Promise<TeamRosterNoteStats> {
    const byPlayer: TeamRosterNoteStats['byPlayer'] = {};
    const mistakes: TeamRosterNoteStats['mistakes'] = [];
    for (const id of playerIds) {
      byPlayer[id] = { mistakeCount: 0, goodPlayCount: 0 };
    }
    if (playerIds.length === 0) {
      return { byPlayer, sessionTrend: [], mistakes };
    }

    const roster = new Set(playerIds);

    const { data: oneToOne, error: oneErr } = await this.supabase
      .from('sessions')
      .select('id, created_at, player_id, session_type')
      .eq('coach_id', coachId)
      .in('player_id', playerIds)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false);
    if (oneErr) throw oneErr;

    const { data: teamSessions, error: teamErr } = await this.supabase
      .from('sessions')
      .select(
        'id, created_at, player_id, session_type, participants:session_participants(player_id)'
      )
      .eq('coach_id', coachId)
      .in('session_type', ['team_review', 'live_watch'])
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false);
    if (teamErr) {
      console.warn('[workspace] team analysis sessions failed', teamErr);
    }

    type SessionMeta = {
      id: string;
      createdAt: string;
      playerId: string | null;
      isTeam: boolean;
    };
    const sessions = new Map<string, SessionMeta>();

    for (const row of (oneToOne ?? []) as Array<{
      id: string;
      created_at: string;
      player_id: string | null;
    }>) {
      sessions.set(row.id, {
        id: row.id,
        createdAt: row.created_at,
        playerId: row.player_id,
        isTeam: false,
      });
    }

    for (const row of (teamSessions ?? []) as Array<{
      id: string;
      created_at: string;
      player_id: string | null;
      session_type?: string | null;
      participants?: Array<{ player_id?: string }> | { player_id?: string } | null;
    }>) {
      const isLiveWatch = row.session_type === 'live_watch';
      if (!isLiveWatch) {
        const raw = row.participants ?? [];
        const list = Array.isArray(raw) ? raw : [raw];
        const hasRoster = list.some((p) => p?.player_id && roster.has(p.player_id));
        if (!hasRoster) continue;
      }
      sessions.set(row.id, {
        id: row.id,
        createdAt: row.created_at,
        playerId: row.player_id,
        isTeam: true,
      });
    }

    const sessionTrendMap = new Map<
      string,
      TeamRosterNoteStats['sessionTrend'][number]
    >();
    for (const session of sessions.values()) {
      sessionTrendMap.set(session.id, {
        sessionId: session.id,
        createdAt: session.createdAt,
        mistakeCount: 0,
      });
    }

    const sessionIds = [...sessions.keys()];
    if (sessionIds.length === 0) {
      return { byPlayer, sessionTrend: [], mistakes };
    }

    const { data: notes, error: notesErr } = await this.supabase
      .from('session_notes')
      .select('id, category, session_id, player_id, text, video_timestamp')
      .in('category', PANEL_NOTE_CATEGORIES)
      .in('session_id', sessionIds);
    if (notesErr) throw notesErr;

    for (const note of (notes ?? []) as Array<{
      category: SessionNoteCategory;
      session_id: string;
      player_id?: string | null;
      text?: string | null;
      video_timestamp?: number | null;
    }>) {
      const session = sessions.get(note.session_id);
      if (!session) continue;
      const attributed = session.isTeam ? note.player_id ?? null : session.playerId;
      if (!attributed || !roster.has(attributed)) continue;
      const bucket = byPlayer[attributed];
      if (!bucket) continue;
      if (note.category === 'mistake') {
        bucket.mistakeCount += 1;
        const trend = sessionTrendMap.get(session.id);
        if (trend) trend.mistakeCount += 1;
        if (note.text?.trim()) {
          mistakes.push({
            text: note.text.trim(),
            playerId: attributed,
            sessionDate: session.createdAt,
            timestamp: Number(note.video_timestamp) || 0,
          });
        }
      } else if (note.category === 'good_play') {
        bucket.goodPlayCount += 1;
      }
    }

    const sessionTrend = [...sessionTrendMap.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt)
    );
    return { byPlayer, sessionTrend, mistakes };
  }

  /** Distinct coaches for the current player (reviewing/completed), newest-first. */
  async listCoaches(playerId: string): Promise<WorkspaceCoach[]> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('id, coach_id, created_at, status, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_player', false)
      .not('coach_id', 'is', null)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const rows = (data ?? []) as SessionListRow[];
    const byCoach = new Map<
      string,
      { displayName: string; sessionCount: number; lastSessionAt: string }
    >();

    for (const row of rows) {
      const coachId = row.coach_id;
      if (!coachId) continue;
      const existing = byCoach.get(coachId);
      const displayName = this.pickDisplayName(row.coach) || 'Coach';
      if (!existing) {
        byCoach.set(coachId, {
          displayName,
          sessionCount: 1,
          lastSessionAt: row.created_at,
        });
      } else {
        existing.sessionCount += 1;
      }
    }

    await this.mergeTeamReviewCoaches(playerId, byCoach);

    const { data: connections, error: connectionsError } = await this.supabase
      .from('coach_student_connections')
      .select('coach_id, coach:profiles!coach_id(display_name)')
      .eq('student_id', playerId);
    if (connectionsError) throw connectionsError;

    for (const connection of (connections ?? []) as CoachStudentConnectionRow[]) {
      const coachId = connection.coach_id;
      if (!coachId || byCoach.has(coachId)) continue;
      byCoach.set(coachId, {
        displayName: this.pickDisplayName(connection.coach) || 'Coach',
        sessionCount: 0,
        lastSessionAt: '',
      });
    }

    return [...byCoach.entries()]
      .map(([coachId, info]) => ({
        coachId,
        displayName: info.displayName,
        sessionCount: info.sessionCount,
        lastSessionAt: info.lastSessionAt || null,
      }))
      .sort((a, b) =>
        (b.lastSessionAt ?? '').localeCompare(a.lastSessionAt ?? '')
      );
  }

  async listStudentGameplaySubmissions(
    studentId: string
  ): Promise<StudentGameplaySubmission[]> {
    const { data, error } = await this.supabase
      .from('gameplay_submissions')
      .select(
        'id, student_id, coach_id, gameplay_id, filename, duration_seconds, submitted_at, coach:profiles!coach_id(display_name)'
      )
      .eq('student_id', studentId)
      .order('submitted_at', { ascending: false });
    if (error) throw error;

    return ((data ?? []) as GameplaySubmissionQueryRow[]).map((row) => ({
      submissionId: row.id,
      coachId: row.coach_id,
      coachName: this.pickDisplayName(row.coach) || 'Coach',
      gameplayId: row.gameplay_id,
      filename: row.filename,
      submittedAt: row.submitted_at,
    }));
  }

  async listReceivedGameplaySubmissions(
    coachId: string
  ): Promise<CoachReceivedGameplaySubmission[]> {
    const { data, error } = await this.supabase
      .from('gameplay_submissions')
      .select(
        'id, student_id, coach_id, gameplay_id, filename, duration_seconds, submitted_at, student:profiles!student_id(display_name)'
      )
      .eq('coach_id', coachId)
      .order('submitted_at', { ascending: false });
    if (error) throw error;

    return ((data ?? []) as GameplaySubmissionQueryRow[]).map((row) => ({
      submissionId: row.id,
      studentId: row.student_id,
      studentName: this.pickDisplayName(row.student) || 'Student',
      filename: row.filename,
      durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
      submittedAt: row.submitted_at,
    }));
  }

  async createGameplaySubmissionUpload(args: {
    uploadRef: string;
    coachIds: string[];
    gameplayId: string;
    relativePath: string;
    file: File;
    lastModified: number;
    durationSeconds: number | null;
    onProgress?: (percent: number) => void;
  }): Promise<ResumableUploadSession> {
    const accessToken = await this.requireStudentAccessToken();
    const uploadRef = args.uploadRef;
    return this.resumableUploads.createSession({
      apiBaseUrl: API_BASE_URL,
      sessionId: uploadRef,
      resourcePath: `/gameplay-r2-uploads/${uploadRef}`,
      file: args.file,
      authorizationToken: accessToken,
      directMultipart: true,
      onProgress: args.onProgress,
      initBody: {
        coach_ids: args.coachIds,
        gameplay_id: args.gameplayId,
        source_path: args.relativePath,
        last_modified: args.lastModified,
        duration_seconds: args.durationSeconds,
      },
    });
  }

  async linkExistingGameplaySubmission(
    coachId: string,
    gameplayId: string
  ): Promise<Pick<ResumableUploadResult, 'submission_id' | 'submitted_at'>> {
    const accessToken = await this.requireStudentAccessToken();
    return firstValueFrom(
      this.http.post<Pick<ResumableUploadResult, 'submission_id' | 'submitted_at'>>(
        `${API_BASE_URL}/students/gameplay-submissions/link`,
        { coach_id: coachId, gameplay_id: gameplayId },
        { headers: { Authorization: `Bearer ${accessToken}` } }
      )
    );
  }

  async openGameplaySubmissionReview(submissionId: string): Promise<string> {
    const accessToken = await this.requireStudentAccessTokenForCoach();
    const response = await firstValueFrom(this.http.post<{ session_id: string }>(
      `${API_BASE_URL}/gameplay-submissions/${encodeURIComponent(submissionId)}/review-session`,
      {},
      { headers: { Authorization: `Bearer ${accessToken}` } }
    ));
    return response.session_id;
  }

  subscribeToReceivedGameplaySubmissions(
    coachId: string,
    onChange: () => void
  ): RealtimeChannel {
    return this.supabase
      .channel(`coach-gameplay-submissions:${coachId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'gameplay_submissions',
          filter: `coach_id=eq.${coachId}`,
        },
        onChange
      )
      .subscribe();
  }

  private async requireStudentAccessToken(): Promise<string> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in as a student to send gameplay.');
    return accessToken;
  }

  private async requireStudentAccessTokenForCoach(): Promise<string> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to review gameplay.');
    return accessToken;
  }

  /**
   * Newest session the player can still open in Review Mode, across all coaches.
   * Null when they have no reviewable history yet.
   */
  async getLatestPlayerSession(playerId: string): Promise<WorkspaceResumeSession | null> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('id, coach_id, created_at, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_player', false)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    const oneToOne = data as SessionListRow | null;
    const teamRows = await this.listTeamSessionsForPlayer(playerId);
    const candidates = this.mergeSessionRows([
      ...(oneToOne ? [oneToOne] : []),
      ...teamRows,
    ]);
    const row = candidates[0] ?? null;
    if (!row) return null;

    const watched = await this.progress.listWatchedSessionIds([row.id], playerId);

    return {
      sessionId: row.id,
      coachId: row.coach_id ?? null,
      coachName: this.pickDisplayName(row.coach) || 'Coach',
      createdAt: row.created_at,
      unwatched: !watched.has(row.id),
    };
  }

  /** Sessions + mistakes for one coach–player pair (player's view of the same data). */
  async getCoachDetail(
    playerId: string,
    coachId: string
  ): Promise<WorkspaceCoachDetail | null> {
    const { data: sessionRows, error: sessionsError } = await this.supabase
      .from('sessions')
      .select('id, created_at, duration_seconds, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .eq('coach_id', coachId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_player', false)
      .order('created_at', { ascending: false });

    if (sessionsError) throw sessionsError;
    const oneToOne = (sessionRows ?? []) as SessionListRow[];
    const teamRows = await this.listTeamSessionsForPair(coachId, playerId, 'player');
    const rows = this.mergeSessionRows([...oneToOne, ...teamRows]);
    const { data: connectionRows, error: connectionError } = await this.supabase
      .from('coach_student_connections')
      .select('coach_id, coach:profiles!coach_id(display_name)')
      .eq('coach_id', coachId)
      .eq('student_id', playerId)
      .limit(1);
    if (connectionError) throw connectionError;
    const connection = (connectionRows ?? [])[0] as CoachStudentConnectionRow | undefined;
    if (rows.length === 0 && !connection) return null;

    const sessions = rows.length
      ? await this.buildSessionsWithMistakes(rows, playerId, playerId)
      : [];
    const mistakeCount = sessions.reduce((sum, s) => sum + s.mistakes.length, 0);
    const goodPlayCount = sessions.reduce((sum, s) => sum + s.goodPlays.length, 0);
    const trainingSeconds = sessions.reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0);
    const displayName =
      this.pickDisplayName(oneToOne[0]?.coach) ||
      this.pickDisplayName(rows[0]?.coach) ||
      this.pickDisplayName(connection?.coach) ||
      'Coach';

    return {
      coachId,
      displayName,
      sessionCount: rows.length,
      mistakeCount,
      goodPlayCount,
      trainingSeconds,
      lastSessionAt: rows[0]?.created_at ?? null,
      sessions,
    };
  }

  /**
   * `progressPlayerId` is only passed from player-facing views; coach views leave
   * it out so `unwatched` stays false rather than reading as "everything is new".
   * `attributedPlayerId` filters Team Review notes to that student's rows.
   */
  private async buildSessionsWithMistakes(
    rows: SessionListRow[],
    progressPlayerId?: string,
    attributedPlayerId?: string
  ): Promise<WorkspaceStudentSession[]> {
    const sessionIds = rows.map((r) => r.id);
    const teamSessionIds = new Set(
      rows.filter((r) => !r.player_id).map((r) => r.id)
    );
    const [notesBySession, explanationsBySession, watchedIds] = await Promise.all([
      this.listNotesGroupedBySession(sessionIds, attributedPlayerId, teamSessionIds),
      this.listExplanationsGroupedBySession(sessionIds),
      progressPlayerId
        ? this.progress.listWatchedSessionIds(sessionIds, progressPlayerId)
        : Promise.resolve(null),
    ]);
    const total = rows.length;
    const newestFirst = (a: WorkspaceMistakeNote, b: WorkspaceMistakeNote) =>
      b.videoTimestamp - a.videoTimestamp;
    const newestExpFirst = (a: WorkspaceExplanationNote, b: WorkspaceExplanationNote) =>
      b.videoTimestamp - a.videoTimestamp;
    return rows.map((row, index) => {
      const notes = notesBySession.get(row.id);
      const duration = Number(row.duration_seconds);
      return {
        sessionId: row.id,
        createdAt: row.created_at,
        sessionNumber: total - index,
        mistakes: [...(notes?.mistake ?? [])].sort(newestFirst),
        goodPlays: [...(notes?.good_play ?? [])].sort(newestFirst),
        explanations: [...(explanationsBySession.get(row.id) ?? [])].sort(newestExpFirst),
        durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
        unwatched: watchedIds ? !watchedIds.has(row.id) : false,
      };
    });
  }

  private async listExplanationsGroupedBySession(
    sessionIds: string[]
  ): Promise<Map<string, WorkspaceExplanationNote[]>> {
    const bySession = new Map<string, WorkspaceExplanationNote[]>();
    for (const id of sessionIds) bySession.set(id, []);
    if (sessionIds.length === 0) return bySession;

    const { data, error } = await this.supabase
      .from('explanations')
      .select('id, title, video_timestamp, session_id')
      .in('session_id', sessionIds);

    if (error) {
      console.warn('[workspace] explanation list failed', error);
      return bySession;
    }

    for (const row of (data ?? []) as ExplanationQueryRow[]) {
      const bucket = bySession.get(row.session_id);
      if (!bucket) continue;
      bucket.push({
        id: row.id,
        title: explanationDisplayTitle({ title: row.title }),
        videoTimestamp: Number(row.video_timestamp) || 0,
        sessionId: row.session_id,
      });
    }
    return bySession;
  }

  private async listNotesGroupedBySession(
    sessionIds: string[],
    attributedPlayerId?: string,
    teamSessionIds?: Set<string>
  ): Promise<Map<string, Record<PanelNoteCategory, WorkspaceMistakeNote[]>>> {
    const bySession = new Map<string, Record<PanelNoteCategory, WorkspaceMistakeNote[]>>();
    for (const id of sessionIds) bySession.set(id, { mistake: [], good_play: [] });
    if (sessionIds.length === 0) return bySession;

    const { data, error } = await this.supabase
      .from('session_notes')
      .select('id, text, video_timestamp, session_id, category, player_id')
      .in('category', PANEL_NOTE_CATEGORIES)
      .in('session_id', sessionIds);

    if (error) {
      console.error('[workspace] session note list failed', error);
      throw error;
    }

    for (const row of (data ?? []) as MistakeNoteQueryRow[]) {
      const isTeam = teamSessionIds?.has(row.session_id) ?? false;
      if (isTeam && attributedPlayerId) {
        if (row.player_id !== attributedPlayerId) continue;
      }
      const buckets = bySession.get(row.session_id);
      const bucket = buckets?.[row.category as PanelNoteCategory];
      if (!bucket) continue;
      bucket.push({
        id: row.id,
        text: row.text,
        videoTimestamp: Number(row.video_timestamp) || 0,
        sessionId: row.session_id,
      });
    }
    return bySession;
  }

  async getNote(coachId: string, playerId: string): Promise<string> {
    const { data, error } = await this.supabase
      .from('coach_student_notes')
      .select('notes')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .maybeSingle();

    if (error) throw error;
    return ((data as { notes?: string | null } | null)?.notes ?? '').toString();
  }

  async saveNote(coachId: string, playerId: string, body: string): Promise<void> {
    const trimmed = body.trim();
    const { error } = await this.supabase.from('coach_student_notes').upsert(
      {
        coach_id: coachId,
        player_id: playerId,
        notes: trimmed,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'coach_id,player_id' }
    );
    if (error) throw error;
  }

  /** Tags this coach has already given this player. */
  async listCoachEndorsements(
    coachId: string,
    playerId: string
  ): Promise<PlayerEndorsement[]> {
    const { data, error } = await this.supabase
      .from('player_endorsements')
      .select('id, coach_id, player_id, tag, created_at')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .order('created_at', { ascending: true });

    if (error) throw error;
    return ((data ?? []) as Array<{
      id: string;
      coach_id: string;
      player_id: string;
      tag: string;
      created_at: string;
    }>).map((row) => ({
      id: row.id,
      coachId: row.coach_id,
      playerId: row.player_id,
      tag: row.tag,
      createdAt: row.created_at,
    }));
  }

  /** Additive only — unique (coach, player, tag) prevents duplicates. */
  async addEndorsement(
    coachId: string,
    playerId: string,
    tag: string
  ): Promise<PlayerEndorsement> {
    const { data, error } = await this.supabase
      .from('player_endorsements')
      .insert({
        coach_id: coachId,
        player_id: playerId,
        tag: tag.trim(),
      })
      .select('id, coach_id, player_id, tag, created_at')
      .single();

    if (error) throw error;
    const row = data as {
      id: string;
      coach_id: string;
      player_id: string;
      tag: string;
      created_at: string;
    };
    return {
      id: row.id,
      coachId: row.coach_id,
      playerId: row.player_id,
      tag: row.tag,
      createdAt: row.created_at,
    };
  }

  async listCoachTestimonials(
    coachId: string,
    playerId: string
  ): Promise<PlayerTestimonial[]> {
    const { data, error } = await this.supabase
      .from('player_testimonials')
      .select('id, coach_id, player_id, text, is_featured, created_at')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return ((data ?? []) as Array<{
      id: string;
      coach_id: string;
      player_id: string;
      text: string;
      is_featured: boolean;
      created_at: string;
    }>).map((row) => ({
      id: row.id,
      coachId: row.coach_id,
      playerId: row.player_id,
      text: row.text,
      isFeatured: !!row.is_featured,
      createdAt: row.created_at,
    }));
  }

  async addTestimonial(
    coachId: string,
    playerId: string,
    text: string
  ): Promise<PlayerTestimonial> {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Testimonial text is required.');

    const { data, error } = await this.supabase
      .from('player_testimonials')
      .insert({
        coach_id: coachId,
        player_id: playerId,
        text: trimmed,
        is_featured: false,
      })
      .select('id, coach_id, player_id, text, is_featured, created_at')
      .single();

    if (error) throw error;
    const row = data as {
      id: string;
      coach_id: string;
      player_id: string;
      text: string;
      is_featured: boolean;
      created_at: string;
    };
    return {
      id: row.id,
      coachId: row.coach_id,
      playerId: row.player_id,
      text: row.text,
      isFeatured: !!row.is_featured,
      createdAt: row.created_at,
    };
  }

  /**
   * Player's private notebook. RLS restricts every row to player_id = auth.uid().
   */
  async listPersonalNotes(playerId: string): Promise<PlayerPersonalNote[]> {
    const { data, error } = await this.supabase
      .from('player_personal_notes')
      .select('id, player_id, body, created_at, updated_at')
      .eq('player_id', playerId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return ((data ?? []) as Array<{
      id: string;
      player_id: string;
      body: string | null;
      created_at: string;
      updated_at: string;
    }>).map((row) => this.mapPersonalNote(row));
  }

  async createPersonalNote(playerId: string, body: string): Promise<PlayerPersonalNote> {
    const trimmed = body.trim();
    if (!trimmed) throw new Error('Note cannot be empty.');
    const { data, error } = await this.supabase
      .from('player_personal_notes')
      .insert({ player_id: playerId, body: trimmed })
      .select('id, player_id, body, created_at, updated_at')
      .single();
    if (error) throw error;
    return this.mapPersonalNote(
      data as {
        id: string;
        player_id: string;
        body: string | null;
        created_at: string;
        updated_at: string;
      }
    );
  }

  async updatePersonalNote(noteId: string, body: string): Promise<PlayerPersonalNote> {
    const trimmed = body.trim();
    if (!trimmed) throw new Error('Note cannot be empty.');
    const { data, error } = await this.supabase
      .from('player_personal_notes')
      .update({ body: trimmed, updated_at: new Date().toISOString() })
      .eq('id', noteId)
      .select('id, player_id, body, created_at, updated_at')
      .single();
    if (error) throw error;
    return this.mapPersonalNote(
      data as {
        id: string;
        player_id: string;
        body: string | null;
        created_at: string;
        updated_at: string;
      }
    );
  }

  async deletePersonalNote(noteId: string): Promise<void> {
    const { error } = await this.supabase
      .from('player_personal_notes')
      .delete()
      .eq('id', noteId);
    if (error) throw error;
  }

  private mapPersonalNote(row: {
    id: string;
    player_id: string;
    body: string | null;
    created_at: string;
    updated_at: string;
  }): PlayerPersonalNote {
    return {
      id: row.id,
      playerId: row.player_id,
      body: (row.body ?? '').toString(),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private async listNotesForCoach(coachId: string): Promise<CoachNoteRow[]> {
    const { data, error } = await this.supabase
      .from('coach_student_notes')
      .select('coach_id, player_id, notes, updated_at')
      .eq('coach_id', coachId);
    if (error) {
      console.warn('[workspace] failed to load coach notes', error);
      return [];
    }
    return (data ?? []) as CoachNoteRow[];
  }

  /**
   * Sessions completed/reviewing per local calendar day (YYYY-MM-DD).
   * Powers the coach workspace calendar badges.
   */
  async countSessionsByDate(coachId: string): Promise<Record<string, number>> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('created_at')
      .eq('coach_id', coachId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false);

    if (error) throw error;

    const counts: Record<string, number> = {};
    for (const row of data ?? []) {
      const iso = (row as { created_at?: string }).created_at;
      if (!iso) continue;
      const key = this.toLocalDateKey(new Date(iso));
      if (!key) continue;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  }

  async listReminders(coachId: string): Promise<CoachReminder[]> {
    const { data, error } = await this.supabase
      .from('coach_reminders')
      .select('id, coach_id, reminder_date, reminder_time, note, created_at, updated_at')
      .eq('coach_id', coachId)
      .order('reminder_date', { ascending: true });

    if (error) {
      if (this.isMissingTableError(error)) {
        return this.listRemindersLocal(coachId);
      }
      throw error;
    }

    return ((data ?? []) as CoachReminderRow[]).map((row) => this.mapReminder(row));
  }

  async createReminder(args: {
    coachId: string;
    reminderDate: string;
    reminderTime: string | null;
    note: string;
  }): Promise<CoachReminder> {
    const payload = {
      coach_id: args.coachId,
      reminder_date: args.reminderDate,
      reminder_time: args.reminderTime?.trim() || null,
      note: args.note.trim(),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await this.supabase
      .from('coach_reminders')
      .insert(payload)
      .select('id, coach_id, reminder_date, reminder_time, note, created_at, updated_at')
      .single();

    if (error) {
      if (this.isMissingTableError(error)) {
        return this.createReminderLocal(args);
      }
      throw error;
    }
    return this.mapReminder(data as CoachReminderRow);
  }

  async deleteReminder(coachId: string, reminderId: string): Promise<void> {
    const { error } = await this.supabase
      .from('coach_reminders')
      .delete()
      .eq('id', reminderId)
      .eq('coach_id', coachId);

    if (error) {
      if (this.isMissingTableError(error)) {
        this.deleteReminderLocal(coachId, reminderId);
        return;
      }
      throw error;
    }
  }

  /** True when coach_reminders migration has not been applied yet. */
  async remindersUseLocalFallback(): Promise<boolean> {
    const { error } = await this.supabase
      .from('coach_reminders')
      .select('id')
      .limit(1);
    return !!error && this.isMissingTableError(error);
  }

  toLocalDateKey(date: Date): string | null {
    if (!Number.isFinite(date.getTime())) return null;
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private mapReminder(row: CoachReminderRow): CoachReminder {
    const time = row.reminder_time ? String(row.reminder_time).slice(0, 5) : null;
    return {
      id: row.id,
      coachId: row.coach_id,
      reminderDate: String(row.reminder_date).slice(0, 10),
      reminderTime: time,
      note: (row.note ?? '').toString(),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private isMissingTableError(error: unknown): boolean {
    const e = error as { code?: string; message?: string };
    return (
      e?.code === 'PGRST205' ||
      !!e?.message?.includes("Could not find the table") ||
      !!e?.message?.includes('schema cache')
    );
  }

  private localRemindersKey(coachId: string): string {
    return `${REMINDERS_LOCAL_PREFIX}${coachId}`;
  }

  private listRemindersLocal(coachId: string): CoachReminder[] {
    try {
      const raw = localStorage.getItem(this.localRemindersKey(coachId));
      if (!raw) return [];
      const parsed = JSON.parse(raw) as CoachReminder[];
      return Array.isArray(parsed)
        ? parsed.sort((a, b) => a.reminderDate.localeCompare(b.reminderDate))
        : [];
    } catch {
      return [];
    }
  }

  private saveRemindersLocal(coachId: string, list: CoachReminder[]): void {
    localStorage.setItem(this.localRemindersKey(coachId), JSON.stringify(list));
  }

  private createReminderLocal(args: {
    coachId: string;
    reminderDate: string;
    reminderTime: string | null;
    note: string;
  }): CoachReminder {
    const now = new Date().toISOString();
    const row: CoachReminder = {
      id:
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `local-${Date.now()}`,
      coachId: args.coachId,
      reminderDate: args.reminderDate,
      reminderTime: args.reminderTime?.trim() || null,
      note: args.note.trim(),
      createdAt: now,
      updatedAt: now,
    };
    const list = this.listRemindersLocal(args.coachId);
    list.push(row);
    this.saveRemindersLocal(args.coachId, list);
    return row;
  }

  private deleteReminderLocal(coachId: string, reminderId: string): void {
    const next = this.listRemindersLocal(coachId).filter((r) => r.id !== reminderId);
    this.saveRemindersLocal(coachId, next);
  }

  private sessionClientLabel(
    row: SessionListRow & {
      team?: { team_name: string | null } | { team_name: string | null }[] | null;
    },
    sessionType: SessionType
  ): string {
    const playerName = this.pickDisplayName(row.player);
    if (playerName) return playerName;
    const team = Array.isArray(row.team) ? row.team[0] : row.team;
    const teamName = team?.team_name?.trim();
    if (teamName) return teamName;
    if (sessionType === 'team_review' || sessionType === 'live_watch') return 'Team session';
    return 'Unassigned';
  }

  private async attachNoteAndFlagCounts(sessions: CoachWorkspaceSession[]): Promise<void> {
    if (sessions.length === 0) return;
    const counts = new Map(sessions.map((s) => [s.sessionId, { notes: 0, flags: 0 }]));
    const ids = sessions.map((s) => s.sessionId);
    const chunkSize = 100;
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const { data, error } = await this.supabase
        .from('session_notes')
        .select('session_id, text')
        .in('session_id', chunk);
      if (error) {
        throw error;
      }
      for (const row of (data ?? []) as Array<{ session_id: string; text: string | null }>) {
        const bucket = counts.get(row.session_id);
        if (!bucket) continue;
        if ((row.text ?? '').trim()) bucket.notes += 1;
        else bucket.flags += 1;
      }
    }
    for (const session of sessions) {
      const bucket = counts.get(session.sessionId);
      session.noteCount = bucket?.notes ?? 0;
      session.flagCount = bucket?.flags ?? 0;
    }
  }

  private pickDisplayName(
    profile:
      | SessionListRow['player']
      | SessionListRow['coach']
      | null
      | undefined
  ): string | null {
    if (!profile) return null;
    const row = Array.isArray(profile) ? profile[0] : profile;
    return row?.display_name?.trim() || null;
  }

  private mergeSessionRows(rows: SessionListRow[]): SessionListRow[] {
    const byId = new Map<string, SessionListRow>();
    for (const row of rows) {
      if (!row?.id || byId.has(row.id)) continue;
      byId.set(row.id, row);
    }
    return [...byId.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  private async lookupDisplayName(userId: string): Promise<string | null> {
    const { data, error } = await this.supabase
      .from('profiles')
      .select('display_name')
      .eq('id', userId)
      .maybeSingle();
    if (error) {
      console.warn('[workspace] profile lookup failed', error);
      return null;
    }
    return ((data as { display_name?: string | null } | null)?.display_name ?? '').trim() || null;
  }

  private async listTeamSessionsForPair(
    coachId: string,
    playerId: string,
    viewer: 'coach' | 'player'
  ): Promise<SessionListRow[]> {
    const hiddenCol = viewer === 'coach' ? 'hidden_from_coach' : 'hidden_from_player';
    const { data, error } = await this.supabase
      .from('session_participants')
      .select(
        'session_id, session:sessions!session_id(id, created_at, duration_seconds, status, session_type, coach_id, player_id, hidden_from_coach, hidden_from_player, coach:profiles!coach_id(display_name), player:profiles!player_id(display_name))'
      )
      .eq('player_id', playerId);
    if (error) {
      console.warn('[workspace] team session list failed', error);
      return [];
    }
    const rows: SessionListRow[] = [];
    for (const raw of data ?? []) {
      const session = this.unwrapEmbed(
        (raw as { session?: SessionListRow | SessionListRow[] | null }).session
      );
      if (!session?.id) continue;
      if (session.coach_id !== coachId) continue;
      if (!WORKSPACE_STATUSES.includes(session.status)) continue;
      if ((session as SessionListRow & { hidden_from_coach?: boolean; hidden_from_player?: boolean })[hiddenCol]) {
        continue;
      }
      rows.push({
        ...session,
        player_id: session.player_id ?? null,
      });
    }
    return rows;
  }

  private async listTeamSessionsForPlayer(playerId: string): Promise<SessionListRow[]> {
    const { data, error } = await this.supabase
      .from('session_participants')
      .select(
        'session_id, session:sessions!session_id(id, created_at, duration_seconds, status, session_type, coach_id, player_id, hidden_from_player, coach:profiles!coach_id(display_name))'
      )
      .eq('player_id', playerId);
    if (error) {
      console.warn('[workspace] player team session list failed', error);
      return [];
    }
    const rows: SessionListRow[] = [];
    for (const raw of data ?? []) {
      const session = this.unwrapEmbed(
        (raw as { session?: SessionListRow | SessionListRow[] | null }).session
      );
      if (!session?.id) continue;
      if (!WORKSPACE_STATUSES.includes(session.status)) continue;
      if ((session as SessionListRow & { hidden_from_player?: boolean }).hidden_from_player) {
        continue;
      }
      rows.push(session);
    }
    return rows;
  }

  private async mergeTeamReviewStudents(
    coachId: string,
    byPlayer: Map<string, { displayName: string; sessionCount: number; lastSessionAt: string }>
  ): Promise<void> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select(
        'id, created_at, status, hidden_from_coach, session_type, participants:session_participants(player_id, player:profiles!player_id(display_name))'
      )
      .eq('coach_id', coachId)
      .eq('session_type', 'team_review')
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_coach', false);
    if (error) {
      console.warn('[workspace] team student list failed', error);
      return;
    }
    for (const session of data ?? []) {
      const createdAt = String((session as { created_at?: string }).created_at ?? '');
      const participants = ((session as { participants?: unknown }).participants ?? []) as Array<{
        player_id?: string;
        player?: SessionListRow['player'];
      }>;
      const list = Array.isArray(participants) ? participants : [participants];
      for (const p of list) {
        const playerId = p?.player_id;
        if (!playerId) continue;
        const displayName = this.pickDisplayName(p.player) || 'Student';
        const existing = byPlayer.get(playerId);
        if (!existing) {
          byPlayer.set(playerId, {
            displayName,
            sessionCount: 1,
            lastSessionAt: createdAt,
          });
        } else {
          existing.sessionCount += 1;
          if (createdAt && createdAt > existing.lastSessionAt) {
            existing.lastSessionAt = createdAt;
          }
        }
      }
    }
  }

  private async mergeTeamReviewCoaches(
    playerId: string,
    byCoach: Map<string, { displayName: string; sessionCount: number; lastSessionAt: string }>
  ): Promise<void> {
    const teamRows = await this.listTeamSessionsForPlayer(playerId);
    for (const row of teamRows) {
      const coachId = row.coach_id;
      if (!coachId) continue;
      const displayName = this.pickDisplayName(row.coach) || 'Coach';
      const existing = byCoach.get(coachId);
      if (!existing) {
        byCoach.set(coachId, {
          displayName,
          sessionCount: 1,
          lastSessionAt: row.created_at,
        });
      } else {
        existing.sessionCount += 1;
        if (row.created_at > existing.lastSessionAt) {
          existing.lastSessionAt = row.created_at;
        }
      }
    }
  }

  private unwrapEmbed<T>(value: T | T[] | null | undefined): T | null {
    if (!value) return null;
    return Array.isArray(value) ? value[0] ?? null : value;
  }
}
