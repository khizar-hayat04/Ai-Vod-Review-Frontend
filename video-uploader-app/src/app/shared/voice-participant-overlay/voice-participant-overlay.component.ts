import { Component, Input, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { PresentParticipant } from '../../sessions/session-sync.service';
import { VoiceSessionService } from '../../voice/voice-session.service';

@Component({
  selector: 'app-voice-participant-overlay',
  standalone: true,
  imports: [CommonModule],
  template: `
    @if (voice.isJoined()) {
      <div class="voice-participants" role="status" aria-label="Voice participants">
        <div
          class="voice-participant"
          [class.is-speaking]="voice.activeSpeakerRole() === 'coach'"
        >
          <span class="voice-avatar" aria-hidden="true">{{ initial(coachName) }}</span>
          <span class="voice-name">{{ coachName }}</span>
        </div>
        @if (studentName) {
          <div
            class="voice-participant"
            [class.is-speaking]="voice.activeSpeakerRole() === 'player'"
          >
            <span class="voice-avatar" aria-hidden="true">{{ initial(studentName) }}</span>
            <span class="voice-name">{{ studentName }}</span>
          </div>
        }
      </div>
    }
  `,
  styles: `
    :host {
      position: fixed;
      left: max(0.65rem, env(safe-area-inset-left));
      top: max(0.65rem, env(safe-area-inset-top));
      z-index: 1000;
      pointer-events: none;
    }

    .voice-participants {
      display: flex;
      align-items: center;
      flex-wrap: nowrap;
      gap: 0.42rem;
      max-width: calc(100vw - 1.3rem);
    }

    .voice-participant {
      display: flex;
      align-items: center;
      gap: 0.34rem;
      min-width: 0;
      height: 2.15rem;
      padding: 0.22rem 0.58rem 0.22rem 0.22rem;
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 999px;
      background: rgba(20, 21, 24, 0.86);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
      backdrop-filter: blur(10px);
      transition:
        border-color 160ms ease,
        background 160ms ease,
        box-shadow 160ms ease;
    }

    .voice-avatar {
      width: 1.68rem;
      height: 1.68rem;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border: 1.5px solid rgba(255, 255, 255, 0.16);
      border-radius: 50%;
      background: #303238;
      color: rgba(244, 245, 246, 0.82);
      font-family: var(--font-heading, inherit);
      font-size: 0.66rem;
      font-weight: 750;
      transition:
        border-color 160ms ease,
        background 160ms ease,
        box-shadow 160ms ease,
        color 160ms ease;
    }

    .voice-name {
      max-width: 5.8rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: rgba(244, 245, 246, 0.78);
      font-family: var(--font-mono);
      font-size: 0.61rem;
      font-weight: 600;
      letter-spacing: 0.025em;
      line-height: 1;
    }

    .voice-participant.is-speaking {
      border-color: rgba(85, 214, 160, 0.22);
      background: rgba(28, 39, 36, 0.92);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
    }

    .voice-participant.is-speaking .voice-avatar {
      border-color: #69dfb2;
      background: #3a4944;
      color: #f7fffb;
      box-shadow:
        0 0 0 2px rgba(105, 223, 178, 0.14),
        0 0 9px rgba(105, 223, 178, 0.34);
      animation: voice-speaking 1.8s ease-in-out infinite;
    }

    .voice-participant.is-speaking .voice-name {
      color: #effaf5;
    }

    @keyframes voice-speaking {
      0%, 100% {
        box-shadow:
          0 0 0 2px rgba(105, 223, 178, 0.12),
          0 0 8px rgba(105, 223, 178, 0.28);
      }
      50% {
        box-shadow:
          0 0 0 3px rgba(105, 223, 178, 0.16),
          0 0 11px rgba(105, 223, 178, 0.38);
      }
    }

    @media (max-width: 520px) {
      :host {
        left: max(0.35rem, env(safe-area-inset-left));
        top: max(0.35rem, env(safe-area-inset-top));
      }
      .voice-participants {
        gap: 0.28rem;
      }
      .voice-participant {
        height: 1.95rem;
        padding-right: 0.48rem;
      }
      .voice-avatar {
        width: 1.48rem;
        height: 1.48rem;
        font-size: 0.61rem;
      }
      .voice-name {
        max-width: 4rem;
        font-size: 0.56rem;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .voice-participant,
      .voice-avatar {
        transition: none;
      }
    }
  `,
})
export class VoiceParticipantOverlayComponent {
  readonly voice = inject(VoiceSessionService);

  @Input() coachName = 'Coach';
  @Input() studentName: string | null = null;
  @Input() participants: PresentParticipant[] = [];

  initial(name: string): string {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    return (parts.length > 1
      ? `${parts[0][0]}${parts[parts.length - 1][0]}`
      : parts[0].slice(0, 2)
    ).toUpperCase();
  }
}
