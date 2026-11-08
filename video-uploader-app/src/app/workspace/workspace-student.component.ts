import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { SessionsService } from '../sessions/sessions.service';
import { errorMessage } from '../supabase/supabase-error';
import { ValorantStatsPanelComponent } from '../valorant/valorant-stats-panel.component';
import { WorkspaceService } from './workspace.service';
import {
  ENDORSEMENT_TAGS,
  MistakeClusterGroup,
  PlayerTestimonial,
  WorkspaceMistakeNote,
  WorkspaceExplanationNote,
  WorkspaceStudentDetail,
  WorkspaceStudentSession,
} from './workspace.model';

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

const TREND_SESSION_LIMIT = 10;

@Component({
  selector: 'app-workspace-student',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterLink,
    ValorantStatsPanelComponent,
  ],
  templateUrl: './workspace-student.component.html',
  styleUrl: './workspace-student.component.css',
})
export class WorkspaceStudentComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private readonly sessions = inject(SessionsService);

  readonly endorsementTags = ENDORSEMENT_TAGS;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly detail = signal<WorkspaceStudentDetail | null>(null);
  readonly playerId = signal<string | null>(null);
  /** Only one session expanded at a time; null = all collapsed. */
  readonly expandedSessionId = signal<string | null>(null);
  readonly deletingSessionId = signal<string | null>(null);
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
      return b.createdAt.localeCompare(a.createdAt);
    });
    return list;
  });

  readonly topMistakes = signal<MistakeClusterGroup[]>([]);
  readonly topMistakesLoading = signal(false);
  readonly topMistakesError = signal<string | null>(null);
  readonly expandedGroupIndex = signal<number | null>(null);

  /** Mistakes per session, oldest → newest. Latest 10 sessions only. */
  readonly trend = computed<MistakeTrend | null>(() => {
    const detail = this.detail();
    if (!detail || detail.sessions.length < 2) return null;

    const ordered = [...detail.sessions]
      .sort((a, b) => a.sessionNumber - b.sessionNumber)
      .slice(-TREND_SESSION_LIMIT);
    if (ordered.length < 2) return null;

    const counts = ordered.map((s) => s.mistakes.length);
    const max = Math.max(1, ...counts);

    const plotWidth = CHART.width - CHART.padLeft - CHART.padRight;
    const plotHeight = CHART.height - CHART.padTop - CHART.padBottom;
    const baseY = CHART.padTop + plotHeight;
    const step = plotWidth / (ordered.length - 1);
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

  /** Tags this coach has already given this student. */
  readonly givenEndorsements = signal<Set<string>>(new Set());
  readonly endorsingTag = signal<string | null>(null);
  readonly endorsementError = signal<string | null>(null);

  readonly testimonials = signal<PlayerTestimonial[]>([]);
  readonly testimonialDraft = signal('');
  readonly testimonialSaving = signal(false);
  readonly testimonialError = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.expandedSessionId.set(null);
    this.expandedGroupIndex.set(null);
    this.topMistakes.set([]);
    this.topMistakesError.set(null);
    this.givenEndorsements.set(new Set());
    this.endorsementError.set(null);
    this.testimonials.set([]);
    this.testimonialError.set(null);
    const coachId = this.auth.user()?.id;
    const playerId = this.route.snapshot.paramMap.get('playerId');
    this.playerId.set(playerId);
    if (!coachId || !playerId) {
      this.error.set('Missing coach or student id.');
      this.loading.set(false);
      return;
    }
    try {
      const detail = await this.workspace.getStudentDetail(coachId, playerId);
      if (!detail) {
        this.error.set('No completed or reviewing sessions found for this student.');
        this.detail.set(null);
      } else {
        this.detail.set(detail);
        void this.loadTopMistakes(detail);
        void this.loadEndorsementsAndTestimonials(coachId, playerId);
      }
    } catch (err) {
      console.error('[workspace] student detail failed', err);
      this.error.set(errorMessage(err, 'Failed to load student.'));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadEndorsementsAndTestimonials(
    coachId: string,
    playerId: string
  ): Promise<void> {
    try {
      const [endorsements, testimonials] = await Promise.all([
        this.workspace.listCoachEndorsements(coachId, playerId),
        this.workspace.listCoachTestimonials(coachId, playerId),
      ]);
      this.givenEndorsements.set(new Set(endorsements.map((e) => e.tag)));
      this.testimonials.set(testimonials);
    } catch (err) {
      console.warn('[workspace] endorsements/testimonials load failed', err);
      this.endorsementError.set(errorMessage(err, 'Could not load endorsements.'));
    }
  }

  isEndorsed(tag: string): boolean {
    return this.givenEndorsements().has(tag);
  }

  async giveEndorsement(tag: string): Promise<void> {
    if (this.isEndorsed(tag) || this.endorsingTag()) return;
    const coachId = this.auth.user()?.id;
    const playerId = this.playerId();
    if (!coachId || !playerId) return;

    this.endorsingTag.set(tag);
    this.endorsementError.set(null);
    try {
      await this.workspace.addEndorsement(coachId, playerId, tag);
      this.givenEndorsements.update((set) => new Set([...set, tag]));
    } catch (err) {
      // Unique violation = already given; treat as success for reload safety.
      const code = (err as { code?: string })?.code;
      if (code === '23505') {
        this.givenEndorsements.update((set) => new Set([...set, tag]));
      } else {
        console.error('[workspace] endorsement failed', err);
        this.endorsementError.set(errorMessage(err, 'Could not save endorsement.'));
      }
    } finally {
      this.endorsingTag.set(null);
    }
  }

  onTestimonialDraft(value: string): void {
    this.testimonialDraft.set(value);
  }

  async submitTestimonial(): Promise<void> {
    if (this.testimonialSaving()) return;
    const coachId = this.auth.user()?.id;
    const playerId = this.playerId();
    const text = this.testimonialDraft().trim();
    if (!coachId || !playerId) return;
    if (!text) {
      this.testimonialError.set('Write a short testimonial first.');
      return;
    }

    this.testimonialSaving.set(true);
    this.testimonialError.set(null);
    try {
      const row = await this.workspace.addTestimonial(coachId, playerId, text);
      this.testimonials.update((list) => [row, ...list]);
      this.testimonialDraft.set('');
    } catch (err) {
      console.error('[workspace] testimonial failed', err);
      this.testimonialError.set(errorMessage(err, 'Could not save testimonial.'));
    } finally {
      this.testimonialSaving.set(false);
    }
  }

  async removeSession(session: WorkspaceStudentSession, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (this.deletingSessionId()) return;

    const ok = window.confirm(
      `Remove ${this.sessionTitle(session)} from your workspace?\n\nThe player can still keep this session on their side.`
    );
    if (!ok) return;

    this.deletingSessionId.set(session.sessionId);
    try {
      await this.sessions.hideSessionForCoach(session.sessionId);
      if (this.expandedSessionId() === session.sessionId) {
        this.expandedSessionId.set(null);
      }
      await this.load();
    } catch (err) {
      console.error('[workspace] hide session failed', err);
      window.alert(err instanceof Error ? err.message : 'Could not remove session.');
    } finally {
      this.deletingSessionId.set(null);
    }
  }

  private async loadTopMistakes(detail: WorkspaceStudentDetail): Promise<void> {
    const payload = detail.sessions.flatMap((session) =>
      session.mistakes
        .map((m) => ({
          text: (m.text ?? '').trim(),
          session_date: session.createdAt,
          session_number: session.sessionNumber,
          timestamp: m.videoTimestamp,
        }))
        .filter((m) => m.text.length > 0)
    );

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
      console.error('[workspace] top mistakes cluster failed', err);
      this.topMistakesError.set(
        err instanceof Error ? err.message : 'Could not cluster mistakes.'
      );
      this.topMistakes.set([]);
    } finally {
      this.topMistakesLoading.set(false);
    }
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

  setSessionSort(key: SessionSortKey): void {
    this.sessionSort.set(key);
  }

  sessionTitle(session: WorkspaceStudentSession): string {
    return `Session ${session.sessionNumber} · ${this.formatSessionDateShort(session.createdAt)}`;
  }

  formatSessionLength(seconds: number | null | undefined): string {
    const total = Math.floor(Number(seconds));
    if (!Number.isFinite(total) || total <= 0) return '—';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return '<1m';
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

  formatVideoTime(seconds: number | null | undefined): string {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '0:00';
    const m = Math.floor(value / 60);
    const s = Math.floor(value % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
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
