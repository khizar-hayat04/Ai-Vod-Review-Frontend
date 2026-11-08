import { Injectable, signal } from '@angular/core';
import { SessionSyncService } from '../sessions/session-sync.service';

/** App userId (preferred) or Daily session key identifying an active screen sharer. */
export type StreamFeedId = string;

/**
 * Shared main-feed selection for stream / team review.
 * Media comes from Daily; this only tracks which sharer's feed is the main view.
 */
@Injectable({ providedIn: 'root' })
export class StreamReviewFeedService {
  readonly selectedFeed = signal<StreamFeedId | null>(null);

  reset(): void {
    this.selectedFeed.set(null);
  }

  /** Inbound Realtime feed_select from another participant. */
  applyRemoteSelect(feed: StreamFeedId): void {
    this.selectedFeed.set(feed);
  }

  /** Explicit switcher click — update locally and broadcast. */
  chooseFeed(feed: StreamFeedId, sync: SessionSyncService): void {
    this.selectedFeed.set(feed);
    sync.broadcast({ type: 'feed_select', feed });
  }

  /**
   * When a share starts and nothing is selected yet, that sharer becomes main.
   * Broadcast so everyone agrees (self:false means the starter must set locally).
   */
  onShareStarted(feedId: StreamFeedId, sync: SessionSyncService): void {
    if (this.selectedFeed() != null) return;
    this.selectedFeed.set(feedId);
    sync.broadcast({ type: 'feed_select', feed: feedId });
  }

  /**
   * If the selected feed stops, auto-switch to another active share, or clear.
   */
  onShareStopped(
    feedId: StreamFeedId,
    remainingActiveIds: StreamFeedId[],
    sync: SessionSyncService
  ): void {
    if (this.selectedFeed() !== feedId) return;
    const next = remainingActiveIds.find((id) => id !== feedId) ?? null;
    if (next) {
      this.selectedFeed.set(next);
      sync.broadcast({ type: 'feed_select', feed: next });
    } else {
      this.selectedFeed.set(null);
    }
  }
}
