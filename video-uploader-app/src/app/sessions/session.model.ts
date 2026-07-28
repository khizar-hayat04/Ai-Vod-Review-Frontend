export type SessionStatus =
  | 'uploading'
  | 'awaiting_coach_accept'
  | 'live'
  | 'declined'
  | 'reviewing'
  | 'completed';

/** Live = synced coach+player; solo_recording = coach reviews alone (async). */
export type SessionType = 'live' | 'solo_recording';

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
  /** Internal cancel reason when status becomes declined (not shown to player). */
  cancel_reason: string | null;
  /** Set when player has been shown the “review ready” banner. */
  notified_at: string | null;
}
