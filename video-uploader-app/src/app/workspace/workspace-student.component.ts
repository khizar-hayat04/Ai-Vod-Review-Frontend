import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { WorkspaceService } from './workspace.service';
import {
  MistakeClusterGroup,
  WorkspaceMistakeNote,
  WorkspaceStudentDetail,
  WorkspaceStudentSession,
} from './workspace.model';

@Component({
  selector: 'app-workspace-student',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './workspace-student.component.html',
  styleUrl: './workspace-student.component.css',
})
export class WorkspaceStudentComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly detail = signal<WorkspaceStudentDetail | null>(null);
  /** Only one session expanded at a time; null = all collapsed. */
  readonly expandedSessionId = signal<string | null>(null);

  readonly topMistakes = signal<MistakeClusterGroup[]>([]);
  readonly topMistakesLoading = signal(false);
  readonly topMistakesError = signal<string | null>(null);
  readonly expandedGroupIndex = signal<number | null>(null);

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
    const coachId = this.auth.user()?.id;
    const playerId = this.route.snapshot.paramMap.get('playerId');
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
      }
    } catch (err) {
      console.error('[workspace] student detail failed', err);
      this.error.set(err instanceof Error ? err.message : 'Failed to load student.');
    } finally {
      this.loading.set(false);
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

  sessionTitle(session: WorkspaceStudentSession): string {
    return `Session ${session.sessionNumber} — ${this.formatSessionDate(session.createdAt)}`;
  }

  mistakeCountLabel(count: number): string {
    return count === 1 ? '1 mistake' : `${count} mistakes`;
  }

  mistakeLabel(note: WorkspaceMistakeNote): string {
    const text = note.text?.trim();
    return text || 'Flagged mistake (no note added)';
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
}
