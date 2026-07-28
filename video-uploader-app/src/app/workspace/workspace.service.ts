import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { SupabaseService } from '../supabase/supabase.service';
import { API_BASE_URL } from '../api.config';
import {
  CoachNoteRow,
  MistakeClusterGroup,
  MistakeClusterInput,
  WorkspaceMistakeNote,
  WorkspaceStudent,
  WorkspaceStudentDetail,
  WorkspaceStudentSession,
} from './workspace.model';
import { SessionStatus } from '../sessions/session.model';

interface SessionListRow {
  id: string;
  player_id: string | null;
  created_at: string;
  status: SessionStatus;
  player: { display_name: string | null } | { display_name: string | null }[] | null;
}

interface MistakeNoteQueryRow {
  id: string;
  text: string | null;
  video_timestamp: number | string;
  session_id: string;
}

const WORKSPACE_STATUSES: SessionStatus[] = ['reviewing', 'completed'];

@Injectable({ providedIn: 'root' })
export class WorkspaceService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly http = inject(HttpClient);

  async clusterMistakes(mistakes: MistakeClusterInput[]): Promise<MistakeClusterGroup[]> {
    const res = await firstValueFrom(
      this.http.post<{ groups: MistakeClusterGroup[] }>(`${API_BASE_URL}/mistakes/cluster`, {
        mistakes,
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
    const noteByPlayer = new Map(notes.map((n) => [n.player_id, n.body]));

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
      .select('id, created_at, player:profiles!player_id(display_name)')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .in('status', WORKSPACE_STATUSES)
      .order('created_at', { ascending: false });

    if (sessionsError) throw sessionsError;
    const rows = (sessionRows ?? []) as SessionListRow[];
    if (rows.length === 0) return null;

    const sessionIds = rows.map((r) => r.id);
    const mistakesBySession = await this.listMistakesGroupedBySession(sessionIds);
    const total = rows.length;
    const sessions: WorkspaceStudentSession[] = rows.map((row, index) => {
      const mistakes = (mistakesBySession.get(row.id) ?? []).sort(
        (a, b) => b.videoTimestamp - a.videoTimestamp
      );
      return {
        sessionId: row.id,
        createdAt: row.created_at,
        sessionNumber: total - index,
        mistakes,
      };
    });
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

  private async listMistakesGroupedBySession(
    sessionIds: string[]
  ): Promise<Map<string, WorkspaceMistakeNote[]>> {
    const bySession = new Map<string, WorkspaceMistakeNote[]>();
    for (const id of sessionIds) bySession.set(id, []);
    if (sessionIds.length === 0) return bySession;

    const { data, error } = await this.supabase
      .from('session_notes')
      .select('id, text, video_timestamp, session_id')
      .eq('category', 'mistake')
      .in('session_id', sessionIds);

    if (error) {
      console.warn('[workspace] mistake list failed', error);
      return bySession;
    }

    for (const row of (data ?? []) as MistakeNoteQueryRow[]) {
      const list = bySession.get(row.session_id) ?? [];
      list.push({
        id: row.id,
        text: row.text,
        videoTimestamp: Number(row.video_timestamp) || 0,
        sessionId: row.session_id,
      });
      bySession.set(row.session_id, list);
    }
    return bySession;
  }

  async getNote(coachId: string, playerId: string): Promise<string> {
    const { data, error } = await this.supabase
      .from('coach_notes')
      .select('body')
      .eq('coach_id', coachId)
      .eq('player_id', playerId)
      .maybeSingle();

    if (error) throw error;
    return ((data as { body?: string } | null)?.body ?? '').toString();
  }

  async saveNote(coachId: string, playerId: string, body: string): Promise<void> {
    const trimmed = body.trim();
    const { error } = await this.supabase.from('coach_notes').upsert(
      {
        coach_id: coachId,
        player_id: playerId,
        body: trimmed,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'coach_id,player_id' }
    );
    if (error) throw error;
  }

  private async listNotesForCoach(coachId: string): Promise<CoachNoteRow[]> {
    const { data, error } = await this.supabase
      .from('coach_notes')
      .select('*')
      .eq('coach_id', coachId);
    if (error) {
      console.warn('[workspace] failed to load coach notes', error);
      return [];
    }
    return (data ?? []) as CoachNoteRow[];
  }

  private pickDisplayName(
    player: SessionListRow['player']
  ): string | null {
    if (!player) return null;
    const row = Array.isArray(player) ? player[0] : player;
    return row?.display_name?.trim() || null;
  }
}
