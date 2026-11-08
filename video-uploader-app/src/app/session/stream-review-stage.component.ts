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
  readonly activeStreamers = computed(() => this.voice.activeScreenShares());

  readonly anyShareActive = computed(() => this.activeStreamers().length > 0);

  readonly mainStream = computed(() => {
    if (this.coachPresenterOnly) {
      const coachShare = this.activeStreamers().find((s) => s.role === 'coach');
      return coachShare?.stream ?? this.voice.screenStreamForRole('coach');
    }
    const selected = this.selectedFeed();
    if (!selected) return null;
    return this.voice.screenStreamForUser(selected);
  });

  readonly mainFeedLabel = computed(() => {
    if (this.coachPresenterOnly) {
      const coachShare = this.activeStreamers().find((s) => s.role === 'coach');
      return coachShare ? `${coachShare.displayName}'s Stream` : null;
    }
    const selected = this.selectedFeed();
    if (!selected) return null;
    const share = this.activeStreamers().find((s) => s.userId === selected);
    return share ? `${share.displayName}'s Stream` : null;
  });

  /** Coach broadcasts tool actions; player mirrors via applyRemoteSync. */
  readonly reviewSyncSessionId = computed(() =>
    this.role === 'coach' ? this.sessionId : null
  );

  private prevActiveShareIds = new Set<string>();

  constructor() {
    effect(() => {
      const shares = this.activeStreamers();
      const ids = new Set(shares.map((s) => s.userId));

      untracked(() => {
        if (this.coachPresenterOnly) {
          this.prevActiveShareIds = ids;
          this.cdr.markForCheck();
          return;
        }
        for (const id of ids) {
          if (!this.prevActiveShareIds.has(id)) {
            this.feed.onShareStarted(id, this.sync);
          }
        }
        for (const id of this.prevActiveShareIds) {
          if (!ids.has(id)) {
            this.feed.onShareStopped(id, [...ids], this.sync);
          }
        }
        this.prevActiveShareIds = ids;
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
    this.feed.reset();
    if (this.coachPresenterOnly) return;
    if (this.role === 'player') {
      // Keep chunks for now (next prompt uploads); just stop capture.
      this.recorder.stop(false);
    }
  }

  selectFeed(feed: StreamFeedId): void {
    if (this.coachPresenterOnly) return;
    if (!this.voice.isUserSharing(feed)) return;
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
