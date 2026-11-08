import { Component, EventEmitter, HostListener, Input, Output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PresentParticipant } from '../sessions/session-sync.service';

export interface PlayerPermissionState {
  canStream: boolean;
  canDraw: boolean;
}

@Component({
  selector: 'app-session-presence-roster',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (participants.length > 0) {
      <div class="presence-roster" role="list" [attr.aria-label]="ariaLabel">
        @for (p of participants; track p.userId) {
          <div class="presence-card-wrap" (click)="$event.stopPropagation()">
            <button
              type="button"
              class="presence-card"
              role="listitem"
              [class.is-coach]="p.role === 'coach'"
              [class.is-interactive]="interactive && p.role === 'player'"
              [class.is-muted]="isMuted(p.userId)"
              [class.is-menu-open]="menuUserId() === p.userId"
              [disabled]="!interactive || p.role !== 'player'"
              (click)="onCardClick(p, $event)"
              [attr.aria-haspopup]="interactive && p.role === 'player' ? 'menu' : null"
              [attr.aria-expanded]="menuUserId() === p.userId"
            >
              <span class="presence-avatar" aria-hidden="true">{{ initial(p.displayName) }}</span>
              <span class="presence-name">{{ p.displayName }}</span>
              @if (isMuted(p.userId)) {
                <span class="muted-badge" title="Muted" aria-label="Muted">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                    <path d="M9 9v6a3 3 0 0 0 5.1 2.1" stroke-linecap="round" />
                    <path d="M15 9.5V5a3 3 0 0 0-4.5-2.6" stroke-linecap="round" />
                    <path d="M5 10v1a7 7 0 0 0 11 5.7" stroke-linecap="round" />
                    <path d="M19 10v1a7 7 0 0 1-.4 2.3" stroke-linecap="round" />
                    <path d="M12 19v2M8 21h8M4 4l16 16" stroke-linecap="round" />
                  </svg>
                </span>
              }
            </button>

            @if (interactive && menuUserId() === p.userId) {
              <div class="presence-menu" role="menu" [attr.aria-label]="'Actions for ' + p.displayName">
                <button type="button" class="menu-item" role="menuitem" (click)="emitKick(p)">
                  Kick
                </button>
                <button type="button" class="menu-item" role="menuitem" (click)="emitMute(p)">
                  Mute
                </button>
                <button
                  type="button"
                  class="menu-item"
                  role="menuitemcheckbox"
                  [attr.aria-checked]="perms(p).canDraw"
                  (click)="emitToggleDraw(p)"
                >
                  <span class="toggle-dot" [class.is-on]="perms(p).canDraw" aria-hidden="true"></span>
                  Allow to Draw
                </button>
                <button
                  type="button"
                  class="menu-item"
                  role="menuitemcheckbox"
                  [attr.aria-checked]="perms(p).canStream"
                  (click)="emitToggleStream(p)"
                >
                  <span class="toggle-dot" [class.is-on]="perms(p).canStream" aria-hidden="true"></span>
                  Allow to Stream
                </button>
              </div>
            }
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

    .presence-card-wrap {
      position: relative;
    }

    .presence-card {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.28rem 0.55rem 0.28rem 0.28rem;
      border: 1px solid var(--border-subtle);
      background: rgba(0, 0, 0, 0.28);
      color: inherit;
      font: inherit;
      animation: presence-in 0.2s ease-out;
    }

    .presence-card:disabled {
      cursor: default;
    }

    .presence-card.is-interactive {
      cursor: pointer;
    }

    .presence-card.is-interactive:hover,
    .presence-card.is-menu-open {
      border-color: var(--border-strong, rgba(245, 245, 245, 0.45));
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

    .muted-badge {
      display: grid;
      place-items: center;
      width: 1rem;
      height: 1rem;
      color: var(--text-secondary);
    }

    .muted-badge svg {
      width: 0.9rem;
      height: 0.9rem;
    }

    .presence-menu {
      position: absolute;
      top: calc(100% + 0.35rem);
      left: 0;
      z-index: 50;
      min-width: 13.5rem;
      padding: 0.35rem;
      border: 1px solid var(--border-subtle);
      background: var(--bg-surface, #141414);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
    }

    .menu-item {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      width: 100%;
      padding: 0.45rem 0.55rem;
      border: none;
      background: transparent;
      color: var(--text-primary);
      font-family: var(--font-mono);
      font-size: 0.68rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      text-align: left;
      cursor: pointer;
    }

    .menu-item:hover {
      background: rgba(255, 255, 255, 0.06);
    }

    .toggle-dot {
      width: 0.55rem;
      height: 0.55rem;
      border: 1px solid var(--border-subtle);
      border-radius: 50%;
      flex: 0 0 auto;
    }

    .toggle-dot.is-on {
      background: var(--text-primary);
      border-color: var(--text-primary);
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
  /** When true, player cards open the coach moderation menu. */
  @Input() interactive = false;
  @Input() mutedUserIds: ReadonlySet<string> = new Set();
  @Input() permissionsByUserId: Record<string, PlayerPermissionState> = {};

  @Output() readonly kickPlayer = new EventEmitter<PresentParticipant>();
  @Output() readonly mutePlayer = new EventEmitter<PresentParticipant>();
  @Output() readonly toggleCanDraw = new EventEmitter<PresentParticipant>();
  @Output() readonly toggleCanStream = new EventEmitter<PresentParticipant>();

  readonly menuUserId = signal<string | null>(null);

  initial(name: string): string {
    const t = name?.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  isMuted(userId: string): boolean {
    return this.mutedUserIds.has(userId);
  }

  perms(p: PresentParticipant): PlayerPermissionState {
    return (
      this.permissionsByUserId[p.userId] ?? {
        canStream: false,
        canDraw: false,
      }
    );
  }

  onCardClick(p: PresentParticipant, event: Event): void {
    event.stopPropagation();
    if (!this.interactive || p.role !== 'player') return;
    this.menuUserId.update((id) => (id === p.userId ? null : p.userId));
  }

  closeMenu(): void {
    this.menuUserId.set(null);
  }

  @HostListener('document:click')
  onDocumentClick(): void {
    this.closeMenu();
  }

  emitKick(p: PresentParticipant): void {
    this.closeMenu();
    this.kickPlayer.emit(p);
  }

  emitMute(p: PresentParticipant): void {
    this.closeMenu();
    this.mutePlayer.emit(p);
  }

  emitToggleDraw(p: PresentParticipant): void {
    this.toggleCanDraw.emit(p);
  }

  emitToggleStream(p: PresentParticipant): void {
    this.toggleCanStream.emit(p);
  }
}
