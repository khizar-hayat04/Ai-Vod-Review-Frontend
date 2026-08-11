import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { SupabaseService } from '../supabase/supabase.service';
import { API_BASE_URL } from '../api.config';
import {
  CoachNoteRow,
  CoachReminder,
  MistakeClusterGroup,
  MistakeClusterInput,
  PlayerEndorsement,
  PlayerTestimonial,
  WorkspaceCoach,
  WorkspaceCoachDetail,
  WorkspaceMistakeNote,
  WorkspaceExplanationNote,
  WorkspaceResumeSession,
  WorkspaceStudent,
  WorkspaceStudentDetail,
  WorkspaceStudentSession,
} from './workspace.model';
import { SessionStatus } from '../sessions/session.model';
import { SessionNoteCategory } from '../sessions/session-notes.service';
import { explanationDisplayTitle } from '../sessions/explanations.service';
import { SessionProgressService } from '../sessions/session-progress.service';

interface CoachReminderRow {
  id: string;
  coach_id: string;
  reminder_date: string;
  reminder_time: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

const REMINDERS_LOCAL_PREFIX = 'vod-coach-reminders:';

interface SessionListRow {
  id: string;
  player_id: string | null;
  coach_id?: string | null;
  created_at: string;
  status: SessionStatus;
  duration_seconds?: number | string | null;
  player?: { display_name: string | null } | { display_name: string | null }[] | null;
  coach?: { display_name: string | null } | { display_name: string | null }[] | null;
}

interface MistakeNoteQueryRow {
  id: string;
  text: string | null;
  video_timestamp: number | string;
  session_id: string;
  category: SessionNoteCategory;
}

interface ExplanationQueryRow {
  id: string;
  title: string | null;
  video_timestamp: number | string;
  session_id: string;
}

/** Categories surfaced as their own workspace panel. */
type PanelNoteCategory = Extract<SessionNoteCategory, 'mistake' | 'good_play'>;

const PANEL_NOTE_CATEGORIES: PanelNoteCategory[] = ['mistake', 'good_play'];

const WORKSPACE_STATUSES: SessionStatus[] = ['reviewing', 'completed'];

@Injectable({ providedIn: 'root' })
export class WorkspaceService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly http = inject(HttpClient);
  private readonly progress = inject(SessionProgressService);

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

    const notes = await this.listNotesForCoach(coachId);
    const noteByPlayer = new Map(
      notes.map((n) => [n.player_id, (n.notes ?? '').toString()])
    );

    return [...byPlayer.entries()]
      .map(([playerId, info]) => ({
        playerId,
        displayName: info.displayName,
        sessionCount: info.sessionCount,
        lastSessionAt: info.lastSessionAt,
        noteBody: noteByPlayer.get(playerId) ?? '',
      }))
      .sort((a, b) => b.lastSessionAt.localeCompare(a.lastSessionAt));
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
    const rows = (sessionRows ?? []) as SessionListRow[];
    if (rows.length === 0) return null;

    const sessions = await this.buildSessionsWithMistakes(rows);
    const mistakeCount = sessions.reduce((sum, s) => sum + s.mistakes.length, 0);

    return {
      playerId,
      displayName: this.pickDisplayName(rows[0].player) || 'Student',
      sessionCount: rows.length,
      mistakeCount,
      lastSessionAt: rows[0]?.created_at ?? null,
      sessions,
    };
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

    return [...byCoach.entries()]
      .map(([coachId, info]) => ({
        coachId,
        displayName: info.displayName,
        sessionCount: info.sessionCount,
        lastSessionAt: info.lastSessionAt,
      }))
      .sort((a, b) => b.lastSessionAt.localeCompare(a.lastSessionAt));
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
    const row = data as SessionListRow | null;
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
    const rows = (sessionRows ?? []) as SessionListRow[];
    if (rows.length === 0) return null;

    const sessions = await this.buildSessionsWithMistakes(rows, playerId);
    const mistakeCount = sessions.reduce((sum, s) => sum + s.mistakes.length, 0);
    const goodPlayCount = sessions.reduce((sum, s) => sum + s.goodPlays.length, 0);
    const trainingSeconds = sessions.reduce((sum, s) => sum + (s.durationSeconds ?? 0), 0);

    return {
      coachId,
      displayName: this.pickDisplayName(rows[0].coach) || 'Coach',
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
   */
  private async buildSessionsWithMistakes(
    rows: SessionListRow[],
    progressPlayerId?: string
  ): Promise<WorkspaceStudentSession[]> {
    const sessionIds = rows.map((r) => r.id);
    const [notesBySession, explanationsBySession, watchedIds] = await Promise.all([
      this.listNotesGroupedBySession(sessionIds),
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
    sessionIds: string[]
  ): Promise<Map<string, Record<PanelNoteCategory, WorkspaceMistakeNote[]>>> {
    const bySession = new Map<string, Record<PanelNoteCategory, WorkspaceMistakeNote[]>>();
    for (const id of sessionIds) bySession.set(id, { mistake: [], good_play: [] });
    if (sessionIds.length === 0) return bySession;

    const { data, error } = await this.supabase
      .from('session_notes')
      .select('id, text, video_timestamp, session_id, category')
      .in('category', PANEL_NOTE_CATEGORIES)
      .in('session_id', sessionIds);

    if (error) {
      console.error('[workspace] session note list failed', error);
      throw error;
    }

    for (const row of (data ?? []) as MistakeNoteQueryRow[]) {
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
   * Player's private reflections about one coach. RLS restricts every row to
   * player_id = auth.uid(), so this must never be called from a coach view.
   */
  async getPlayerNote(playerId: string, coachId: string): Promise<string> {
    const { data, error } = await this.supabase
      .from('player_coach_notes')
      .select('notes')
      .eq('player_id', playerId)
      .eq('coach_id', coachId)
      .maybeSingle();

    if (error) throw error;
    return ((data as { notes?: string | null } | null)?.notes ?? '').toString();
  }

  async savePlayerNote(playerId: string, coachId: string, notes: string): Promise<void> {
    const { error } = await this.supabase.from('player_coach_notes').upsert(
      {
        player_id: playerId,
        coach_id: coachId,
        notes: notes.trim(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'player_id,coach_id' }
    );
    if (error) throw error;
  }

  /**
   * All of a player's private reflection notes across coaches (non-empty only).
   */
  async listAllPlayerNotes(playerId: string): Promise<
    Array<{ coachId: string; coachName: string; notes: string; updatedAt: string | null }>
  > {
    const { data, error } = await this.supabase
      .from('player_coach_notes')
      .select('coach_id, notes, updated_at, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .order('updated_at', { ascending: false });
    if (error) throw error;

    return ((data ?? []) as Array<{
      coach_id: string;
      notes: string | null;
      updated_at: string | null;
      coach?: { display_name: string | null } | { display_name: string | null }[] | null;
    }>)
      .map((row) => {
        const coach = Array.isArray(row.coach) ? row.coach[0] : row.coach;
        const notes = (row.notes ?? '').toString().trim();
        return {
          coachId: row.coach_id,
          coachName: coach?.display_name?.trim() || 'Coach',
          notes,
          updatedAt: row.updated_at,
        };
      })
      .filter((row) => row.notes.length > 0);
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
}
