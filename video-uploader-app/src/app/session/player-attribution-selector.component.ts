import { Component, EventEmitter, Input, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PresentParticipant } from '../sessions/session-sync.service';

@Component({
  selector: 'app-player-attribution-selector',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="attr-selector" role="group" [attr.aria-label]="label">
      <span class="attr-label">{{ label }}</span>
      @if (players.length === 0) {
        <span class="attr-empty">Waiting for players…</span>
      } @else {
        <div class="attr-chips">
          @for (p of players; track p.userId) {
            <button
              type="button"
              class="attr-chip"
              [class.selected]="selectedId === p.userId"
              (click)="toggle(p.userId, $event)"
              [attr.aria-pressed]="selectedId === p.userId"
              [title]="p.displayName"
            >
              <span class="attr-avatar" aria-hidden="true">{{ initial(p.displayName) }}</span>
              <span class="attr-name">{{ p.displayName }}</span>
            </button>
          }
        </div>
      }
    </div>
  `,
  styles: `
    .attr-selector {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem;
      margin: 0 0 0.65rem;
    }

    .attr-label {
      font-family: var(--font-mono);
      font-size: 0.65rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-secondary);
      flex: 0 0 auto;
    }

    .attr-empty {
      font-family: var(--font-mono);
      font-size: 0.68rem;
      color: var(--text-secondary);
    }

    .attr-chips {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.35rem;
    }

    .attr-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.18rem 0.45rem 0.18rem 0.18rem;
      border: 1px solid var(--border-subtle);
      background: rgba(0, 0, 0, 0.28);
      color: inherit;
      font: inherit;
      cursor: pointer;
    }

    .attr-chip:hover {
      border-color: var(--border-strong, rgba(245, 245, 245, 0.45));
    }

    .attr-chip.selected {
      border-color: var(--text-primary);
      box-shadow: inset 0 0 0 1px var(--text-primary);
    }

    .attr-avatar {
      width: 1.35rem;
      height: 1.35rem;
      display: grid;
      place-items: center;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 0.68rem;
      color: var(--bg-primary);
      background: var(--text-primary);
    }

    .attr-name {
      font-family: var(--font-mono);
      font-size: 0.65rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-primary);
      max-width: 7.5rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `,
})
export class PlayerAttributionSelectorComponent {
  @Input() players: PresentParticipant[] = [];
  @Input() selectedId: string | null = null;
  @Input() label = 'About';
  @Output() readonly selectedIdChange = new EventEmitter<string | null>();

  initial(name: string): string {
    const t = name?.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  toggle(userId: string, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();
    const next = this.selectedId === userId ? null : userId;
    this.selectedId = next;
    this.selectedIdChange.emit(next);
  }
}
