import {
  Component,
  OnInit,
  OnDestroy,
  ViewChild,
  ChangeDetectorRef,
  inject,
  signal,
  computed,
  effect,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { SessionsService } from '../sessions/sessions.service';
import {
  PresentParticipant,
  SessionSyncService,
} from '../sessions/session-sync.service';
import { SessionNotesService } from '../sessions/session-notes.service';
import { ExplanationsService } from '../sessions/explanations.service';
import { VoiceSessionService } from '../voice/voice-session.service';
import { VideoReviewComponent } from '../video-review.component';
import { AuthService } from '../auth/auth.service';
import { ReviewSession, SessionType } from '../sessions/session.model';
import {
  StreamFeedId,
  StreamReviewFeedService,
} from './stream-review-feed.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { SessionPresenceRosterComponent } from './session-presence-roster.component';
import { SessionEndSummary, formatSessionElapsed } from './session-timer';

@Component({
  selector: 'app-host-live',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    VideoReviewComponent,
    AppHeaderComponent,
    SessionPresenceRosterComponent,
  ],
  template: `
    <div
      class="host-live-shell"
      [class.is-stream-fill]="isLiveStreamShell() && !loading() && !errorMessage() && !sessionSummary()"
    >
      <app-header />
      <p class="session-mode-label">{{
        isTeamReview()
          ? 'TEAM REVIEW'
          : isStreamReview()
            ? 'STREAM REVIEW'
            : isSolo()
              ? 'SOLO RECORDING'
              : 'HOST LIVE'
      }}</p>

      @if (timerActive()) {
        <p class="session-timer" aria-live="polite">
          Session time · {{ formatElapsed(elapsedSec()) }}
        </p>
      }

      @if ((isTeamReview() || isStreamReview() || isClassicLive()) && presentOthers().length > 0) {
        <app-session-presence-roster
          [participants]="presentOthers()"
          ariaLabel="Connected students"
        />
      }

      @if (!loading() && !errorMessage() && !sessionSummary() && isTeamVodMode()) {
        <div class="host-share-bar" aria-label="Share session link">
          <label class="host-share-label" for="team-vod-share-link">Share Link</label>
          <div class="share-row host-share-row">
            <input
              id="team-vod-share-link"
              type="text"
              [value]="playerReviewLink()"
              readonly
            />
            <button type="button" class="btn-primary" (click)="copyReviewLink()">
              {{ copied() ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </div>
      }

      @if (loading()) {
        <p class="status-label">Loading session…</p>
      } @else if (errorMessage()) {
        <section class="state-panel hud-frame">
          <p class="state-title">Unable to open session</p>
          <p class="state-desc">{{ errorMessage() }}</p>
          <a routerLink="/host" class="btn-primary">Back to Host</a>
        </section>
      } @else if (sessionSummary(); as summary) {
        <section class="state-panel hud-frame summary-panel" role="dialog" aria-labelledby="summary-title">
          <p id="summary-title" class="state-title">Session summary</p>
          <p class="state-desc">
            This session lasted <strong>{{ formatElapsed(summary.durationSec) }}</strong>.
          </p>
          <ul class="summary-stats">
            <li>
              <span class="summary-label">Mistakes flagged</span>
              <strong class="summary-value">{{ summary.mistakes }}</strong>
            </li>
            <li>
              <span class="summary-label">Good plays</span>
              <strong class="summary-value">{{ summary.goodPlays }}</strong>
            </li>
            <li>
              <span class="summary-label">Questions</span>
              <strong class="summary-value">{{ summary.questions }}</strong>
            </li>
            <li>
              <span class="summary-label">Explanations</span>
              <strong class="summary-value">{{ summary.explanations }}</strong>
            </li>
          </ul>
          @if (endError()) {
            <p class="voice-error">{{ endError() }}</p>
          }
          <button type="button" class="btn-primary" (click)="dismissSummary()">Dismiss</button>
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
      } @else if (sessionId && (videoUrl || isLiveStreamShell())) {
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
        @if (isLiveStreamShell()) {
          <div class="stream-review-chrome">
            <div class="presence-row">
              <span
                class="status-dot"
                [class.is-online]="otherPartyOnline()"
                [class.is-inactive]="!otherPartyOnline()"
                aria-hidden="true"
              ></span>
              <span class="status-label">
                @if (isTeamStreamMode()) {
                  {{
                    otherPartyOnline()
                      ? 'Players online'
                      : 'Waiting for players…'
                  }}
                } @else {
                  {{
                    otherPartyOnline()
                      ? 'Student has joined'
                      : 'Waiting for student…'
                  }}
                }
              </span>
              @if (voice.enabled) {
                <button
                  type="button"
                  class="btn-secondary mic-toggle"
                  (click)="toggleVoiceMic()"
                  [disabled]="!voice.isJoined()"
                  [attr.aria-pressed]="!voice.micMuted()"
                >
                  {{
                    !voice.isJoined()
                      ? 'Voice…'
                      : voice.micMuted()
                        ? 'Mic muted'
                        : 'Mic live'
                  }}
                </button>
              }
              @if (voice.enabled && voice.supportsScreenShare) {
                <button
                  type="button"
                  class="btn-secondary share-toggle"
                  [class.is-live]="voice.isScreenSharing()"
                  (click)="toggleStreamScreenShare()"
                  [disabled]="!voice.isJoined()"
                >
                  {{
                    !voice.isJoined()
                      ? 'Voice…'
                      : voice.isScreenSharing()
                        ? 'Stop Sharing'
                        : 'Share My Screen'
                  }}
                </button>
              }
            </div>
            @if (voice.screenShareError(); as shareErr) {
              <p class="voice-error">{{ shareErr }}</p>
            }
            <div class="feed-switcher" role="tablist" aria-label="Screen feed">
              <button
                type="button"
                role="tab"
                class="feed-tab"
                [class.is-active]="streamSelectedFeed() === 'player'"
                [disabled]="!streamPlayerActive()"
                (click)="selectStreamFeed('player')"
                [attr.aria-selected]="streamSelectedFeed() === 'player'"
              >
                Player's Screen
              </button>
              <button
                type="button"
                role="tab"
                class="feed-tab"
                [class.is-active]="streamSelectedFeed() === 'coach'"
                [disabled]="!streamCoachActive()"
                (click)="selectStreamFeed('coach')"
                [attr.aria-selected]="streamSelectedFeed() === 'coach'"
              >
                Coach's Screen
              </button>
            </div>
          </div>
        }
        @if (isTeamVodMode() && voice.enabled) {
          <div class="stream-review-chrome">
            <button
              type="button"
              class="btn-secondary mic-toggle"
              (click)="toggleVoiceMic()"
              [disabled]="!voice.isJoined()"
              [attr.aria-pressed]="!voice.micMuted()"
            >
              {{
                !voice.isJoined()
                  ? 'Voice…'
                  : voice.micMuted()
                    ? 'Mic muted'
                    : 'Mic live'
              }}
            </button>
          </div>
        }
        <section
          class="live-player-block"
          [class.is-fill]="isLiveStreamShell()"
        >
          <app-video-review
            [videoUrl]="isLiveStreamShell() ? null : videoUrl"
            [mediaStream]="isLiveStreamShell() ? streamMainStream() : null"
            [liveStreamMode]="isLiveStreamShell() && !!streamMainStream()"
            [hideBuiltInScreenShare]="isLiveStreamShell()"
            [syncSessionId]="sessionId"
            [externalSync]="isTeamVodMode() || isLiveStreamShell() || isClassicLive()"
            [coachId]="session()?.coach_id ?? null"
            [playerId]="session()?.player_id ?? null"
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
  @ViewChild(VideoReviewComponent) videoReview?: VideoReviewComponent;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly sessionSync = inject(SessionSyncService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly explanations = inject(ExplanationsService);
  private readonly streamFeed = inject(StreamReviewFeedService);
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
  readonly otherPartyOnline = signal(false);
  readonly elapsedSec = signal(0);
  readonly timerActive = signal(false);
  readonly sessionSummary = signal<SessionEndSummary | null>(null);
  /** Full presence roster (coach + players); UI shows others only. */
  readonly presentRoster = signal<PresentParticipant[]>([]);
  videoUrl: SafeResourceUrl | null = null;

  /** Coach UI: connected players only (not self). */
  readonly presentOthers = computed(() =>
    this.presentRoster().filter((p) => p.role === 'player' && !!p.userId)
  );

  private timerStartedAt: number | null = null;
  private timerInterval: ReturnType<typeof setInterval> | null = null;
  /** After summary dismiss: show share panel instead of navigating (solo, no player). */
  private pendingShareAfterSummary = false;

  /** Start the wall-clock when Daily voice connects (or solo session opens). */
  private readonly watchVoiceTimer = effect(() => {
    if (this.voice.isJoined()) {
      this.ensureSessionTimer();
    }
  });

  readonly isSolo = computed(
    () => (this.session()?.session_type ?? null) === ('solo_recording' satisfies SessionType)
  );

  readonly isStreamReview = computed(
    () => (this.session()?.session_type ?? null) === ('stream_review' satisfies SessionType)
  );

  /** Classic Live VOD session (coach + player). */
  readonly isClassicLive = computed(
    () => (this.session()?.session_type ?? null) === ('live' satisfies SessionType)
  );

  readonly isTeamReview = computed(
    () => (this.session()?.session_type ?? null) === ('team_review' satisfies SessionType)
  );

  /** Team Path B — live screen share, no VOD (same shell as Stream Review). */
  readonly isTeamStreamMode = computed(
    () => this.isTeamReview() && !this.session()?.video_url
  );

  /** Team Path A — uploaded VOD with multi-player sync. */
  readonly isTeamVodMode = computed(
    () => this.isTeamReview() && !!this.session()?.video_url
  );

  /**
   * Stream Review + Team Review stream option share the same host chrome
   * (VideoReview, dual share, feed switcher).
   */
  readonly isLiveStreamShell = computed(
    () => this.isStreamReview() || this.isTeamStreamMode()
  );

  readonly streamSelectedFeed = this.streamFeed.selectedFeed;
  readonly streamCoachActive = computed(() => this.voice.isRoleSharing('coach'));
  readonly streamPlayerActive = computed(() => this.voice.isRoleSharing('player'));
  readonly streamMainStream = computed(() => {
    if (!this.isLiveStreamShell()) return null;
    const selected = this.streamSelectedFeed();
    if (!selected) return null;
    return this.voice.screenStreamForRole(selected);
  });

  private prevStreamCoachActive = false;
  private prevStreamPlayerActive = false;

  /** Auto-select / clear main feed when either side starts or stops sharing. */
  private readonly watchStreamFeedLifecycle = effect(() => {
    if (!this.isLiveStreamShell()) return;
    const coachActive = this.streamCoachActive();
    const playerActive = this.streamPlayerActive();

    untracked(() => {
      if (coachActive && !this.prevStreamCoachActive) {
        this.streamFeed.onShareStarted('coach', this.sessionSync);
      } else if (!coachActive && this.prevStreamCoachActive) {
        this.streamFeed.onShareStopped('coach', playerActive, this.sessionSync);
      }

      if (playerActive && !this.prevStreamPlayerActive) {
        this.streamFeed.onShareStarted('player', this.sessionSync);
      } else if (!playerActive && this.prevStreamPlayerActive) {
        this.streamFeed.onShareStopped('player', coachActive, this.sessionSync);
      }

      this.prevStreamCoachActive = coachActive;
      this.prevStreamPlayerActive = playerActive;
      this.cdr.markForCheck();
    });
  });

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
    this.stopSessionTimer();
    this.streamFeed.reset();
    void this.sessionSync.leave();
    if (!this.voiceLeftExplicitly && !this.isSolo()) {
      void this.voice.leave();
    }
  }

  selectStreamFeed(feed: StreamFeedId): void {
    if (!this.isLiveStreamShell()) return;
    if (feed === 'coach' && !this.streamCoachActive()) return;
    if (feed === 'player' && !this.streamPlayerActive()) return;
    this.streamFeed.chooseFeed(feed, this.sessionSync);
    this.cdr.markForCheck();
  }

  toggleStreamScreenShare(): void {
    if (!this.isLiveStreamShell()) return;
    if (!this.voice.enabled || !this.voice.isJoined()) return;
    if (this.voice.isScreenSharing()) {
      this.voice.stopScreenShare();
    } else {
      this.voice.startScreenShare();
    }
    this.cdr.markForCheck();
  }

  formatElapsed(totalSeconds: number): string {
    return formatSessionElapsed(totalSeconds);
  }

  unlockVoiceAudio(): void {
    this.voice.unlockRemoteAudio();
    this.cdr.markForCheck();
  }

  toggleVoiceMic(): void {
    if (!this.voice.enabled || !this.voice.isJoined()) return;
    this.voice.toggleLocalAudio();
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
      const summary = await this.buildSessionSummary(this.sessionId);
      await this.sessions.saveCoachingDuration(this.sessionId, summary.durationSec);
      const updated = await this.sessions.updateStatus(this.sessionId, 'reviewing');
      this.session.set(updated);

      if (!this.isSolo()) {
        await this.sessionSync.leave();
        await this.voice.leave();
        this.voiceLeftExplicitly = true;
      } else {
        this.voiceLeftExplicitly = true;
        this.pendingShareAfterSummary = !updated.player_id;
        if (this.sessions.lastSoloNotifyError) {
          this.endError.set(
            'Recording finished, but notifying the player failed. Ask them to refresh or open Workspace.'
          );
          this.sessions.lastSoloNotifyError = null;
        }
      }

      this.stopSessionTimer();
      this.sessionSummary.set(summary);
      this.ending.set(false);
      this.confirmEnd.set(false);
      this.cdr.markForCheck();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[host-live] end session failed', err);
      this.endError.set(message);
      this.ending.set(false);
      this.cdr.markForCheck();
    }
  }

  async dismissSummary(): Promise<void> {
    this.sessionSummary.set(null);
    if (this.pendingShareAfterSummary) {
      this.pendingShareAfterSummary = false;
      this.showShareAfterFinish.set(true);
      this.cdr.markForCheck();
      return;
    }
    await this.router.navigate(['/host']);
  }

  private async buildSessionSummary(sessionId: string): Promise<SessionEndSummary> {
    const durationSec = this.elapsedSec();
    let mistakes = 0;
    let goodPlays = 0;
    let questions = 0;
    let explanations = 0;

    try {
      const [notes, explRows] = await Promise.all([
        this.sessionNotes.listForSession(sessionId),
        this.explanations.listForSession(sessionId),
      ]);
      for (const note of notes) {
        if (note.category === 'mistake') mistakes += 1;
        else if (note.category === 'good_play') goodPlays += 1;
        else if (note.category === 'question') questions += 1;
      }
      explanations = explRows.length;
    } catch (err) {
      console.warn('[host-live] summary counts failed', err);
    }

    return { durationSec, mistakes, goodPlays, questions, explanations };
  }

  private ensureSessionTimer(): void {
    if (this.timerStartedAt != null) return;
    this.timerStartedAt = Date.now();
    this.elapsedSec.set(0);
    this.timerActive.set(true);
    this.timerInterval = setInterval(() => {
      if (this.timerStartedAt == null) return;
      this.elapsedSec.set(Math.floor((Date.now() - this.timerStartedAt) / 1000));
      this.cdr.markForCheck();
    }, 1000);
    this.cdr.markForCheck();
  }

  private stopSessionTimer(): void {
    if (this.timerInterval != null) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.timerActive.set(false);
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

      if (session.session_type === 'stream_review') {
        // Reuse the Live Session host-live room (video-review). Presence shows student icon.
        if (session.video_url) {
          this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
        }
        void this.joinStreamPresence(sessionId);
        void this.joinVoice(sessionId);
        return;
      }

      if (session.session_type === 'team_review') {
        if (!session.video_url) {
          // Stream option — same VideoReview + dual-share shell as stream_review.
          void this.joinStreamPresence(sessionId);
          void this.joinVoice(sessionId);
          return;
        }
        // Path A: VOD + host-owned channel (externalSync) for multi-player presence.
        this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
        void this.joinStreamPresence(sessionId);
        void this.joinVoice(sessionId);
        return;
      }

      if (!session.video_url) {
        this.errorMessage.set('This session does not have an uploaded video yet.');
        return;
      }
      this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
      if (session.session_type === 'solo_recording') {
        // Solo has no Daily mic — start the clock when the recording room opens.
        this.ensureSessionTimer();
      } else {
        // Classic live: presence roster + voice (same channel pattern as stream/team).
        void this.joinStreamPresence(sessionId);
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

  private async joinStreamPresence(sessionId: string): Promise<void> {
    const coach = this.auth.user();
    try {
      await this.sessionSync.joinHostLobby(sessionId, {
        onPlayerPresence: (online) => {
          this.otherPartyOnline.set(online);
          this.cdr.markForCheck();
        },
        onRosterSync: (roster) => {
          this.presentRoster.set(roster);
          this.cdr.markForCheck();
        },
        onEvent: (event) => {
          if (event.type === 'feed_select') {
            this.streamFeed.applyRemoteSelect(event.feed);
            this.cdr.markForCheck();
            return;
          }
          this.videoReview?.applyRemoteSync(event);
        },
        coach: {
          role: 'coach',
          userId: coach?.id,
          displayName: this.auth.profile()?.display_name ?? 'Coach',
        },
      });
    } catch (err) {
      console.error('[host-live] failed to join stream presence', err);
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
