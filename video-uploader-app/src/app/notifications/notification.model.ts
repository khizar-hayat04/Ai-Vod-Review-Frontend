export type NotificationType =
  | 'team_invite'
  | 'team_response'
  | 'solo_review_ready'
  | 'team_review_started'
  | 'solo_upload_ready'
  | 'gameplay_submission_received'
  | 'solo_session_expired'
  | 'solo_session_cancelled'
  | 'solo_session_expiring'
  | 'connected_session_invite'
  | (string & {});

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

export interface GameplaySubmissionReceivedPayload {
  submission_id: string;
  student_id: string;
  student_name: string;
  filename: string;
}

export interface SoloSessionExpiredPayload {
  coach_name: string;
}

export interface SoloSessionCancelledPayload {
  coach_name: string;
  reason: string;
}

export interface SoloSessionExpiringPayload {
  session_id: string;
  student_name: string;
  hours_left: number;
}

export interface TeamReviewStartedPayload {
  session_id: string;
  team_id: string;
  team_name: string;
  coach_name: string;
  live_watch_upload?: boolean;
}

export interface ConnectedSessionInvitePayload {
  invite_id: string;
  session_id: string;
  session_type: 'live' | 'recorded' | 'stream_review';
  session_name: string;
  coach_id: string;
  coach_name: string;
  session_created_at: string;
  scheduled_start_at: string | null;
  scheduled_end_at: string | null;
  session_status: string;
  session_details: string;
}

export type NotificationPayload =
  | TeamInvitePayload
  | TeamResponsePayload
  | SoloReviewReadyPayload
  | SoloUploadReadyPayload
  | GameplaySubmissionReceivedPayload
  | SoloSessionExpiredPayload
  | SoloSessionCancelledPayload
  | SoloSessionExpiringPayload
  | TeamReviewStartedPayload
  | ConnectedSessionInvitePayload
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

export function isUnreadNotification(
  notification: Pick<AppNotification, 'readAt' | 'dismissedAt'>
): boolean {
  return !notification.readAt && !notification.dismissedAt;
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

export function notificationBodyText(n: AppNotification): string {
  const payload =
    typeof n.payload === 'object' && n.payload !== null
      ? n.payload as Record<string, unknown>
      : {};
  const text = (key: string): string | null =>
    typeof payload[key] === 'string' ? payload[key] as string : null;

  if (n.type === 'team_invite') {
    const coach = text('coach_name');
    const team = text('team_name');
    if (coach && team) return `Coach ${coach} invited you to join team '${team}'`;
  }
  if (n.type === 'team_response') {
    const player = text('player_name');
    const team = text('team_name');
    const response = payload['response'];
    if (player && team && (response === 'accepted' || response === 'declined')) {
      return `${player} has ${response} the invitation for your '${team}' team.`;
    }
  }
  if (n.type === 'solo_review_ready') {
    const coach = text('coach_name');
    return coach
      ? `Your recorded review from Coach ${coach} is ready!`
      : 'Your recorded review is ready.';
  }
  if (n.type === 'solo_upload_ready') {
    const student = text('student_name');
    return student
      ? `Gameplay Uploaded — Ready to Review. ${student} finished uploading gameplay for your Record session. Start reviewing now or later within 48 hours from your Coach Workspace.`
      : 'Gameplay Uploaded — Ready to Review. A student finished uploading gameplay for your Record session. Start reviewing now or later within 48 hours from your Coach Workspace.';
  }
  if (n.type === 'gameplay_submission_received') {
    const student = text('student_name') || 'A student';
    const filename = text('filename');
    return filename
      ? `Gameplay Uploaded — ${student} sent ${filename}. Open Coach Workspace Sessions to view the submission.`
      : `Gameplay Uploaded — ${student} sent you a gameplay. Open Coach Workspace Sessions to view the submission.`;
  }
  if (n.type === 'solo_session_expiring') {
    const student = text('student_name');
    const coach = text('coach_name');
    const hoursLeft = payload['hours_left'];
    if (student && typeof hoursLeft === 'number') {
      return `Your session with ${student} will be removed in about ${hoursLeft}h. Start it to keep it.`;
    }
    if (student) return `Your session with ${student} is expiring soon. Start it to keep it.`;
    if (coach && typeof hoursLeft === 'number') {
      return `Your session with Coach ${coach} will be removed in about ${hoursLeft}h.`;
    }
    if (typeof hoursLeft === 'number') {
      return `A solo session will be removed in about ${hoursLeft}h. Start it to keep it.`;
    }
    return 'A solo session is expiring soon. Start it to keep it.';
  }
  if (n.type === 'solo_session_expired') {
    const coach = text('coach_name');
    return coach
      ? `${coach} couldn't start reviewing your video within 48 hours, so the upload was removed. You can send it again if you'd like.`
      : 'Your video upload expired before the review was started and was removed.';
  }
  if (n.type === 'solo_session_cancelled') {
    const coach = text('coach_name');
    const reason = text('reason');
    if (coach && reason) return `${coach} cancelled your session. Reason: ${reason}`;
    if (coach) return `${coach} cancelled your session.`;
    return 'Your coach cancelled the session.';
  }
  if (n.type === 'team_review_started') {
    const coach = text('coach_name');
    if (coach && payload['live_watch_upload']) {
      return `Coach ${coach} uploaded gameplay for your team's live-watch session — join to review`;
    }
    if (coach) return `Coach ${coach} started a Team VOD review session — join now`;
    return 'A Team VOD review session has started. Join now.';
  }
  if (n.type === 'connected_session_invite') {
    const sessionName = text('session_name') || 'Session';
    const coach = text('coach_name') || 'your coach';
    const scheduledStart = text('scheduled_start_at');
    const scheduledEnd = text('scheduled_end_at');
    const createdAt = text('session_created_at');
    const formatDate = (value: string): string | null => {
      const date = new Date(value);
      return Number.isFinite(date.getTime())
        ? date.toLocaleDateString(undefined, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          })
        : null;
    };
    const formatTime = (value: string): string | null => {
      const date = new Date(value);
      return Number.isFinite(date.getTime())
        ? date.toLocaleTimeString(undefined, {
            hour: 'numeric',
            minute: '2-digit',
          })
        : null;
    };
    const startDate = scheduledStart ? formatDate(scheduledStart) : null;
    const startTime = scheduledStart ? formatTime(scheduledStart) : null;
    const endTime = scheduledEnd ? formatTime(scheduledEnd) : null;
    const createdDate = createdAt ? formatDate(createdAt) : null;
    const createdTime = createdAt ? formatTime(createdAt) : null;
    const dateLabel = startDate ||
      (createdDate ? `${createdDate} (session created)` : 'Not provided');
    const timeLabel = startTime
      ? `${startTime}${endTime ? `–${endTime}` : ''}`
      : `Not scheduled${createdTime ? ` (session created at ${createdTime})` : ''}`;
    const details =
      text('session_details') ||
      `Current status: ${text('session_status') || 'available'}.`;
    return `Coach ${coach} invited you to ${sessionName}. Date: ${dateLabel}. Time: ${timeLabel}. End time: ${endTime || 'Not provided'}. Details: ${details}`;
  }
  return 'You have a new notification.';
}
