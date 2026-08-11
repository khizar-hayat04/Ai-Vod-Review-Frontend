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
 * stream_review = live unrecorded review (direct join, no upload/accept);
 * team_review = live review with up to 5 players via session_participants.
 */
export type SessionType = 'live' | 'solo_recording' | 'stream_review' | 'team_review';

export interface ReviewSession {
  id: string;
  coach_id: string;
  player_id: string | null;
  video_url: string | null;
  status: SessionStatus;
  session_type: SessionType;
  /** Registered team this Team Review is for (null = ad-hoc / link-based). */
  team_id: string | null;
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

export type SessionInviteStatus = 'pending' | 'joined' | 'dismissed';

/** In-app Team Review join invite for an accepted team member. */
export interface TeamReviewSessionInvite {
  sessionId: string;
  playerId: string;
  status: SessionInviteStatus;
  invitedAt: string;
  coachId: string;
  coachDisplayName: string;
  teamId: string | null;
  teamName: string | null;
}

/** Max players that may join a team_review session (enforced in RLS). */
export const TEAM_REVIEW_MAX_PLAYERS = 5;
