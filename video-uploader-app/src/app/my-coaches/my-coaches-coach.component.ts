import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { SessionsService } from '../sessions/sessions.service';
import { errorMessage } from '../supabase/supabase-error';
import { WatchLaterService } from '../watch-later/watch-later.service';
import { WorkspaceService } from '../workspace/workspace.service';
import {
  MistakeClusterGroup,
  MistakeClusterInput,
  MistakeClusterOccurrence,
  WorkspaceCoachDetail,
  WorkspaceMistakeNote,
  WorkspaceExplanationNote,
  WorkspaceStudentSession,
} from '../workspace/workspace.model';

type SessionSortKey = 'date' | 'length' | 'mistakes';

interface TrendPoint {
  x: number;
  y: number;
  count: number;
  axisLabel: string;
  showAxisLabel: boolean;
  tooltip: string;
}

interface TrendGridLine {
  y: number;
  label: string;
}

/** Geometry for the hand-rolled SVG trend chart (no charting dependency). */
interface MistakeTrend {
  width: number;
  height: number;
  baseY: number;
  labelY: number;
  axisX: number;
  points: TrendPoint[];
  linePath: string;
  areaPath: string;
  gridLines: TrendGridLine[];
}

const CHART = {
  width: 640,
  height: 220,
  padLeft: 38,
  padRight: 16,
  padTop: 16,
  padBottom: 34,
} as const;

