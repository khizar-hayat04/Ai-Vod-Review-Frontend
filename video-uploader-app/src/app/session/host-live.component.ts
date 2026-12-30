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
import { FormsModule } from '@angular/forms';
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
import { errorMessage } from '../supabase/supabase-error';
import { ReviewSession, SessionType } from '../sessions/session.model';
import {
  StreamFeedId,
  StreamReviewFeedService,
} from './stream-review-feed.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { SessionPresenceRosterComponent } from './session-presence-roster.component';
import { ConnectedStudentsInviteComponent } from './connected-students-invite.component';
import { SessionEndSummary, formatSessionElapsed } from './session-timer';
import { SoloNarrationService } from './solo-narration.service';
import { SoloReviewStateService } from './solo-review-state.service';

@Component({
  selector: 'app-host-live',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterLink,
    VideoReviewComponent,
    AppHeaderComponent,
    SessionPresenceRosterComponent,
    ConnectedStudentsInviteComponent,
  ],
  template: `
    <div
      class="host-live-shell"
      [class.is-history-review]="isHistoryReview"
      [class.is-stream-fill]="isLiveStreamShell() && !loading() && !errorMessage() && !sessionSummary()"
    >
      <app-header />
      <div class="session-top-header-row">
        <div class="session-title-wrap">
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
            <span class="session-timer" aria-live="polite">
              Session · {{ formatElapsed(elapsedSec()) }}
            </span>
          }
        </div>

        @if (!loading() && !errorMessage() && !sessionSummary() && sessionId) {
          <div class="session-action-group" role="group" aria-label="Session control actions">
            <button
              type="button"
              class="session-hdr-btn btn-cancel"
              (click)="isSolo() ? requestCancelSession() : null"
              [disabled]="ending() || canceling() || !isSolo()"
              [attr.title]="!isSolo() ? 'Cancel not supported for live multi-participant calls' : 'Cancel session & discard recording'"
              aria-label="Cancel session"
            >
              <svg class="session-action-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
            @if (isSolo() && session()?.review_state?.pauseUsed) {
              <span class="session-pause-used" role="status">One-time pause used</span>
            } @else {
              <button
                type="button"
                class="session-hdr-btn btn-cancel"
                [class.is-paused]="isSolo() && soloNarration.isPaused()"
                (click)="isSolo() ? togglePauseSoloSession() : null"
                [disabled]="ending() || canceling() || !isSolo()"
                [attr.title]="!isSolo() ? 'Pause not supported for live multi-participant calls' : 'Pause this recorded session once'"
                aria-label="Pause session"
              >
                <svg class="session-action-icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M8 5v14M16 5v14" />
                </svg>
              </button>
            }
            <button
              type="button"
              class="session-hdr-btn btn-primary"
              (click)="requestEndSession()"
              [disabled]="ending() || canceling()"
              title="Finish session and save for review"
              aria-label="Finish session"
            >
              <svg class="session-action-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            </button>
          </div>
        }
      </div>

      @if (isTeamReview() && !loading() && !errorMessage() && !sessionSummary()) {
        <div class="team-review-header-row" aria-label="Team review actions">
          <button type="button" class="btn-primary team-review-action" (click)="notifyTeam()" [disabled]="notifying() || notified()">
            {{ notifying() ? 'Notifying…' : notified() ? 'Team Notified' : 'Notify the Team' }}
          </button>
          <div class="invite-link-wrap">
            <button
              type="button"
              class="invite-link-btn team-review-action"
              (click)="copyReviewLink()"
              [attr.aria-label]="copied() ? 'Session link copied' : 'Copy invite link'"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                <path d="M10 13a5 5 0 0 0 7.54.54l1.92-1.92a5 5 0 0 0-7.07-7.07L10.5 6.5" stroke-linecap="round" />
                <path d="M14 11a5 5 0 0 0-7.54-.54L4.54 12.38a5 5 0 0 0 7.07 7.07L13.5 17.5" stroke-linecap="round" />
              </svg>
              {{ copied() ? 'Link Copied' : 'Invite Link' }}
            </button>
          </div>
          @if (historyActionError()) { <p class="voice-error">{{ historyActionError() }}</p> }
        </div>
      }

      @if (isTeamReview() && !loading() && !errorMessage() && !sessionSummary()) {
        <div class="team-session-tools">
          @if (presentOthers().length > 0) {
            <app-session-presence-roster
              [participants]="presentOthers()"
              ariaLabel="Connected students"
              [interactive]="true"
              [mutedUserIds]="voice.forceMutedUserIds()"
              [permissionsByUserId]="playerPermissions()"
              (kickPlayer)="onKickPlayer($event)"
              (mutePlayer)="onMutePlayer($event)"
              (toggleCanDraw)="onToggleCanDraw($event)"
              (toggleCanStream)="onToggleCanStream($event)"
            />
          }
          @if (moderationError() && !kickConfirm()) {
            <p class="voice-error">{{ moderationError() }}</p>
          }
        </div>
      } @else if ((isStreamReview() || isClassicLive()) && presentOthers().length > 0) {
        <app-session-presence-roster
          [participants]="presentOthers()"
          ariaLabel="Connected students"
        />
      }

      @if (loading()) {
        <p class="status-label">Loading session…</p>
      } @else if (errorMessage()) {
        <section class="state-panel hud-frame">
          <p class="state-title">Unable to open session</p>
          <p class="state-desc">{{ errorMessage() }}</p>
          <a
            [routerLink]="sessionExpired() ? ['/workspace/sessions'] : ['/host']"
            class="btn-primary"
          >
            {{ sessionExpired() ? 'Back to Sessions' : 'Back to Host' }}
          </a>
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
          <div class="confirm-actions">
            @if (isSolo()) {
              <button type="button" class="btn-end" (click)="openSoloSessionEditor()">Edit</button>
              <button type="button" class="btn-primary" (click)="openShareLinkModal()">Share Link</button>
            } @else {
              <button type="button" class="btn-primary" (click)="dismissSummary()">Dismiss</button>
            }
          </div>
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
          <div class="confirm-actions">
            @if (isSolo()) {
              <button type="button" class="btn-end" (click)="openSoloSessionEditor()">Edit</button>
            }
            <a routerLink="/host" class="btn-secondary">Back to Host</a>
          </div>
        </section>
      } @else if (sessionId && (videoUrl || session()?.youtube_video_id || isLiveStreamShell())) {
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
              @for (share of activeStreamers(); track share.userId) {
                <button
                  type="button"
                  role="tab"
                  class="feed-tab"
                  [class.is-active]="streamSelectedFeed() === share.userId"
                  (click)="selectStreamFeed(share.userId)"
                  [attr.aria-selected]="streamSelectedFeed() === share.userId"
                >
                  {{ share.displayName }}
                </button>
              }
            </div>
          </div>
        }
        @if (isLiveStreamShell() && nowWatchingLabel(); as watching) {
          <p class="now-watching" aria-live="polite">{{ watching }}</p>
        }
        <section
          class="live-player-block"
          [class.is-fill]="isLiveStreamShell()"
        >
          <app-video-review
            [videoUrl]="isLiveStreamShell() ? null : videoUrl"
            [youtubeVideoId]="isLiveStreamShell() ? null : session()?.youtube_video_id ?? null"
            [mediaStream]="isLiveStreamShell() ? streamMainStream() : null"
            [liveStreamMode]="isLiveStreamShell() && !!streamMainStream()"
            [hideBuiltInScreenShare]="isLiveStreamShell()"
            [syncSessionId]="sessionId"
            [externalSync]="isTeamVodMode() || isLiveStreamShell() || isClassicLive()"
            [coachId]="session()?.coach_id ?? null"
            [playerId]="session()?.player_id ?? null"
            [disableExplanationRecording]="isSolo()"
            [soloRecording]="isSolo()"
            [sessionClock]="sessionElapsedSeconds"
            [teamReview]="isTeamReview()"
            [attributionPlayers]="presentOthers()"
          ></app-video-review>
        </section>

        <footer class="session-end-bar">
          @if (kickConfirm(); as target) {
            <div class="confirm-end hud-frame" role="alertdialog" aria-labelledby="kick-confirm-title">
              <p id="kick-confirm-title" class="confirm-title">
                Remove {{ target.displayName }} from this session?
              </p>
              <p class="confirm-desc">
                They'll be ejected from voice and won't be able to stay in this Team Review without rejoining.
              </p>
              @if (moderationError()) {
                <p class="voice-error">{{ moderationError() }}</p>
              }
              <div class="confirm-actions">
                <button
                  type="button"
                  class="btn-end"
                  (click)="confirmKickPlayer()"
                  [disabled]="kickBusy()"
                >
                  {{ kickBusy() ? 'Removing…' : 'Yes, remove' }}
                </button>
                <button
                  type="button"
                  class="btn-cancel"
                  (click)="cancelKickPlayer()"
                  [disabled]="kickBusy()"
                >
                  Cancel
                </button>
              </div>
            </div>
          }
        </footer>
      }

      @if (showShareLinkModal()) {
        <div class="modal-backdrop session-confirm-overlay" role="presentation" (click)="closeShareLinkModal()">
          <section
            class="session-confirm-dialog hud-frame share-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="share-link-title"
            (click)="$event.stopPropagation()"
          >
            <p id="share-link-title" class="confirm-title">Share with your student</p>
            <p class="confirm-desc">
              Your review is ready. Share this link with your student so they can watch it and follow along with your explanations.
            </p>
            <div class="share-row">
              <input type="text" [value]="playerReviewLink()" readonly aria-label="Review link" />
              <button type="button" class="btn-primary" (click)="copyReviewLink()">
                {{ copied() ? 'Copied' : 'Copy link' }}
              </button>
            </div>
            @if (sessionId) {
              <app-connected-students-invite
                [sessionId]="sessionId"
                [sessionType]="'recorded'"
              />
            }
            <div class="confirm-actions">
              <button type="button" class="btn-end" (click)="closeShareLinkModal()">Close</button>
              <button type="button" class="btn-primary" (click)="dismissSummary(true)">Dismiss</button>
            </div>
          </section>
        </div>
      }

      <!-- Pause Session confirmation modal -->
      @if (confirmPause()) {
        <div class="modal-backdrop session-confirm-overlay" role="presentation">
          <div
            class="session-confirm-dialog hud-frame"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="pause-confirm-title"
            (click)="$event.stopPropagation()"
          >
            <p id="pause-confirm-title" class="confirm-title">SESSION IS PAUSED</p>
            <p class="confirm-desc">
              Resume when ready, or save Part 1 to continue later from your Sessions page.
            </p>
            @if (pauseError()) {
              <p class="voice-error" role="alert">{{ pauseError() }}</p>
            }
            <div class="confirm-actions single-tier">
              <button
                type="button"
                class="btn-primary"
                (click)="saveAndContinueLater()"
                [disabled]="pauseSaving()"
              >
                {{ pauseSaving() ? 'Saving…' : 'Save and Continue Later' }}
              </button>
              <button
                type="button"
                class="btn-secondary"
                (click)="resumeSession()"
                [disabled]="pauseSaving()"
              >
                Resume Session
              </button>
            </div>
          </div>
        </div>
      }

      <!-- Cancel Session confirmation modal -->
      @if (confirmCancel()) {
        <div class="modal-backdrop session-confirm-overlay" role="presentation" (click)="cancelConfirmCancel()">
          <div
            class="session-confirm-dialog hud-frame"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="cancel-confirm-title"
            (click)="$event.stopPropagation()"
          >
            <p id="cancel-confirm-title" class="confirm-title">Cancel this session and delete everything?</p>
            <p class="confirm-desc">This permanently deletes the recording and can't be undone.</p>
            @if (endError()) {
              <p class="voice-error">{{ endError() }}</p>
            }
            <div class="confirm-actions">
              <button
                type="button"
                class="btn-end"
                (click)="confirmCancelSession()"
                [disabled]="canceling()"
              >
                {{ canceling() ? 'Canceling…' : 'Yes, cancel session' }}
              </button>
              <button
                type="button"
                class="btn-cancel"
                (click)="cancelConfirmCancel()"
                [disabled]="canceling()"
              >
                Go back
              </button>
            </div>
          </div>
        </div>
      }

      <!-- Finish Session confirmation modal -->
      @if (confirmEnd()) {
        <div class="modal-backdrop session-confirm-overlay" role="presentation" (click)="cancelEndSession()">
          <div
            class="session-confirm-dialog hud-frame"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="end-confirm-title"
            (click)="$event.stopPropagation()"
          >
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
                Go back
              </button>
            </div>
          </div>
        </div>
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
  protected readonly soloNarration = inject(SoloNarrationService);
  private readonly soloReview = inject(SoloReviewStateService);
  private readonly auth = inject(AuthService);
  readonly voice = inject(VoiceSessionService);

  readonly sessionId = this.route.snapshot.paramMap.get('sessionId');
  readonly isHistoryReview = this.route.snapshot.queryParamMap.get('history') === '1';
  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly soloNarrationVideoUrl = computed(() => {
    const url = this.session()?.narration_video_url ?? this.session()?.video_url;
    if (!url) return null;
    return this.sanitizer.bypassSecurityTrustResourceUrl(url);
  });
  readonly voiceError = signal<string | null>(null);
  readonly confirmPause = signal(false);
  readonly pauseSaving = signal(false);
  readonly pauseError = signal<string | null>(null);
  readonly confirmEnd = signal(false);
  readonly confirmCancel = signal(false);
  readonly ending = signal(false);
  readonly canceling = signal(false);
  readonly endError = signal<string | null>(null);
  readonly session = signal<ReviewSession | null>(null);
  readonly showShareAfterFinish = signal(false);
  readonly showShareLinkModal = signal(false);
  readonly copied = signal(false);
  readonly notifying = signal(false);
  readonly notified = signal(false);
  readonly historyActionError = signal<string | null>(null);
  readonly otherPartyOnline = signal(false);
  readonly playerPermissions = signal<
    Record<string, { canStream: boolean; canDraw: boolean }>
  >({});
  readonly kickConfirm = signal<PresentParticipant | null>(null);
  readonly kickBusy = signal(false);
  readonly moderationError = signal<string | null>(null);
  readonly elapsedSec = signal(0);
  private readonly beforeUnloadSuppressed = signal(false);
  /** Live Session-timer seconds. Frozen while Pause Session is active. */
  readonly sessionElapsedSeconds = (): number => {
    const startedAt = this.timerStartedAt;
    if (startedAt == null) return this.elapsedSec();
    return Math.max(0, (Date.now() - startedAt) / 1000);
  };
  readonly timerActive = signal(false);
  readonly sessionSummary = signal<SessionEndSummary | null>(null);
  readonly sessionExpired = signal(false);
  readonly editDraft = signal<NonNullable<ReviewSession['edit_draft']>>({
    skip_ranges: [],
    text_overlays: [],
    photo_overlays: [],
  });
  readonly editUndoStack = signal<NonNullable<ReviewSession['edit_draft']>[]>([]);
  readonly editRedoStack = signal<NonNullable<ReviewSession['edit_draft']>[]>([]);
  readonly showEditor = signal(false);
  readonly confirmSaveEdits = signal(false);
  readonly editBusy = signal(false);
  readonly editError = signal<string | null>(null);
  readonly editorPlaying = signal(false);
  readonly editorCurrentTimeMs = signal(0);
  readonly editorDurationMs = signal(0);
  /** Full presence roster (coach + players); UI shows others only. */
  readonly presentRoster = signal<PresentParticipant[]>([]);
  videoUrl: SafeResourceUrl | null = null;

  /** Coach UI: connected players only (not self). */
  readonly presentOthers = computed(() =>
    this.presentRoster().filter((p) => p.role === 'player' && !!p.userId)
  );

  private timerStartedAt: number | null = null;
  private timerInterval: ReturnType<typeof setInterval> | null = null;
  private pauseModalPlayback: {
    wasPlaying: boolean;
    currentTime: number;
    playbackRate: number;
  } | null = null;
  /** After summary dismiss: show share panel instead of navigating (solo, no player). */
  private pendingShareAfterSummary = false;
  private beforeUnloadWarningActive = false;
  private readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
    event.preventDefault();
    event.returnValue = '';
  };

  private readonly guardBeforeUnload = effect(() => {
    const shouldWarn =
      !this.beforeUnloadSuppressed() &&
      this.isSolo() &&
      (this.soloNarration.isRecording() ||
        this.soloNarration.isPaused() ||
        (this.session()?.review_state?.sessionPaused ?? false) ||
        this.pauseSaving() ||
        this.ending() ||
        this.canceling());
    untracked(() => this.setBeforeUnloadWarning(shouldWarn));
  });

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
    () => this.isTeamReview() && !this.session()?.video_url && !this.session()?.youtube_video_id
  );

  /** Team Path A — uploaded VOD with multi-player sync. */
  readonly isTeamVodMode = computed(
    () => this.isTeamReview() && (!!this.session()?.video_url || !!this.session()?.youtube_video_id)
  );

  /**
   * Stream Review + Team Review stream option share the same host chrome
   * (VideoReview, dual share, feed switcher).
   */
  readonly isLiveStreamShell = computed(
    () => this.isStreamReview() || this.isTeamStreamMode()
  );

  readonly streamSelectedFeed = this.streamFeed.selectedFeed;
  readonly activeStreamers = computed(() => this.voice.activeScreenShares());
  readonly streamMainStream = computed(() => {
    if (!this.isLiveStreamShell()) return null;
    const selected = this.streamSelectedFeed();
    if (!selected) return null;
    return this.voice.screenStreamForUser(selected);
  });
  readonly nowWatchingLabel = computed(() => {
    if (!this.isLiveStreamShell()) return null;
    const selected = this.streamSelectedFeed();
    if (!selected) return null;
    const share = this.activeStreamers().find((s) => s.userId === selected);
    if (!share) return null;
    const connected = this.presentRoster().length;
    const presenterPresent = this.presentRoster().some((p) => p.userId === selected);
    const viewers = Math.max(0, connected - (presenterPresent ? 1 : 0));
    return `Now Watching: ${share.displayName}'s Stream · ${viewers} watching`;
  });

  private prevActiveShareIds = new Set<string>();

  /** Auto-select / clear main feed when sharers start or stop. */
  private readonly watchStreamFeedLifecycle = effect(() => {
    if (!this.isLiveStreamShell()) return;
    const shares = this.activeStreamers();
    const ids = new Set(shares.map((s) => s.userId));

    untracked(() => {
      for (const id of ids) {
        if (!this.prevActiveShareIds.has(id)) {
          this.streamFeed.onShareStarted(id, this.sessionSync);
        }
      }
      for (const id of this.prevActiveShareIds) {
        if (!ids.has(id)) {
          this.streamFeed.onShareStopped(id, [...ids], this.sessionSync);
        }
      }
      this.prevActiveShareIds = ids;
      this.cdr.markForCheck();
    });
  });

  /** Keep Daily screenVideo send permission aligned with DB can_stream flags. */
  private readonly syncDailyScreenPermissions = effect(() => {
    if (!this.isTeamReview() || !this.voice.isJoined()) return;
    const perms = this.playerPermissions();
    const players = this.presentOthers();
    untracked(() => {
      for (const player of players) {
        this.voice.setRemoteScreenSendAllowed(
          player.userId,
          !!perms[player.userId]?.canStream
        );
      }
    });
  });

  readonly playerReviewLink = computed(() => {
    if (!this.sessionId) return '';
    return this.sessions.playerReviewLink(this.sessionId);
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
    this.setBeforeUnloadWarning(false);
    if (this.isSolo() && this.sessionId && !this.ending()) {
      this.soloReview.noteDuration(this.sessionId, this.sessionElapsedSeconds());
      void this.soloReview.flush();
    }
    this.stopSessionTimer();
    if (this.isSolo() && !this.ending()) this.soloNarration.stopWithoutUpload();
    this.streamFeed.reset();
    void this.sessionSync.leave();
    if (!this.voiceLeftExplicitly && !this.isSolo()) {
      void this.voice.leave();
    }
  }

  selectStreamFeed(feed: StreamFeedId): void {
    if (!this.isLiveStreamShell()) return;
    if (!this.voice.isUserSharing(feed)) return;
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
    this.videoReview?.stopSoloScreenSharing();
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
      if (this.isSolo()) {
        await this.videoReview?.finalizeSoloNarration(this.sessionId);
        await this.soloReview.finish(this.sessionId, summary.durationSec);
      }
      await this.sessions.saveCoachingDuration(this.sessionId, summary.durationSec);
      const updated = await this.sessions.updateStatus(this.sessionId, 'reviewing');
      this.session.set(updated);
      this.suppressBeforeUnloadWarning();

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

  openShareLinkModal(): void {
    this.showShareLinkModal.set(true);
    this.cdr.markForCheck();
  }

  closeShareLinkModal(): void {
    this.showShareLinkModal.set(false);
    this.cdr.markForCheck();
  }

  async dismissSummary(navigateToWorkspace = false): Promise<void> {
    this.sessionSummary.set(null);
    this.showShareLinkModal.set(false);
    if (this.pendingShareAfterSummary) {
      this.pendingShareAfterSummary = false;
      if (navigateToWorkspace) {
        await this.router.navigate(['/workspace/sessions']);
        return;
      }
      this.showShareAfterFinish.set(true);
      this.cdr.markForCheck();
      return;
    }
    await this.router.navigate(navigateToWorkspace ? ['/workspace/sessions'] : ['/host']);
  }

  requestCancelSession(): void {
    if (!this.isSolo() || this.ending() || this.canceling()) return;
    this.videoReview?.stopSoloScreenSharing();
    this.endError.set(null);
    this.confirmCancel.set(true);
    this.cdr.markForCheck();
  }

  private normalizeEditDraft(
    draft: ReviewSession['edit_draft'] | null | undefined
  ): NonNullable<ReviewSession['edit_draft']> {
    return {
      skip_ranges: draft?.skip_ranges ?? [],
      text_overlays: draft?.text_overlays ?? [],
      photo_overlays: draft?.photo_overlays ?? [],
    };
  }

  openSoloSessionEditor(): void {
    if (!this.isSolo() || !this.sessionId) return;
    void this.router.navigate(['/session', this.sessionId, 'editor']);
  }

  closeSoloSessionEditor(): void {
    this.showEditor.set(false);
    this.confirmSaveEdits.set(false);
    this.editError.set(null);
    this.cdr.markForCheck();
  }

  private pushEditDraftHistory(): void {
    const current = this.editDraft();
    const snapshot = JSON.parse(JSON.stringify(current)) as NonNullable<ReviewSession['edit_draft']>;
    const stack = this.editUndoStack();
    if (stack.length > 0 && JSON.stringify(stack[stack.length - 1]) === JSON.stringify(snapshot)) return;
    this.editUndoStack.set([...stack, snapshot]);
    this.editRedoStack.set([]);
  }

  canUndoEdit(): boolean {
    return this.editUndoStack().length > 0;
  }

  canRedoEdit(): boolean {
    return this.editRedoStack().length > 0;
  }

  undoEditDraft(): void {
    const history = this.editUndoStack();
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    this.editRedoStack.set([
      ...this.editRedoStack(),
      JSON.parse(JSON.stringify(this.editDraft())) as NonNullable<ReviewSession['edit_draft']>,
    ]);
    this.editDraft.set(JSON.parse(JSON.stringify(previous)) as NonNullable<ReviewSession['edit_draft']>);
    this.editUndoStack.set(history.slice(0, -1));
    this.cdr.markForCheck();
  }

  redoEditDraft(): void {
    const future = this.editRedoStack();
    if (future.length === 0) return;
    const next = future[future.length - 1];
    this.editUndoStack.set([
      ...this.editUndoStack(),
      JSON.parse(JSON.stringify(this.editDraft())) as NonNullable<ReviewSession['edit_draft']>,
    ]);
    this.editDraft.set(JSON.parse(JSON.stringify(next)) as NonNullable<ReviewSession['edit_draft']>);
    this.editRedoStack.set(future.slice(0, -1));
    this.cdr.markForCheck();
  }

  toggleEditorPlayPause(): void {
    const video = this.videoReview?.getVideoElement();
    if (!video) return;
    if (video.paused) {
      void video.play();
      this.editorPlaying.set(true);
    } else {
      video.pause();
      this.editorPlaying.set(false);
    }
    this.editorCurrentTimeMs.set(Math.round((video.currentTime ?? 0) * 1000));
    this.editorDurationMs.set(Math.round((video.duration || 0) * 1000));
    this.cdr.markForCheck();
  }

  requestSaveSessionEdits(): void {
    if (!this.isSolo() || !this.sessionId) return;
    this.confirmSaveEdits.set(true);
    this.editError.set(null);
    this.cdr.markForCheck();
  }

  cancelSaveEdits(): void {
    this.confirmSaveEdits.set(false);
    this.editError.set(null);
    this.cdr.markForCheck();
  }

  async confirmSaveSessionEdits(): Promise<void> {
    if (!this.sessionId || this.editBusy()) return;
    this.editBusy.set(true);
    this.editError.set(null);
    try {
      await this.sessions.publishSessionEdits(this.sessionId, this.editDraft());
      const session = await this.sessions.getSession(this.sessionId);
      this.session.set(session);
      this.showEditor.set(false);
      this.confirmSaveEdits.set(false);
    } catch (err) {
      console.error('[host-live] save session edits failed', err);
      this.editError.set(errorMessage(err, 'Failed to save edits.'));
    } finally {
      this.editBusy.set(false);
      this.cdr.markForCheck();
    }
  }

  markCurrentSkipRange(): void {
    const currentMs = this.editorCurrentTimeMs() || Math.round((this.videoReview?.getVideoElement()?.currentTime ?? 0) * 1000);
    const draft = this.editDraft();
    const nextRange: [number, number] = [Math.max(0, currentMs), Math.max(Math.max(0, currentMs) + 3000, currentMs + 1000)];
    this.pushEditDraftHistory();
    this.editDraft.set({ ...draft, skip_ranges: [...draft.skip_ranges, nextRange] });
    this.cdr.markForCheck();
  }

  removeSkipRange(index: number): void {
    const draft = this.editDraft();
    this.pushEditDraftHistory();
    this.editDraft.set({ ...draft, skip_ranges: draft.skip_ranges.filter((_, i) => i !== index) });
    this.cdr.markForCheck();
  }

  addTextOverlay(): void {
    const base = this.editDraft();
    const currentMs = this.editorCurrentTimeMs() || Math.round((this.videoReview?.getVideoElement()?.currentTime ?? 0) * 1000);
    this.pushEditDraftHistory();
    this.editDraft.set({
      ...base,
      text_overlays: [
        ...base.text_overlays,
        {
          id: `overlay-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}-${Math.random()}`,
          text: 'New text',
          start_ms: currentMs,
          end_ms: Math.max(currentMs + 3000, currentMs + 1000),
          x_pct: 50,
          y_pct: 50,
        },
      ],
    });
    this.cdr.markForCheck();
  }

  deleteTextOverlay(id: string): void {
    const draft = this.editDraft();
    this.pushEditDraftHistory();
    this.editDraft.set({ ...draft, text_overlays: draft.text_overlays.filter((overlay) => overlay.id !== id) });
    this.cdr.markForCheck();
  }

  currentSessionMarkers(): Array<{ id: string; timestamp: number; text: string; category: string }> {
    const session = this.session() as any;
    const notes = Array.isArray(session?.notes) ? session.notes : [];
    const explanations = Array.isArray(session?.explanations) ? session.explanations : [];
    return [...notes, ...explanations].map((item: any) => ({
      id: item.id,
      timestamp: typeof item.video_timestamp === 'number' ? item.video_timestamp : item.timestamp,
      text: item.text ?? item.title ?? 'Marker',
      category: item.category ?? 'marker',
    })) as Array<{ id: string; timestamp: number; text: string; category: string }>;
  }

  seekEditorToMarker(timestamp: number): void {
    const video = this.videoReview?.getVideoElement();
    if (video) {
      video.currentTime = Math.max(0, timestamp / 1000);
      this.editorCurrentTimeMs.set(Math.round(timestamp));
      this.editorPlaying.set(false);
      this.cdr.markForCheck();
    }
  }

  deleteEditorMarker(id: string): void {
    if (!this.sessionId) return;
    const session = this.session() as any;
    const notes = Array.isArray(session?.notes) ? session.notes : [];
    const explanationRows = Array.isArray(session?.explanations) ? session.explanations : [];
    const matchedNote = notes.find((item: any) => item.id === id);
    if (matchedNote) {
      this.sessionNotes.deleteNote(id).catch(() => undefined);
      this.session.update((current) => {
        if (!current) return current;
        const currentSession = current as any;
        const nextNotes = Array.isArray(currentSession.notes) ? currentSession.notes.filter((n: any) => n.id !== id) : [];
        return { ...currentSession, notes: nextNotes } as ReviewSession;
      });
      return;
    }
    const matchedExp = explanationRows.find((item: any) => item.id === id);
    if (matchedExp) {
      this.session.update((current) => {
        if (!current) return current;
        const currentSession = current as any;
        const nextExplanations = Array.isArray(currentSession.explanations)
          ? currentSession.explanations.filter((exp: any) => exp.id !== id)
          : [];
        return { ...currentSession, explanations: nextExplanations } as ReviewSession;
      });
    }
    this.cdr.markForCheck();
  }

  formatEditableTime(totalMs: number): string {
    const totalSeconds = Math.max(0, Math.floor(totalMs / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  cancelConfirmCancel(): void {
    if (this.canceling()) return;
    this.confirmCancel.set(false);
    this.endError.set(null);
    this.cdr.markForCheck();
  }

  async confirmCancelSession(): Promise<void> {
    if (!this.sessionId || this.canceling() || this.ending()) return;
    this.canceling.set(true);
    this.endError.set(null);
    try {
      await this.soloNarration.cancelSession(this.sessionId);
      this.suppressBeforeUnloadWarning();
      void this.router.navigate(['/host']);
    } catch (err) {
      console.error('[host-live] cancel session error', err);
      this.endError.set(errorMessage(err, 'Failed to cancel session'));
      this.canceling.set(false);
      this.cdr.markForCheck();
    }
  }

  togglePauseSoloSession(): void {
    if (
      !this.isSolo() ||
      this.ending() ||
      this.canceling() ||
      this.session()?.review_state?.pauseUsed
    ) return;
    const video = this.videoReview?.getVideoElement();
    const playback = this.soloReview.snapshot();
    const pausePlayback = {
      wasPlaying: video ? !video.paused : playback?.playing ?? false,
      currentTime: video?.currentTime ?? playback?.currentTime ?? 0,
      playbackRate: playback?.playbackRate ?? 1,
    };
    this.pauseModalPlayback = pausePlayback;
    this.pauseSessionTimer();
    this.persistSoloDuration();
    if (video && !video.paused) video.pause();
    if (this.sessionId) {
      this.soloReview.noteTransport(
        this.sessionId,
        {
          currentTime: pausePlayback.currentTime,
          playing: false,
          playbackRate: pausePlayback.playbackRate,
        },
        { prompt: true }
      );
    }
    this.soloNarration.pause();
    this.pauseError.set(null);
    this.confirmPause.set(true);
    this.cdr.markForCheck();
  }

  async resumeSession(): Promise<void> {
    if (this.pauseSaving()) return;
    if (this.isSolo() && this.sessionId) {
      try {
        await this.soloReview.setSessionPaused(this.sessionId, false);
        const reviewState = this.soloReview.snapshot();
        if (reviewState) {
          this.session.update((session) =>
            session ? { ...session, review_state: reviewState } : session
          );
        }
      } catch (err) {
        console.error('[host-live] failed to persist solo session resume', err);
        this.pauseError.set('Could not save the session resume. Please try again.');
        return;
      }
    }
    const playback = this.pauseModalPlayback;
    this.soloNarration.resume();
    this.confirmPause.set(false);
    this.pauseError.set(null);
    this.pauseModalPlayback = null;
    this.resumeSessionTimer();

    const video = this.videoReview?.getVideoElement();
    if (video && playback?.wasPlaying && video.paused) {
      try {
        await video.play();
      } catch (err) {
        console.warn('[host-live] gameplay video could not resume after pause', err);
      }
    }
    if (this.sessionId && playback) {
      this.soloReview.noteTransport(
        this.sessionId,
        {
          currentTime: video?.currentTime ?? playback.currentTime,
          playing: !!video && !video.paused,
          playbackRate: playback.playbackRate,
        },
        { prompt: true }
      );
    }
    this.cdr.markForCheck();
  }

  async saveAndContinueLater(): Promise<void> {
    if (
      !this.sessionId ||
      !this.isSolo() ||
      this.pauseSaving() ||
      this.session()?.review_state?.pauseUsed
    ) return;
    if (!this.soloNarration.isRecording()) {
      this.pauseError.set('There is no active recording to save.');
      return;
    }
    this.pauseSaving.set(true);
    this.pauseError.set(null);
    this.pauseSessionTimer();
    this.persistSoloDuration();
    const video = this.videoReview?.getVideoElement();
    const savedPlayback = this.soloReview.snapshot();
    const currentTime =
      this.pauseModalPlayback?.currentTime ?? video?.currentTime ?? savedPlayback?.currentTime ?? 0;
    const playbackRate = this.pauseModalPlayback?.playbackRate ?? savedPlayback?.playbackRate ?? 1;
    try {
      if (!this.videoReview) throw new Error('The recording player is not available.');
      if (video && !video.paused) video.pause();
      this.soloReview.noteTransport(
        this.sessionId,
        { currentTime, playing: false, playbackRate },
        { prompt: true }
      );
      await this.videoReview.finalizeSoloNarration(this.sessionId);
      await this.soloReview.markContinueLaterSaved(this.sessionId);
      const state = await this.soloReview.pauseOnce(this.sessionId);
      this.session.update((session) => session ? { ...session, review_state: state } : session);
      this.confirmPause.set(false);
      this.pauseModalPlayback = null;
    } catch (err) {
      console.error('[host-live] save and continue later failed', err);
      this.pauseError.set(errorMessage(err, 'Could not save this recording.'));
      return;
    } finally {
      this.pauseSaving.set(false);
      this.cdr.markForCheck();
    }
    this.suppressBeforeUnloadWarning();
    try {
      const navigated = await this.router.navigate(['/workspace/sessions'], {
        state: { workspaceNotice: 'Part 1 saved. Continue it from Sessions within 48 hours.' },
      });
      if (!navigated) {
        this.errorMessage.set('Part 1 was saved and paused, but Sessions could not be opened.');
      }
    } catch (err) {
      console.error('[host-live] could not open Sessions after saving Part 1', err);
      this.errorMessage.set('Part 1 was saved and paused, but Sessions could not be opened.');
    }
    this.cdr.markForCheck();
  }

  private setBeforeUnloadWarning(enabled: boolean): void {
    if (enabled === this.beforeUnloadWarningActive) return;
    this.beforeUnloadWarningActive = enabled;
    if (typeof window === 'undefined') return;
    if (enabled) {
      window.addEventListener('beforeunload', this.onBeforeUnload);
    } else {
      window.removeEventListener('beforeunload', this.onBeforeUnload);
    }
  }

  private suppressBeforeUnloadWarning(): void {
    this.beforeUnloadSuppressed.set(true);
    this.setBeforeUnloadWarning(false);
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
    this.timerStartedAt = Date.now() - this.elapsedSec() * 1000;
    this.timerActive.set(true);
    this.timerInterval = setInterval(() => {
      if (this.timerStartedAt == null) return;
      this.elapsedSec.set(Math.floor((Date.now() - this.timerStartedAt) / 1000));
      this.persistSoloDuration();
      this.cdr.markForCheck();
    }, 1000);
    this.cdr.markForCheck();
  }

  private persistSoloDuration(): void {
    if (!this.isSolo() || !this.sessionId) return;
    this.soloReview.noteDuration(this.sessionId, this.sessionElapsedSeconds());
  }

  private pauseSessionTimer(): void {
    if (this.timerInterval == null || this.timerStartedAt == null) return;
    clearInterval(this.timerInterval);
    this.timerInterval = null;
    this.elapsedSec.set(Math.floor((Date.now() - this.timerStartedAt) / 1000));
    this.timerStartedAt = null;
    this.timerActive.set(false);
    this.cdr.markForCheck();
  }

  private resumeSessionTimer(): void {
    if (this.timerStartedAt != null || this.timerInterval != null) return;
    this.timerStartedAt = Date.now() - this.elapsedSec() * 1000;
    this.timerActive.set(true);
    this.timerInterval = setInterval(() => {
      if (this.timerStartedAt == null) return;
      this.elapsedSec.set(Math.floor((Date.now() - this.timerStartedAt) / 1000));
      this.persistSoloDuration();
      this.cdr.markForCheck();
    }, 1000);
    this.cdr.markForCheck();
  }

  private stopSessionTimer(): void {
    if (this.timerInterval != null) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.timerStartedAt = null;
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

  onKickPlayer(player: PresentParticipant): void {
    this.moderationError.set(null);
    this.kickConfirm.set(player);
    this.cdr.markForCheck();
  }

  cancelKickPlayer(): void {
    this.kickConfirm.set(null);
    this.moderationError.set(null);
    this.cdr.markForCheck();
  }

  async confirmKickPlayer(): Promise<void> {
    const player = this.kickConfirm();
    if (!player || !this.sessionId || this.kickBusy()) return;
    this.kickBusy.set(true);
    this.moderationError.set(null);
    try {
      try {
        this.voice.ejectRemoteParticipant(player.userId);
      } catch (err) {
        console.warn('[host-live] daily eject failed (continuing DB remove)', err);
      }
      await this.sessions.removeTeamReviewParticipant(this.sessionId, player.userId);
      this.sessionSync.broadcast({
        type: 'participant_kicked',
        playerId: player.userId,
      });
      this.playerPermissions.update((prev) => {
        const next = { ...prev };
        delete next[player.userId];
        return next;
      });
      this.kickConfirm.set(null);
    } catch (err) {
      console.error('[host-live] kick failed', err);
      this.moderationError.set(
        err instanceof Error ? err.message : 'Could not remove player.'
      );
    } finally {
      this.kickBusy.set(false);
      this.cdr.markForCheck();
    }
  }

  onMutePlayer(player: PresentParticipant): void {
    this.moderationError.set(null);
    try {
      this.voice.forceMuteRemoteParticipant(player.userId);
    } catch (err) {
      console.error('[host-live] mute failed', err);
      this.moderationError.set(
        err instanceof Error ? err.message : 'Could not mute player.'
      );
    }
    this.cdr.markForCheck();
  }

  async onToggleCanDraw(player: PresentParticipant): Promise<void> {
    await this.togglePermission(player, 'canDraw');
  }

  async onToggleCanStream(player: PresentParticipant): Promise<void> {
    await this.togglePermission(player, 'canStream');
  }

  private async togglePermission(
    player: PresentParticipant,
    field: 'canDraw' | 'canStream'
  ): Promise<void> {
    if (!this.sessionId) return;
    const current = this.playerPermissions()[player.userId] ?? {
      canStream: false,
      canDraw: false,
    };
    const nextVal = !current[field];
    const optimistic = {
      ...current,
      [field]: nextVal,
    };
    this.playerPermissions.update((prev) => ({
      ...prev,
      [player.userId]: optimistic,
    }));
    if (field === 'canStream') {
      this.voice.setRemoteScreenSendAllowed(player.userId, nextVal);
    }
    this.cdr.markForCheck();
    try {
      const saved = await this.sessions.updateTeamReviewPermissions(
        this.sessionId,
        player.userId,
        field === 'canDraw' ? { canDraw: nextVal } : { canStream: nextVal }
      );
      this.playerPermissions.update((prev) => ({
        ...prev,
        [player.userId]: saved,
      }));
      if (field === 'canStream') {
        this.voice.setRemoteScreenSendAllowed(player.userId, saved.canStream);
      }
      this.sessionSync.broadcast({
        type: 'participant_permissions',
        playerId: player.userId,
        canStream: saved.canStream,
        canDraw: saved.canDraw,
      });
    } catch (err) {
      console.error('[host-live] permission toggle failed', err);
      this.playerPermissions.update((prev) => ({
        ...prev,
        [player.userId]: current,
      }));
      this.moderationError.set(
        err instanceof Error ? err.message : 'Could not update permissions.'
      );
    }
    this.cdr.markForCheck();
  }

  private async refreshPlayerPermissions(): Promise<void> {
    if (!this.sessionId || !this.isTeamReview()) return;
    try {
      this.playerPermissions.set(
        await this.sessions.listTeamReviewPermissions(this.sessionId)
      );
      this.cdr.markForCheck();
    } catch (err) {
      console.warn('[host-live] load participant permissions failed', err);
    }
  }

  private async loadSession(sessionId: string): Promise<void> {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.sessionExpired.set(false);
    try {
      const session = await this.sessions.getSession(sessionId);
      if (!session) {
        this.errorMessage.set('Session not found, or you do not have access.');
        return;
      }
      this.session.set(session);
      const uploadTime = session.video_uploaded_at
        ? Date.parse(session.video_uploaded_at)
        : NaN;
      if (
        session.session_type === 'solo_recording' &&
        session.status === 'live' &&
        session.student_upload_requested === true &&
        !!session.player_id &&
        !!session.video_url?.trim() &&
        Number.isFinite(uploadTime) &&
        uploadTime + 48 * 60 * 60 * 1000 <= Date.now() &&
        !session.review_state?.startedAt &&
        !session.review_state?.endedAt
      ) {
        this.sessionExpired.set(true);
        this.errorMessage.set('This session has expired.');
        return;
      }
      const historicalReview = this.route.snapshot.queryParamMap.get('history') === '1';
      const hasAttachedVideo = !!session.video_url || !!session.youtube_video_id;
      if (
        session.session_type === 'solo_recording' &&
        session.review_state?.pauseUsed &&
        session.review_state.sessionPaused
      ) {
        this.errorMessage.set('This Record session is paused. Open it from Continue Sessions.');
        return;
      }
      if ((session.status === 'completed' || session.status === 'reviewing') && !(historicalReview && hasAttachedVideo)) {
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
        if (!session.video_url && !session.youtube_video_id) {
          // Stream option — same VideoReview + dual-share shell as stream_review.
          void this.joinStreamPresence(sessionId);
          void this.joinVoice(sessionId);
          return;
        }
        // Path A: VOD + host-owned channel (externalSync) for multi-player presence.
        if (session.video_url) {
          this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
        }
        void this.joinStreamPresence(sessionId);
        void this.joinVoice(sessionId);
        return;
      }

      if (!session.video_url && !session.youtube_video_id) {
        this.errorMessage.set('This session does not have an uploaded video yet.');
        return;
      }
      if (session.video_url) {
        this.videoUrl = this.sanitizer.bypassSecurityTrustResourceUrl(session.video_url);
      }
      if (session.session_type === 'solo_recording') {
        this.editDraft.set(session.edit_draft ?? session.edit_published ?? { skip_ranges: [], text_overlays: [], photo_overlays: [] });
        // Solo has no Daily mic — start the clock when the recording room opens.
        this.soloReview.begin(session);
        this.elapsedSec.set(Math.max(0, Math.floor(session.review_state?.durationSeconds ?? 0)));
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

  async notifyTeam(): Promise<void> {
    const sessionId = this.session()?.id;
    if (!sessionId || this.notifying() || this.notified()) return;
    this.notifying.set(true);
    this.historyActionError.set(null);
    try {
      if (this.session()?.session_type === 'live_watch') {
        const transitioned = await this.sessions.transitionLiveWatchToTeamReview(sessionId);
        this.session.set(transitioned);
      }
      await this.sessions.sendTeamReviewSessionInvites(sessionId, { liveWatchUpload: true });
      this.notified.set(true);
    } catch (err) {
      this.historyActionError.set(errorMessage(err, 'Could not notify the team.'));
    } finally {
      this.notifying.set(false);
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
          void this.refreshPlayerPermissions();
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
      await this.voice.joinSessionVoice({
        sessionId,
        userName: name,
        userId: this.auth.user()?.id,
        role: 'coach',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[voice:coach] join failed', err);
      this.voiceError.set(message);
      this.cdr.markForCheck();
    }
  }
}
