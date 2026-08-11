import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { WatchLaterItem, WatchLaterService } from '../watch-later/watch-later.service';

@Component({
  selector: 'app-player-watch-later',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    @if (loading()) {
      <p class="status-line">Loading Watch Later…</p>
    } @else if (error()) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Couldn't load Watch Later</p>
        <p class="empty-desc">{{ error() }}</p>
        <button type="button" class="cta-button" (click)="load()">Retry</button>
      </section>
    } @else if (items().length === 0) {
      <section class="empty-panel hud-frame">
        <p class="empty-title">Nothing saved yet</p>
        <p class="empty-desc">
          Bookmark sessions from My Coaches or from a “review ready” notification — they’ll show up
          here.
        </p>
        <a routerLink="/workspace/coaches" class="cta-button">My Coaches</a>
      </section>
    } @else {
      <ul class="wl-list">
        @for (item of items(); track item.sessionId) {
          <li class="wl-card hud-frame">
            <div class="wl-head">
              <div class="wl-copy">
                <h2 class="coach-name">{{ item.coachName }}</h2>
                <p class="meta">
                  Session {{ formatDate(item.sessionDate) }}
                  <span class="meta-sep">·</span>
                  Saved {{ formatDate(item.addedAt) }}
                </p>
              </div>
              <div class="wl-actions">
                <a
                  class="open-link"
                  [routerLink]="['/session', item.sessionId, 'watch']"
                >
                  Open review
                </a>
                <button
                  type="button"
                  class="bookmark-btn is-saved"
                  (click)="removeItem(item)"
                  [disabled]="busyId() === item.sessionId"
                  aria-label="Remove from Watch Later"
                  title="Remove from Watch Later"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      d="M6 3.5h12a1 1 0 0 1 1 1V20l-7-3.5L5 20V4.5a1 1 0 0 1 1-1Z"
                      fill="currentColor"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </li>
        }
      </ul>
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
    .empty-panel, .wl-card {
      position: relative;
      background: var(--bg-surface);
      border: 1px solid var(--border-subtle);
      padding: 1.15rem;
      margin-bottom: 0.85rem;
    }
    .empty-title {
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.25rem;
      margin: 0 0 0.5rem;
    }
    .empty-desc {
      color: var(--text-secondary);
      font-family: var(--font-body);
      line-height: 1.45;
      max-width: 60ch;
      margin: 0.75rem 0 1.5rem;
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
    .wl-list { list-style: none; margin: 0; padding: 0; }
    .wl-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem 1rem;
    }
    .coach-name {
      margin: 0;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 1.15rem;
      text-transform: uppercase;
    }
    .meta {
      margin: 0.35rem 0 0;
      font-family: var(--font-mono);
      font-size: 0.7rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .meta-sep { margin: 0 0.35rem; opacity: 0.6; }
    .wl-actions {
      display: flex;
      align-items: center;
      gap: 0.55rem;
    }
    .open-link {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text-secondary);
      text-decoration: none;
      border: 1px solid var(--border-subtle);
      padding: 0.35rem 0.55rem;
    }
    .open-link:hover {
      color: var(--text-primary);
      border-color: var(--border-strong);
    }
    .bookmark-btn {
      width: 1.75rem;
      height: 1.75rem;
      display: grid;
      place-items: center;
      padding: 0;
      border: 1px solid var(--border-strong);
      background: transparent;
      color: var(--text-primary);
      cursor: pointer;
    }
    .bookmark-btn svg {
      width: 0.95rem;
      height: 0.95rem;
    }
    .bookmark-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
  `,
})
export class PlayerWatchLaterComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly watchLater = inject(WatchLaterService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly items = signal<WatchLaterItem[]>([]);
  readonly busyId = signal<string | null>(null);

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
      this.items.set(await this.watchLater.listForPlayer(playerId));
    } catch (err) {
      this.error.set(errorMessage(err, 'Failed to load Watch Later.'));
    } finally {
      this.loading.set(false);
    }
  }

  async removeItem(item: WatchLaterItem): Promise<void> {
    const playerId = this.auth.user()?.id;
    if (!playerId || this.busyId()) return;
    this.busyId.set(item.sessionId);
    const previous = this.items();
    this.items.update((list) => list.filter((row) => row.sessionId !== item.sessionId));
    try {
      await this.watchLater.remove(playerId, item.sessionId);
    } catch (err) {
      console.error('[watch-later] remove failed', err);
      this.items.set(previous);
      this.error.set(errorMessage(err, 'Could not remove bookmark.'));
    } finally {
      this.busyId.set(null);
    }
  }

  formatDate(iso: string | null): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return '—';
    return d.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }
}
