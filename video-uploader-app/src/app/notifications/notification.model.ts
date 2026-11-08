export type NotificationType =
  | 'team_invite'
  | 'team_response'
  | 'solo_review_ready'
  | 'team_review_started'
  | 'solo_upload_ready'
  | 'solo_session_expired';

export interface TeamInvitePayload {
  team_id: string;
  team_name: string;
  coach_name: string;
  /** Set after the player acts from the bell panel. */
  resolved?: 'accepted' | 'declined';
}

export interface TeamResponsePayload {
  team_id: string;
  team_name: string;
  player_name: string;
  response: 'accepted' | 'declined';
}

export interface SoloReviewReadyPayload {
  session_id: string;
  coach_name: string;
}

export interface SoloUploadReadyPayload {
  session_id: string;
  student_name: string;
}

export interface SoloSessionExpiredPayload {
  coach_name: string;
}

export interface TeamReviewStartedPayload {
  session_id: string;
  team_id: string;
  team_name: string;
  coach_name: string;
  live_watch_upload?: boolean;
}

export type NotificationPayload =
  | TeamInvitePayload
  | TeamResponsePayload
  | SoloReviewReadyPayload
  | SoloUploadReadyPayload
  | SoloSessionExpiredPayload
  | TeamReviewStartedPayload
  | Record<string, unknown>;

export interface AppNotification {
  id: string;
  userId: string;
  type: NotificationType;
  payload: NotificationPayload;
  readAt: string | null;
  dismissedAt: string | null;
  createdAt: string;
}

export function isTeamInvitePayload(p: NotificationPayload): p is TeamInvitePayload {
  const row = p as TeamInvitePayload & Partial<TeamReviewStartedPayload>;
  return (
    typeof row.team_id === 'string' &&
    typeof row.team_name === 'string' &&
    typeof row.coach_name === 'string' &&
    typeof row.session_id !== 'string'
  );
}

export function isTeamResponsePayload(p: NotificationPayload): p is TeamResponsePayload {
  return (
    typeof (p as TeamResponsePayload).response === 'string' &&
    typeof (p as TeamResponsePayload).player_name === 'string'
  );
}

export function isSoloReviewReadyPayload(p: NotificationPayload): p is SoloReviewReadyPayload {
  const row = p as SoloReviewReadyPayload & Partial<TeamReviewStartedPayload>;
  return typeof row.session_id === 'string' && typeof row.team_id !== 'string';
}

export function isTeamReviewStartedPayload(
  p: NotificationPayload
): p is TeamReviewStartedPayload {
  return (
    typeof (p as TeamReviewStartedPayload).session_id === 'string' &&
    typeof (p as TeamReviewStartedPayload).team_id === 'string' &&
    typeof (p as TeamReviewStartedPayload).coach_name === 'string'
  );
}
