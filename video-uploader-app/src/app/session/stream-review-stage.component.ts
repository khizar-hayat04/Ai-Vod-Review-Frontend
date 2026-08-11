import {
  Component,
  Input,
  OnDestroy,
  AfterViewChecked,
  ViewChild,
  ChangeDetectorRef,
  inject,
  computed,
  effect,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { VoiceSessionService } from '../voice/voice-session.service';
import { SessionSyncService } from '../sessions/session-sync.service';
import { SessionSyncEvent } from '../sessions/session-sync.model';
import { VideoReviewComponent } from '../video-review.component';
import {
  StreamFeedId,
  StreamReviewFeedService,
} from './stream-review-feed.service';
import { StreamReviewRecorderService } from './stream-review-recorder.service';

@Component({
  selector: 'app-stream-review-stage',
  standalone: true,
  imports: [CommonModule, VideoReviewComponent],
  templateUrl: './stream-review-stage.component.html',
  styleUrl: './stream-review-stage.component.css',
})
export class StreamReviewStageComponent implements OnDestroy, AfterViewChecked {
  @Input({ required: true }) role!: 'coach' | 'player';
  @Input() sessionId: string | null = null;
  @Input() coachId: string | null = null;
  @Input() playerId: string | null = null;
  /**
   * Team Review Path B: coach is the only presenter — no feed switcher,
   * no player screen-share, no MediaRecorder pipeline.
   */
  @Input() coachPresenterOnly = false;

  @ViewChild(VideoReviewComponent) videoReview?: VideoReviewComponent;

  readonly voice = inject(VoiceSessionService);
  private readonly sync = inject(SessionSyncService);
  private readonly feed = inject(StreamReviewFeedService);
  readonly recorder = inject(StreamReviewRecorderService);
  private readonly cdr = inject(ChangeDetectorRef);

  readonly selectedFeed = this.feed.selectedFeed;

  readonly coachActive = computed(() => this.voice.isRoleSharing('coach'));
  readonly playerActive = computed(() => this.voice.isRoleSharing('player'));
  readonly anyShareActive = computed(
    () => this.coachActive() || this.playerActive()
  );

  readonly mainStream = computed(() => {
    if (this.coachPresenterOnly) {
      return this.voice.screenStreamForRole('coach');
    }
    const selected = this.selectedFeed();
    if (!selected) return null;
    return this.voice.screenStreamForRole(selected);
  });

  readonly mainFeedLabel = computed(() => {
    if (this.coachPresenterOnly) {
      return this.coachActive() ? "Coach's Screen" : null;
    }
    const selected = this.selectedFeed();
    if (selected === 'coach') return "Coach's Screen";
    if (selected === 'player') return "Player's Screen";
    return null;
  });

  /** Coach broadcasts tool actions; player mirrors via applyRemoteSync. */
  readonly reviewSyncSessionId = computed(() =>
    this.role === 'coach' ? this.sessionId : null
  );

  private prevCoachActive = false;
  private prevPlayerActive = false;

  constructor() {
    effect(() => {
      const coachActive = this.coachActive();
      const playerActive = this.playerActive();

      untracked(() => {
        if (coachActive && !this.prevCoachActive) {
          this.feed.onShareStarted('coach', this.sync);
        } else if (!coachActive && this.prevCoachActive) {
          this.feed.onShareStopped('coach', playerActive, this.sync);
        }

        if (playerActive && !this.prevPlayerActive) {
          this.feed.onShareStarted('player', this.sync);
        } else if (!playerActive && this.prevPlayerActive) {
          this.feed.onShareStopped('player', coachActive, this.sync);
        }

        this.prevCoachActive = coachActive;
        this.prevPlayerActive = playerActive;
        this.cdr.markForCheck();
      });
    });
  }

  ngAfterViewChecked(): void {
    // Team stream path: no recording at all.
    if (this.coachPresenterOnly) return;
    if (this.role !== 'player') return;

    const video = this.videoReview?.getVideoElement() ?? null;
    if (this.recorder.isRecording()) {
      this.recorder.setSourceVideo(video);
      return;
    }

    // Start only once a share is live and the main player <video> exists.
    if (this.anyShareActive() && video) {
      this.recorder.ensureStarted(video);
    }
  }

  ngOnDestroy(): void {
    if (this.coachPresenterOnly) return;
    if (this.role === 'player') {
      // Keep chunks for now (next prompt uploads); just stop capture.
      this.recorder.stop(false);
    }
  }

  selectFeed(feed: StreamFeedId): void {
    if (feed === 'coach' && !this.coachActive()) return;
    if (feed === 'player' && !this.playerActive()) return;
    this.feed.chooseFeed(feed, this.sync);
    this.cdr.markForCheck();
  }

  toggleScreenShare(): void {
    if (!this.voice.enabled || !this.voice.isJoined()) return;
    if (this.voice.isScreenSharing()) {
      this.voice.stopScreenShare();
    } else {
      this.voice.startScreenShare();
    }
    this.cdr.markForCheck();
  }

  /** Parent forwards Realtime sync (draw/notes/asking_question/feed already handled). */
  applyRemoteSync(event: SessionSyncEvent): void {
    this.videoReview?.applyRemoteSync(event);
  }
}
