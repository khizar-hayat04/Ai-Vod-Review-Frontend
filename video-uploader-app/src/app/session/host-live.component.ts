import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  inject,
  signal,
  computed,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { SessionsService } from '../sessions/sessions.service';
import { VoiceSessionService } from '../voice/voice-session.service';
import { VideoReviewComponent } from '../video-review.component';
import { AuthService } from '../auth/auth.service';
import { ReviewSession, SessionType } from '../sessions/session.model';

@Component({
  selector: 'app-host-live',
  standalone: true,
  imports: [CommonModule, RouterLink, VideoReviewComponent],
  template: `
    <div class="host-live-shell">
      <header class="brand-header">
        <a routerLink="/" class="brand-mark">AI-VOD-REVIEW</a>
        <span class="eyebrow">{{ isSolo() ? 'SOLO RECORDING' : 'HOST LIVE' }}</span>
      </header>

      @if (loading()) {
        <p class="status-label">Loading session…</p>
      } @else if (errorMessage()) {
        <section class="state-panel hud-frame">
          <p class="state-title">Unable to open session</p>
          <p class="state-desc">{{ errorMessage() }}</p>
          <a routerLink="/host" class="btn-primary">Back to Host</a>
        </section>
      } @else if (showShareAfterFinish()) {
        <section class="state-panel hud-frame share-panel">
          <p class="state-title">Recording finished</p>
          <p class="state-desc">
            No player is attached yet. Share this review link when you're ready:
          </p>
          <div class="share-row">
            <input type="text" [value]="playerReviewLink()" readonly />
            <button type="button" class="btn-primary" (click)="copyReviewLink()">
              {{ copied() ? 'Copied' : 'Copy link' }}
            </button>
          </div>
          <a routerLink="/host" class="btn-secondary">Back to Host</a>
        </section>
      } @else if (videoUrl && sessionId) {
        @if (!isSolo() && voice.enabled) {
          @if (voiceError()) {
            <p class="voice-error">Voice: {{ voiceError() }}</p>
          } @else if (!voice.isJoined()) {
            <p class="status-label">Connecting voice…</p>
          }
          @if (voice.needsAudioUnlock()) {
            <p class="voice-error">
              Browser blocked player audio.
              <button type="button" class="btn-primary" (click)="unlockVoiceAudio()">
                Click to enable voice
              </button>
            </p>
          }
        }
        <section class="live-player-block">
          <app-video-review
            [videoUrl]="videoUrl"
            [syncSessionId]="sessionId"
          ></app-video-review>
        </section>

        <footer class="session-end-bar">
          @if (!confirmEnd()) {
            <button
              type="button"
              class="btn-end"
              (click)="requestEndSession()"
              [disabled]="ending()"
            >
              {{ isSolo() ? 'Finish Recording' : 'End Session' }}
            </button>
          } @else {
            <div class="confirm-end hud-frame" role="alertdialog" aria-labelledby="end-confirm-title">
              <p id="end-confirm-title" class="confirm-title">
                {{
                  isSolo()
                    ? 'Finish this recording and open it for review?'
                    : 'Are you sure you want to end this session?'
                }}
              </p>
              <p class="confirm-desc">
                {{
                  isSolo()
                    ? 'The session moves to reviewing so the player can watch your explanations.'
                    : 'Voice disconnects and the session moves to reviewing so the player can watch explanations later.'
                }}
              </p>
              @if (endError()) {
                <p class="voice-error">{{ endError() }}</p>
              }
              <div class="confirm-actions">
                <button
                  type="button"
                  class="btn-end"
                  (click)="confirmEndSession()"
                  [disabled]="ending()"
                >
                  {{
                    ending()
                      ? 'Working…'
                      : isSolo()
                        ? 'Yes, finish recording'
                        : 'Yes, end session'
                  }}
                </button>
                <button
                  type="button"
                  class="btn-cancel"
                  (click)="cancelEndSession()"
                  [disabled]="ending()"
                >
                  Cancel
                </button>
              </div>
            </div>
          }
        </footer>
      }
    </div>
  `,
  styleUrl: './host-live.component.css',
})
export class HostLiveComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly auth = inject(AuthService);
  readonly voice = inject(VoiceSessionService);

  readonly sessionId = this.route.snapshot.paramMap.get('sessionId');
  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly voiceError = signal<string | null>(null);
  readonly confirmEnd = signal(false);
  readonly ending = signal(false);
  readonly endError = signal<string | null>(null);
  readonly session = signal<ReviewSession | null>(null);
  readonly showShareAfterFinish = signal(false);
  readonly copied = signal(false);
  videoUrl: SafeResourceUrl | null = null;

  readonly isSolo = computed(
    () => (this.session()?.session_type ?? null) === ('solo_recording' satisfies SessionType)
  );

  readonly playerReviewLink = computed(() => {
    if (!this.sessionId || typeof window === 'undefined') return '';
    return `${window.location.origin}/session/${this.sessionId}/watch`;
  });

  /** Prevents double leave if End Session already tore down voice before navigate. */
  private voiceLeftExplicitly = false;

  ngOnInit(): void {
    if (!this.sessionId) {
      this.loading.set(false);
      this.errorMessage.set('Missing session id.');
      return;
    }
    void this.loadSession(this.sessionId);
  }

  ngOnDestroy(): void {
    if (!this.voiceLeftExplicitly && !this.isSolo()) {
      void this.voice.leave();
    }
  }

  unlockVoiceAudio(): void {
    this.voice.unlockRemoteAudio();
    this.cdr.markForCheck();
  }

  requestEndSession(): void {
    this.endError.set(null);
    this.confirmEnd.set(true);
    this.cdr.markForCheck();
  }

  cancelEndSession(): void {
    if (this.ending()) return;
    this.confirmEnd.set(false);
    this.endError.set(null);
    this.cdr.markForCheck();
  }

  async confirmEndSession(): Promise<void> {
    if (!this.sessionId || this.ending()) return;
    this.ending.set(true);
    this.endError.set(null);

    try {
      const updated = await this.sessions.updateStatus(this.sessionId, 'reviewing');
      this.session.set(updated);

      if (!this.isSolo()) {
        await this.voice.leave();
        this.voiceLeftExplicitly = true;
        await this.router.navigate(['/host']);
        return;
      }

      // Solo: no Daily voice teardown.
      this.voiceLeftExplicitly = true;
      if (!updated.player_id) {
        this.showShareAfterFinish.set(true);
        this.ending.set(false);
        this.confirmEnd.set(false);
        this.cdr.markForCheck();
        return;
      }
      await this.router.navigate(['/host']);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[host-live] end session failed', err);
      this.endError.set(message);
      this.ending.set(false);
      this.cdr.markForCheck();
    }
  }

  async copyReviewLink(): Promise<void> {
    const link = this.playerReviewLink();
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      this.copied.set(true);
      this.cdr.markForCheck();
      setTimeout(() => {
        this.copied.set(false);
        this.cdr.markForCheck();
      }, 2000);
    } catch {
      // Fallback: select input via user
    }
  }

  private async loadSession(sessionId: string): Promise<void> {
    this.loading.set(true);
    this.errorMessage.set(null);
    try {
      const session = await this.sessions.getSession(sessionId);
      if (!session) {
        this.errorMessage.set('Session not found, or you do not have access.');
        return;
      }
      this.session.set(session);
      if (session.status === 'completed' || session.status === 'reviewing') {
        this.errorMessage.set('This session has already ended.');
        return;
      }
      if (!session.video_url) {
        this.errorMessage.set('This session does not have an uploaded video yet.');
        return;
      }
      this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
      if (session.session_type !== 'solo_recording') {
        void this.joinVoice(sessionId);
      }
    } catch (err) {
      console.error('Failed to load host-live session', err);
      this.errorMessage.set('Could not load this session.');
    } finally {
      this.loading.set(false);
      this.cdr.markForCheck();
    }
  }

  private async joinVoice(sessionId: string): Promise<void> {
    this.voiceError.set(null);
    console.log('[voice:coach] host-live joinVoice', { sessionId, route: this.sessionId });
    try {
      const name = this.auth.profile()?.display_name || 'Coach';
      await this.voice.joinSessionVoice({ sessionId, userName: name, role: 'coach' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[voice:coach] join failed', err);
      this.voiceError.set(message);
      this.cdr.markForCheck();
    }
  }
}
