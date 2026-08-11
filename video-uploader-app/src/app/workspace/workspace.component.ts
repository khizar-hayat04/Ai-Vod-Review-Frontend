import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { WorkspaceService } from './workspace.service';
import { WorkspaceStudent } from './workspace.model';

@Component({
  selector: 'app-workspace',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './workspace.component.html',
  styleUrl: './workspace.component.css',
})
export class WorkspaceComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly coachId = signal<string | null>(null);
  readonly students = signal<WorkspaceStudent[]>([]);
  readonly expandedNotes = signal<Record<string, boolean>>({});
  readonly noteDrafts = signal<Record<string, string>>({});
  readonly noteSaving = signal<Record<string, boolean>>({});
  readonly noteSaved = signal<Record<string, boolean>>({});
  readonly noteErrors = signal<Record<string, string | null>>({});

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const coachId = this.auth.user()?.id ?? null;
    this.coachId.set(coachId);
    if (!coachId) {
      this.error.set('You must be signed in as a coach.');
      this.loading.set(false);
      return;
    }
    try {
      const list = await this.workspace.listStudents(coachId);
      this.students.set(list);
      const drafts: Record<string, string> = {};
      for (const s of list) {
        drafts[s.playerId] = s.noteBody;
      }
      this.noteDrafts.set(drafts);
    } catch (err) {
      console.error('[workspace] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load workspace.'));
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  lastSessionLabel(iso: string): string {
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return 'Last session: unknown';
    const days = Math.max(0, Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24)));
    if (days === 0) return 'Last session: today';
    if (days === 1) return 'Last session: 1 day ago';
    return `Last session: ${days} days ago`;
  }

  sessionCountLabel(count: number): string {
    return count === 1 ? '1 session' : `${count} sessions`;
  }

  isNotesOpen(playerId: string): boolean {
    return !!this.expandedNotes()[playerId];
  }

  toggleNotes(playerId: string, event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    const next = { ...this.expandedNotes() };
    next[playerId] = !next[playerId];
    this.expandedNotes.set(next);
  }

  onNoteDraft(playerId: string, value: string): void {
    this.noteDrafts.set({ ...this.noteDrafts(), [playerId]: value });
    this.noteSaved.set({ ...this.noteSaved(), [playerId]: false });
  }

  async saveNote(playerId: string, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();
    const coachId = this.auth.user()?.id;
    if (!coachId) return;
    const body = this.noteDrafts()[playerId] ?? '';
    this.noteSaving.set({ ...this.noteSaving(), [playerId]: true });
    this.noteErrors.set({ ...this.noteErrors(), [playerId]: null });
    try {
      await this.workspace.saveNote(coachId, playerId, body);
      this.students.update((list) =>
        list.map((s) => (s.playerId === playerId ? { ...s, noteBody: body.trim() } : s))
      );
      this.noteSaved.set({ ...this.noteSaved(), [playerId]: true });
    } catch (err) {
      console.error('[workspace] save note failed', err);
      this.noteErrors.set({
        ...this.noteErrors(),
        [playerId]: errorMessage(err, 'Save failed'),
      });
    } finally {
      this.noteSaving.set({ ...this.noteSaving(), [playerId]: false });
    }
  }
}
