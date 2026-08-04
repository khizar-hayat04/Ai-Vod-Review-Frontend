import { Injectable, signal } from '@angular/core';
import { SessionSyncService } from '../sessions/session-sync.service';

export type StreamFeedId = 'coach' | 'player';

/**
 * Shared main-feed selection for stream_review (coach ↔ player).
 * Media comes from Daily; this only tracks which role's share is the main view.
 */
@Injectable({ providedIn: 'root' })
export class StreamReviewFeedService {
  readonly selectedFeed = signal<StreamFeedId | null>(null);

  reset(): void {
    this.selectedFeed.set(null);
  }

  /** Inbound Realtime feed_select from the other participant. */
  applyRemoteSelect(feed: StreamFeedId): void {
    this.selectedFeed.set(feed);
  }

  /** Explicit switcher click — update locally and broadcast. */
  chooseFeed(feed: StreamFeedId, sync: SessionSyncService): void {
    this.selectedFeed.set(feed);
    sync.broadcast({ type: 'feed_select', feed });
  }

  /**
   * When a share starts and nothing is selected yet, that role becomes main.
   * Broadcast so both sides agree (self:false means the starter must set locally).
   */
  onShareStarted(role: StreamFeedId, sync: SessionSyncService): void {
    if (this.selectedFeed() != null) return;
    this.selectedFeed.set(role);
    sync.broadcast({ type: 'feed_select', feed: role });
  }

  /**
   * If the selected feed stops, auto-switch to the other active share, or clear.
   */
  onShareStopped(
    role: StreamFeedId,
    otherActive: boolean,
    sync: SessionSyncService
  ): void {
    if (this.selectedFeed() !== role) return;
    const other: StreamFeedId = role === 'coach' ? 'player' : 'coach';
    if (otherActive) {
      this.selectedFeed.set(other);
      sync.broadcast({ type: 'feed_select', feed: other });
    } else {
      this.selectedFeed.set(null);
    }
  }
}