@Component({
  selector: 'app-my-coaches-coach',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './my-coaches-coach.component.html',
  styleUrl: './my-coaches-coach.component.css',
})
export class MyCoachesCoachComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private readonly sessions = inject(SessionsService);
  private readonly watchLater = inject(WatchLaterService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly detail = signal<WorkspaceCoachDetail | null>(null);
  readonly expandedSessionId = signal<string | null>(null);
  readonly deletingSessionId = signal<string | null>(null);
  readonly watchLaterBusyId = signal<string | null>(null);
  readonly watchLaterSavedIds = signal<ReadonlySet<string>>(new Set());
  /** Sessions list sort — date newest-first by default. */
  readonly sessionSort = signal<SessionSortKey>('date');

  readonly sortedSessions = computed(() => {
    const sessions = this.detail()?.sessions ?? [];
    const key = this.sessionSort();
    const list = [...sessions];
    list.sort((a, b) => {
      if (key === 'length') {
        return (b.durationSeconds ?? 0) - (a.durationSeconds ?? 0);
      }
      if (key === 'mistakes') {
        return b.mistakes.length - a.mistakes.length;
      }
      // date — newest first
      return b.createdAt.localeCompare(a.createdAt);
    });
    return list;
  });

  readonly topMistakes = signal<MistakeClusterGroup[]>([]);
  readonly topMistakesLoading = signal(false);
  readonly topMistakesError = signal<string | null>(null);
  readonly expandedGroupIndex = signal<number | null>(null);

  readonly goodPlays = signal<MistakeClusterGroup[]>([]);
  readonly goodPlaysLoading = signal(false);
  readonly goodPlaysError = signal<string | null>(null);
  readonly expandedGoodPlayIndex = signal<number | null>(null);

  /** Mistakes per session, oldest → newest. Null with fewer than 2 sessions. */
  readonly trend = computed<MistakeTrend | null>(() => {
    const detail = this.detail();
    if (!detail || detail.sessions.length < 2) return null;

    const ordered = [...detail.sessions].sort((a, b) => a.sessionNumber - b.sessionNumber);
    const counts = ordered.map((s) => s.mistakes.length);
    const max = Math.max(1, ...counts);

    const plotWidth = CHART.width - CHART.padLeft - CHART.padRight;
    const plotHeight = CHART.height - CHART.padTop - CHART.padBottom;
    const baseY = CHART.padTop + plotHeight;
    const step = plotWidth / (ordered.length - 1);
    // Thin out x labels so they never collide on long histories.
    const labelEvery = Math.ceil(ordered.length / 8);

    const points: TrendPoint[] = ordered.map((session, index) => {
      const count = session.mistakes.length;
      return {
        x: CHART.padLeft + index * step,
        y: CHART.padTop + plotHeight * (1 - count / max),
        count,
        axisLabel: `S${session.sessionNumber}`,
        showAxisLabel: index % labelEvery === 0 || index === ordered.length - 1,
        tooltip: `Session ${session.sessionNumber} · ${this.formatSessionDate(
          session.createdAt
        )} — ${this.mistakeCountLabel(count)}`,
      };
    });

    const linePath = points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');
    const first = points[0];
    const last = points[points.length - 1];
    const areaPath = `${linePath} L ${last.x.toFixed(1)} ${baseY} L ${first.x.toFixed(
      1
    )} ${baseY} Z`;

    const tickValues = [...new Set([0, Math.round(max / 2), max])].sort((a, b) => a - b);
    const gridLines: TrendGridLine[] = tickValues.map((value) => ({
      y: CHART.padTop + plotHeight * (1 - value / max),
      label: String(value),
    }));

    return {
      width: CHART.width,
      height: CHART.height,
      baseY,
      labelY: baseY + 20,
      axisX: CHART.padLeft,
      points,
      linePath,
      areaPath,
      gridLines,
    };
  });

  /** Player-only reflections about this coach — never shown in coach views. */
  readonly notesOpen = signal(false);
  readonly noteDraft = signal('');
  readonly noteSaving = signal(false);
  readonly noteSaved = signal(false);
  readonly noteError = signal<string | null>(null);
  private savedNote = '';

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.expandedSessionId.set(null);
    this.expandedGroupIndex.set(null);
    this.expandedGoodPlayIndex.set(null);
    this.topMistakes.set([]);
    this.topMistakesError.set(null);
    this.goodPlays.set([]);
    this.goodPlaysError.set(null);
    this.noteError.set(null);
    this.noteSaved.set(false);
    const playerId = this.auth.user()?.id;
    const coachId = this.route.snapshot.paramMap.get('coachId');
    if (!playerId || !coachId) {
      this.error.set('Missing player or coach id.');
      this.loading.set(false);
      return;
    }
    try {
      const detail = await this.workspace.getCoachDetail(playerId, coachId);
      if (!detail) {
        this.error.set('No completed or reviewing sessions found with this coach.');
        this.detail.set(null);
      } else {
        this.detail.set(detail);
        void this.loadTopMistakes(detail);
        void this.loadGoodPlays(detail);
        void this.loadPlayerNote(playerId, coachId);
        void this.loadWatchLaterIds(playerId);
      }
    } catch (err) {
      console.error('[my-coaches] coach detail failed', err);
      this.error.set(err instanceof Error ? err.message : 'Failed to load coach.');
    } finally {
      this.loading.set(false);
    }
  }

  async removeSession(session: WorkspaceStudentSession, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (this.deletingSessionId()) return;

    this.deletingSessionId.set(session.sessionId);
    try {
      await this.sessions.hideSessionForPlayer(session.sessionId);
      if (this.expandedSessionId() === session.sessionId) {
        this.expandedSessionId.set(null);
      }
      await this.load();
    } catch (err) {
      console.error('[my-coaches] hide session failed', err);
      window.alert(err instanceof Error ? err.message : 'Could not remove session.');
    } finally {
      this.deletingSessionId.set(null);
    }
  }

  isWatchLaterSaved(sessionId: string): boolean {
    return this.watchLaterSavedIds().has(sessionId);
  }

  async toggleWatchLater(session: WorkspaceStudentSession, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    const playerId = this.auth.user()?.id;
    if (!playerId || this.watchLaterBusyId()) return;

    const sessionId = session.sessionId;
    const currentlySaved = this.isWatchLaterSaved(sessionId);
    this.watchLaterBusyId.set(sessionId);
    this.watchLaterSavedIds.update((prev) => {
      const next = new Set(prev);
      if (currentlySaved) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
    try {
      if (currentlySaved) {
        await this.watchLater.remove(playerId, sessionId);
      } else {
        await this.watchLater.add(playerId, sessionId);
      }
    } catch (err) {
      console.error('[my-coaches] watch later toggle failed', err);
      this.watchLaterSavedIds.update((prev) => {
        const next = new Set(prev);
        if (currentlySaved) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
    } finally {
      this.watchLaterBusyId.set(null);
    }
  }

  private async loadWatchLaterIds(playerId: string): Promise<void> {
    try {
      this.watchLaterSavedIds.set(await this.watchLater.listSavedSessionIds(playerId));
    } catch (err) {
      console.warn('[my-coaches] load watch later failed', err);
    }
  }

  private async loadTopMistakes(detail: WorkspaceCoachDetail): Promise<void> {
    const payload = this.buildClusterPayload(detail, (s) => s.mistakes);

    // A single mistake is not yet a pattern worth surfacing.
    if (payload.length < 2) {
      this.topMistakes.set([]);
      return;
    }

    this.topMistakesLoading.set(true);
    this.topMistakesError.set(null);
    try {
      const groups = await this.workspace.clusterMistakes(payload);
      this.topMistakes.set(groups);
    } catch (err) {
      console.error('[my-coaches] top mistakes cluster failed', err);
      this.topMistakesError.set(
        err instanceof Error ? err.message : 'Could not cluster mistakes.'
      );
      this.topMistakes.set([]);
    } finally {
      this.topMistakesLoading.set(false);
    }
  }

  private async loadGoodPlays(detail: WorkspaceCoachDetail): Promise<void> {
    const payload = this.buildClusterPayload(detail, (s) => s.goodPlays);

    if (payload.length === 0) {
      this.goodPlays.set([]);
      return;
    }

    this.goodPlaysLoading.set(true);
    this.goodPlaysError.set(null);
    try {
      // minCount 1: a single good play is still worth celebrating.
      const groups = await this.workspace.clusterMistakes(payload, 1);
      this.goodPlays.set(groups);
    } catch (err) {
      console.error('[my-coaches] good plays cluster failed', err);
      this.goodPlaysError.set(
        err instanceof Error ? err.message : 'Could not cluster good plays.'
      );
      this.goodPlays.set([]);
    } finally {
      this.goodPlaysLoading.set(false);
    }
  }

  private async loadPlayerNote(playerId: string, coachId: string): Promise<void> {
    try {
      const notes = await this.workspace.getPlayerNote(playerId, coachId);
      this.savedNote = notes;
      this.noteDraft.set(notes);
    } catch (err) {
      console.error('[my-coaches] load personal notes failed', err);
      this.noteError.set(errorMessage(err, 'Could not load your notes.'));
    }
  }

  toggleNotes(): void {
    this.notesOpen.update((open) => !open);
  }

  onNoteDraft(value: string): void {
    this.noteDraft.set(value);
    this.noteSaved.set(false);
  }

  async savePlayerNote(event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    if (this.noteSaving()) return;

    const playerId = this.auth.user()?.id;
    const coachId = this.route.snapshot.paramMap.get('coachId');
    if (!playerId || !coachId) return;

    const body = this.noteDraft();
    // Blur fires on every focus change; skip the write when nothing changed.
    if (body.trim() === this.savedNote.trim()) return;

    this.noteSaving.set(true);
    this.noteError.set(null);
    try {
      await this.workspace.savePlayerNote(playerId, coachId, body);
      this.savedNote = body.trim();
      this.noteSaved.set(true);
    } catch (err) {
      console.error('[my-coaches] save personal notes failed', err);
      this.noteError.set(errorMessage(err, 'Save failed'));
    } finally {
      this.noteSaving.set(false);
    }
  }

  private buildClusterPayload(
    detail: WorkspaceCoachDetail,
    pick: (session: WorkspaceStudentSession) => WorkspaceMistakeNote[]
  ): MistakeClusterInput[] {
    return detail.sessions.flatMap((session) =>
      pick(session)
        .map((note) => ({
          text: (note.text ?? '').trim(),
          session_date: session.createdAt,
          session_number: session.sessionNumber,
          timestamp: note.videoTimestamp,
        }))
        .filter((note) => note.text.length > 0)
    );
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  toggleSession(session: WorkspaceStudentSession): void {
    this.expandedSessionId.update((current) =>
      current === session.sessionId ? null : session.sessionId
    );
  }

  isExpanded(sessionId: string): boolean {
    return this.expandedSessionId() === sessionId;
  }

  toggleGroup(index: number): void {
    this.expandedGroupIndex.update((current) => (current === index ? null : index));
  }

  isGroupExpanded(index: number): boolean {
    return this.expandedGroupIndex() === index;
  }

  toggleGoodPlayGroup(index: number): void {
    this.expandedGoodPlayIndex.update((current) => (current === index ? null : index));
  }

  isGoodPlayGroupExpanded(index: number): boolean {
    return this.expandedGoodPlayIndex() === index;
  }

  setSessionSort(key: SessionSortKey): void {
    this.sessionSort.set(key);
  }

  sessionTitle(session: WorkspaceStudentSession): string {
    return `Session ${session.sessionNumber} · ${this.formatSessionDateShort(session.createdAt)}`;
  }

  formatSessionLength(seconds: number | null | undefined): string {
    return this.formatTrainingTime(seconds);
  }

  mistakeCountLabel(count: number): string {
    return count === 1 ? '1 mistake' : `${count} mistakes`;
  }

  mistakeLabel(note: WorkspaceMistakeNote): string {
    const text = note.text?.trim();
    return text || 'Flagged mistake (no note added)';
  }

  explanationLabel(note: WorkspaceExplanationNote): string {
    const title = note.title?.trim();
    return title || 'Explanation';
  }

  /** One clustered occurrence: "Session 3 · 12 Jul 2026 — text 1:23". */
  occurrenceLabel(occ: MistakeClusterOccurrence): string {
    const parts: string[] = [];
    if (occ.session_number != null) parts.push(`Session ${occ.session_number}`);
    parts.push(this.formatSessionDate(occ.session_date));
    const text = occ.text?.trim();
    const head = parts.join(' · ');
    return `${head} — ${text || 'No note added'} ${this.formatVideoTime(occ.timestamp)}`;
  }

  formatVideoTime(seconds: number | null | undefined): string {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '0:00';
    const m = Math.floor(value / 60);
    const s = Math.floor(value % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  /** Combined session length as "3h 45m" / "45m" / "2m"; em dash when nothing stored. */
  formatTrainingTime(seconds: number | null | undefined): string {
    const total = Math.floor(Number(seconds));
    if (!Number.isFinite(total) || total <= 0) return '—';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return '<1m';
  }

  formatSessionDate(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return 'unknown date';
    return d.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  /** Compact list label: "3 Aug". */
  formatSessionDateShort(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return 'unknown date';
    return d.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
    });
  }
}
