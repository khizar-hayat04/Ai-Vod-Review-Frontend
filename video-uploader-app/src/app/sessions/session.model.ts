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
 * team_review = live review with up to 5 players via session_participants;
 * live_watch = coach-only in-match tagging (no video / voice).
 */
export type SessionType =
  | 'live'
  | 'solo_recording'
  | 'stream_review'
  | 'team_review'
  | 'live_watch';

export interface SessionTextOverlay {
  id: string;
  text: string;
  start_ms: number;
  end_ms: number;
  x_pct: number;
  y_pct: number;
  color?: string;
}

export interface SessionPhotoOverlay {
  id: string;
  image_url: string;
  start_ms: number;
  end_ms: number;
  x_pct: number;
  y_pct: number;
  width_pct: number;
  height_pct: number;
}

export interface InsertedMediaClip {
  name: string;
  url: string;
  durationMs: number;
  type: 'image' | 'video';
  originalDurationMs?: number;
  trimStartMs?: number;
  mediaId?: string;
}

export interface TimelineClip {
  id: string;
  sourceStartMs: number;
  sourceEndMs: number;
  insertedMedia?: InsertedMediaClip;
}

/** Canvas stroke kept so a later editor pass can redraw it. Points are 0–1. */
export interface SoloReviewStroke {
  tool: 'pen' | 'circle' | 'arrow' | 'square';
  color: string;
  points: Array<{ x: number; y: number }>;
  /** Session-timer seconds when the stroke was finished. */
  timestamp: number;
}

/** Snapshot of a solo review, updated while the session is running. */
export interface SoloReviewState {
  videoUrl: string | null;
  youtubeVideoId: string | null;
  startedAt: string;
  /** Session-timer seconds so far. Frozen while Pause Session is active. */
  durationSeconds: number;
  /** Set when Finish Session is pressed. Null while the review is still open. */
  endedAt: string | null;
  currentTime: number;
  playing: boolean;
  /** True while Pause Session is active. */
  sessionPaused: boolean;
  pauseUsed?: boolean;
  pausedAt?: string | null;
  pauseExpiresAt?: string | null;
  continueLaterSavedAt?: string | null;
  partNumber?: number;
  continuedFrom?: string | null;
  continuedTo?: string | null;
  playbackRate: number;
  seeks: Array<{ at: string; currentTime: number }>;
  strokes: SoloReviewStroke[];
  zoom: { scale: number; originX: number; originY: number } | null;
  loop: { start: number; end: number } | null;
}

export interface SessionEditDraft {
  skip_ranges: Array<[number, number]>;
  text_overlays: SessionTextOverlay[];
  photo_overlays?: SessionPhotoOverlay[];
  split_points?: number[];
  clips?: TimelineClip[];
}

export interface ReviewSession {
  id: string;
  coach_id: string;
  player_id: string | null;
  video_url: string | null;
  youtube_video_id: string | null;
  /** Broadcast timestamp where Live Watch tagging began. */
  start_offset_seconds: number;
  status: SessionStatus;
  session_type: SessionType;
  /** Registered team this Team Review is for (null = ad-hoc / link-based). */
  team_id: string | null;
  created_at: string;
  /** Set when upload finishes. */
  uploaded_at: string | null;
  /** Set when a solo recording's video upload finalizes. */
  video_uploaded_at: string | null;
  /** True for student share-upload sessions; null is reserved for legacy unknown intent. */
  student_upload_requested: boolean | null;
  link_shared_at?: string | null;
  /**
   * Coaching call length in seconds (voice connected / solo open → End Session).
   * Legacy rows may still hold VOD length until a later session overwrites them.
   */
  duration_seconds: number | null;
  narration_video_url: string | null;
  narration_duration_seconds: number | null;
  narration_status: 'recording' | 'processing' | 'ready' | 'failed' | null;
  review_state: SoloReviewState | null;
  edit_draft: SessionEditDraft | null;
  edit_published: SessionEditDraft | null;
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
