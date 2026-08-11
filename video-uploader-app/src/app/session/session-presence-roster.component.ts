import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PresentParticipant } from '../sessions/session-sync.service';

@Component({
  selector: 'app-session-presence-roster',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (participants.length > 0) {
      <div class="presence-roster" role="list" [attr.aria-label]="ariaLabel">
        @for (p of participants; track p.userId) {
          <div
            class="presence-card"
            role="listitem"
            [class.is-coach]="p.role === 'coach'"
          >
            <span class="presence-avatar" aria-hidden="true">{{ initial(p.displayName) }}</span>
            <span class="presence-name">{{ p.displayName }}</span>
          </div>
        }
      </div>
    }
  `,
  styles: `
    .presence-roster {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem;
      margin: 0 0 0.85rem;
    }

    .presence-card {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.28rem 0.55rem 0.28rem 0.28rem;
      border: 1px solid var(--border-subtle);
      background: rgba(0, 0, 0, 0.28);
      animation: presence-in 0.2s ease-out;
    }

    .presence-card.is-coach {
      border-color: rgba(245, 245, 245, 0.35);
    }

    .presence-avatar {
      width: 1.55rem;
      height: 1.55rem;
      display: grid;
      place-items: center;
      font-family: var(--font-heading);
      font-weight: 700;
      font-size: 0.75rem;
      color: var(--bg-primary);
      background: var(--text-primary);
    }

    .presence-name {
      font-family: var(--font-mono);
      font-size: 0.68rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--text-primary);
      max-width: 9rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    @keyframes presence-in {
      from {
        opacity: 0;
        transform: translateY(3px);
      }
      to {
        opacity: 1;
        transform: translateY(0);
      }
    }
  `,
})
export class SessionPresenceRosterComponent {
  @Input() participants: PresentParticipant[] = [];
  @Input() ariaLabel = 'Connected participants';

  initial(name: string): string {
    const t = name?.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }
}
