export type SessionStatus =
  | 'uploading'
  | 'awaiting_coach_accept'
  | 'live'
  | 'declined'
  | 'reviewing'
  | 'completed';

/**
 * live = synced coach+player over an uploaded VOD;
 * solo_recording = coach reviews alone (async);
 * stream_review = live unrecorded review (direct join, no upload/accept).
 */
export type SessionType = 'live' | 'solo_recording' | 'stream_review';

export interface ReviewSession {
  id: string;
  coach_id: string;
  player_id: string | null;
  video_url: string | null;
  status: SessionStatus;
  session_type: SessionType;
  created_at: string;
  /** Set when upload finishes. */
  uploaded_at: string | null;
  /**
   * Coaching call length in seconds (voice connected / solo open → End Session).
   * Legacy rows may still hold VOD length until a later session overwrites them.
   */
  duration_seconds: number | null;
  /** Internal cancel reason when status becomes declined (not shown to player). */
  cancel_reason: string | null;
  /** Soft-hide from player's workspace (coach still keeps history). */
  hidden_from_player: boolean;
  /** Soft-hide from coach's workspace (player can still reopen if not hidden). */
  hidden_from_coach: boolean;
}
