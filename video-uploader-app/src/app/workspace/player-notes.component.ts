import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { PlayerPersonalNote } from './workspace.model';
import { WorkspaceService } from './workspace.service';

@Component({
  selector: 'app-player-notes',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
    @if (loading()) {
      <p class="status-line">Loading notes…</p>
    } @else if (error()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Couldn't load notes</p>
        <p class="empty-desc">{{ error() }}</p>
        <button type="button" class="cta-button" (click)="load()">Retry</button>
      </section>
    } @else {
      <section class="composer hud-frame">
        <div class="panel-heading">
          <p class="panel-eyebrow">Private</p>
          <p class="panel-title">New note</p>
        </div>
        <p class="panel-desc">Only you can see these. Coaches never get access.</p>
        <textarea
          class="note-input"
          rows="5"
          [ngModel]="draft()"
          (ngModelChange)="draft.set($event)"
          placeholder="Write a reflection, goal, or reminder…"
          [disabled]="saving()"
        ></textarea>
        <div class="composer-actions">
          <button
            type="button"
            class="cta-button"
            (click)="addNote()"
            [disabled]="saving() || !draft().trim()"
          >
            {{ saving() ? 'Adding…' : 'Add note' }}
          </button>
          @if (saveError(); as err) {
            <span class="save-error">{{ err }}</span>
          }
        </div>
      </section>

      @if (notes().length === 0) {
        <p class="empty-hint">No notes yet — add one above.</p>
      } @else {
        <ul class="notes-list">
          @for (n of notes(); track n.id) {
            <li class="note-card hud-frame">
              <div class="note-head">
                <p class="meta">{{ formatDate(n.updatedAt || n.createdAt) }}</p>
                <div class="note-actions">
                  @if (editingId() !== n.id) {
                    <button type="button" class="text-btn" (click)="startEdit(n)">Edit</button>
                  }
                  <button
                    type="button"
                    class="note-remove"
                    (click)="removeNote(n)"
                    [disabled]="deletingId() === n.id"
                    [attr.aria-label]="'Delete note'"
                    title="Delete note"
                  >
                    ×
                  </button>
                </div>
              </div>
              @if (editingId() === n.id) {
                <textarea
                  class="note-input"
                  rows="4"
                  [ngModel]="editDraft()"
                  (ngModelChange)="editDraft.set($event)"
                  [disabled]="savingEdit()"
                ></textarea>
                <div class="composer-actions">
                  <button
                    type="button"
                    class="cta-button"
                    (click)="saveEdit(n)"
                    [disabled]="savingEdit() || !editDraft().trim()"
                  >
                    {{ savingEdit() ? 'Saving…' : 'Save' }}
                  </button>
                  <button type="button" class="text-btn" (click)="cancelEdit()" [disabled]="savingEdit()">
                    Cancel
                  </button>
                  @if (editError(); as err) {
                    <span class="save-error">{{ err }}</span>
                  }
                </div>
              } @else {
                <p class="note-body">{{ n.body }}</p>
              }
            </li>
          }
        </ul>
      }
    }
  `,
  styles: `
    .status-line {
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
    .empty-panel, .composer, .note-card {
      position: relative;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      padding: 1.15rem;
      margin-bottom: 0.85rem;
      min-width: 0;
      max-width: 100%;
      overflow: hidden;
    }
    .panel-heading { margin-bottom: 0.35rem; }
    .panel-eyebrow {
      margin: 0 0 0.15rem;
      font-family: var(--font-mono);
      font-size: 0.68rem;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .panel-title, .empty-title {
      margin: 0;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.25rem;
      text-transform: uppercase;
    }
    .empty-title { margin-bottom: 0.5rem; }
    .panel-desc, .empty-desc, .empty-hint {
      color: var(--text-secondary);
      font-family: var(--font-body);
      line-height: 1.45;
    }
    .panel-desc { margin: 0 0 0.85rem; }
    .empty-desc { max-width: 60ch; margin: 0.75rem 0 1.5rem; }
    .empty-hint {
      margin: 0.35rem 0 0;
      font-family: var(--font-mono);
      font-size: 0.72rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .note-input {
      display: block;
      width: 100%;
      box-sizing: border-box;
      resize: vertical;
      min-height: 104px;
      padding: 0.65rem 0.75rem;
      background: var(--bg-primary);
      border: 1px solid var(--border-subtle);
      color: var(--text-primary);
      font-family: var(--font-body);
      font-size: 0.95rem;
      line-height: 1.4;
    }
    .note-input:focus {
      outline: none;
      border-color: var(--border-strong);
    }
    .composer-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.65rem;
      margin-top: 0.7rem;
    }
    .cta-button {
      display: inline-block;
      background: var(--text-primary);
      color: var(--bg-primary);
      border: none;
      font-family: var(--font-heading);
      font-weight: 600;
      padding: 0.55rem 0.95rem;
      cursor: pointer;
      text-decoration: none;
    }
    .cta-button:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .save-error {
      font-family: var(--font-body);
      font-size: 0.85rem;
      color: var(--accent-primary);
    }
    .notes-list { list-style: none; margin: 0; padding: 0; min-width: 0; }
    .note-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.55rem;
    }
    .note-actions {
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }
    .meta, .text-btn {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .meta { margin: 0; }
    .text-btn {
      background: transparent;
      border: none;
      padding: 0;
      cursor: pointer;
    }
    .text-btn:hover:not(:disabled) { color: var(--text-primary); }
    .text-btn:disabled { opacity: 0.55; cursor: default; }
    .note-remove {
      flex: 0 0 auto;
      width: 1.75rem;
      height: 1.75rem;
      display: grid;
      place-items: center;
      padding: 0;
      border: 1px solid var(--border-subtle);
      background: transparent;
      color: var(--text-secondary);
      font-size: 1.15rem;
      line-height: 1;
      cursor: pointer;
    }
    .note-remove:hover:not(:disabled) { color: var(--accent-primary); border-color: var(--accent-primary); }
    .note-remove:disabled { opacity: 0.55; cursor: default; }
    .note-body {
      margin: 0;
      color: var(--text-primary);
      font-family: var(--font-body);
      line-height: 1.45;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
  `,
})
export class PlayerNotesComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly notes = signal<PlayerPersonalNote[]>([]);

  readonly draft = signal('');
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);

  readonly editingId = signal<string | null>(null);
  readonly editDraft = signal('');
  readonly savingEdit = signal(false);
  readonly editError = signal<string | null>(null);
  readonly deletingId = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.error.set('You must be signed in as a player.');
      this.loading.set(false);
      return;
    }
    try {
      this.notes.set(await this.workspace.listPersonalNotes(playerId));
    } catch (err) {
      this.error.set(errorMessage(err, 'Failed to load notes.'));
    } finally {
      this.loading.set(false);
    }
  }

  async addNote(): Promise<void> {
    const playerId = this.auth.user()?.id;
    const body = this.draft().trim();
    if (!playerId || !body || this.saving()) return;

    this.saving.set(true);
    this.saveError.set(null);
    try {
      const created = await this.workspace.createPersonalNote(playerId, body);
      this.notes.update((list) => [created, ...list]);
      this.draft.set('');
    } catch (err) {
      this.saveError.set(errorMessage(err, 'Could not add note.'));
    } finally {
      this.saving.set(false);
    }
  }

  startEdit(note: PlayerPersonalNote): void {
    this.editingId.set(note.id);
    this.editDraft.set(note.body);
    this.editError.set(null);
  }

  cancelEdit(): void {
    this.editingId.set(null);
    this.editDraft.set('');
    this.editError.set(null);
  }

  async saveEdit(note: PlayerPersonalNote): Promise<void> {
    const body = this.editDraft().trim();
    if (!body || this.savingEdit()) return;

    this.savingEdit.set(true);
    this.editError.set(null);
    try {
      const updated = await this.workspace.updatePersonalNote(note.id, body);
      this.notes.update((list) => list.map((row) => (row.id === note.id ? updated : row)));
      this.cancelEdit();
    } catch (err) {
      this.editError.set(errorMessage(err, 'Could not save note.'));
    } finally {
      this.savingEdit.set(false);
    }
  }

  async removeNote(note: PlayerPersonalNote): Promise<void> {
    if (this.deletingId()) return;
    const ok = window.confirm('Delete this note? This cannot be undone.');
    if (!ok) return;

    this.deletingId.set(note.id);
    try {
      await this.workspace.deletePersonalNote(note.id);
      this.notes.update((list) => list.filter((row) => row.id !== note.id));
      if (this.editingId() === note.id) this.cancelEdit();
    } catch (err) {
      window.alert(errorMessage(err, 'Could not delete note.'));
    } finally {
      this.deletingId.set(null);
    }
  }

  formatDate(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '—';
    return d.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }
}
