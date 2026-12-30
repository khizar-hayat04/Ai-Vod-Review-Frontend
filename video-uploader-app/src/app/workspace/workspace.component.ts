import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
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
export class WorkspaceComponent implements OnDestroy, OnInit {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private connectionChannel: RealtimeChannel | null = null;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly coachId = signal<string | null>(null);
  readonly students = signal<WorkspaceStudent[]>([]);
  readonly expandedNotes = signal<Record<string, boolean>>({});
  readonly noteDrafts = signal<Record<string, string>>({});
  readonly noteSaving = signal<Record<string, boolean>>({});
  readonly noteSaved = signal<Record<string, boolean>>({});
  readonly noteErrors = signal<Record<string, string | null>>({});
  readonly connectionCodeModalOpen = signal(false);
  readonly connectionCodeCreating = signal(false);
  readonly connectionCode = signal<{ code: string; expiresAt: string } | null>(null);
  readonly connectionCodeError = signal<string | null>(null);
  readonly connectionCodeCopied = signal(false);
  readonly connectionCodeCopyError = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  ngOnDestroy(): void {
    void this.workspace.removeChannel(this.connectionChannel);
    this.connectionChannel = null;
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
    if (!this.connectionChannel) {
      this.connectionChannel = this.workspace.subscribeToCoachStudentConnections(
        coachId,
        'coach',
        () => void this.refreshStudents(),
        'students-page'
      );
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

  lastSessionLabel(iso: string | null): string {
    if (!iso) return 'No sessions yet';
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return 'Last session: unknown';
    const days = Math.max(0, Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24)));
    if (days === 0) return 'Last session: today';
    if (days === 1) return 'Last session: 1 day ago';
    return `Last session: ${days} days ago`;
  }

  sessionCountLabel(count: number): string {
    if (count === 0) return 'Connected';
    return count === 1 ? '1 session' : `${count} sessions`;
  }

  private async refreshStudents(): Promise<void> {
    const coachId = this.coachId();
    if (!coachId) return;
    try {
      const list = await this.workspace.listStudents(coachId);
      this.students.set(list);
      this.noteDrafts.update((current) => {
        const next: Record<string, string> = {};
        for (const student of list) {
          next[student.playerId] = current[student.playerId] ?? student.noteBody;
        }
        return next;
      });
    } catch (err) {
      console.error('[workspace] student connection refresh failed', err);
      this.error.set(errorMessage(err, 'Could not refresh connected students.'));
    }
  }

  async openAddStudent(): Promise<void> {
    if (this.connectionCodeCreating()) return;
    this.connectionCodeModalOpen.set(true);
    await this.generateConnectionCode();
  }

  async generateConnectionCode(): Promise<void> {
    if (this.connectionCodeCreating()) return;
    this.connectionCodeCreating.set(true);
    this.connectionCode.set(null);
    this.connectionCodeError.set(null);
    this.connectionCodeCopyError.set(null);
    this.connectionCodeCopied.set(false);
    try {
      this.connectionCode.set(await this.workspace.createCoachConnectionCode());
    } catch (err) {
      console.error('[workspace] connection code generation failed', err);
      this.connectionCodeError.set(errorMessage(err, 'Could not generate a connection code.'));
    } finally {
      this.connectionCodeCreating.set(false);
    }
  }

  closeConnectionCodeModal(): void {
    this.connectionCodeModalOpen.set(false);
  }

  async copyConnectionCode(): Promise<void> {
    const code = this.connectionCode()?.code;
    if (!code) return;
    this.connectionCodeCopyError.set(null);
    try {
      await navigator.clipboard.writeText(code);
      this.connectionCodeCopied.set(true);
    } catch (err) {
      console.error('[workspace] connection code copy failed', err);
      this.connectionCodeCopyError.set('Could not copy the code. You can select and copy it manually.');
    }
  }

  formatConnectionCodeExpiry(expiresAt: string): string {
    const date = new Date(expiresAt);
    if (!Number.isFinite(date.getTime())) return 'in 24 hours';
    return date.toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    });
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
