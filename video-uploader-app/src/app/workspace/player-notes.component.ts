import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { WorkspaceService } from './workspace.service';

interface NoteRow {
  coachId: string;
  coachName: string;
  notes: string;
  updatedAt: string | null;
}

@Component({
  selector: 'app-player-notes',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    @if (loading()) {
      <p class="status-line">Loading notes…</p>
    } @else if (error()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Couldn't load notes</p>
        <p class="empty-desc">{{ error() }}</p>
        <button type="button" class="cta-button" (click)="load()">Retry</button>
      </section>
    } @else if (notes().length === 0) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">No notes yet</p>
        <p class="empty-desc">
          Open a coach from My Coaches to write private reflections — they'll collect here.
        </p>
        <a routerLink="/workspace/coaches" class="cta-button">My Coaches</a>
      </section>
    } @else {
      <ul class="notes-list">
        @for (n of notes(); track n.coachId) {
          <li class="note-card hud-frame">
            <div class="note-head">
              <h2 class="coach-name">{{ n.coachName }}</h2>
              <a class="open-link" [routerLink]="['/workspace/coaches', n.coachId]">
                Open coach →
              </a>
            </div>
            @if (n.updatedAt) {
              <p class="meta">Updated {{ formatDate(n.updatedAt) }}</p>
            }
            <p class="note-body">{{ n.notes }}</p>
          </li>
        }
      </ul>
    }
  `,
  styles: `
    .empty-desc, .note-body {
      color: var(--text-secondary);
      font-family: var(--font-body);
      line-height: 1.45;
    }
    .empty-desc { max-width: 60ch; margin: 0.75rem 0 1.5rem; }
    .note-body { margin: 0.65rem 0 0; color: var(--text-primary); white-space: pre-wrap; }
    .status-line {
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
    .empty-panel, .note-card {
      position: relative;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      padding: 1.15rem;
      margin-bottom: 0.85rem;
    }
    .notes-list { list-style: none; margin: 0; padding: 0; }
    .note-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.5rem 1rem;
    }
    .coach-name {
      margin: 0;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.15rem;
      text-transform: uppercase;
    }
    .open-link, .meta {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-secondary);
      text-decoration: none;
    }
    .open-link:hover { color: var(--text-primary); }
    .meta { margin: 0.35rem 0 0; }
    .empty-title {
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.25rem;
      margin: 0 0 0.5rem;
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
  `,
})
export class PlayerNotesComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly notes = signal<NoteRow[]>([]);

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
      this.notes.set(await this.workspace.listAllPlayerNotes(playerId));
    } catch (err) {
      this.error.set(errorMessage(err, 'Failed to load notes.'));
    } finally {
      this.loading.set(false);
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
