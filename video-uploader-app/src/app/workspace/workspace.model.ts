import { SessionType } from '../sessions/session.model';

export interface WorkspaceStudent {
  playerId: string;
  displayName: string;
  sessionCount: number;
  lastSessionAt: string | null;
  noteBody: string;
}

export interface WorkspaceCoachConnectionPreview {
  coachId: string;
  displayName: string;
  username: string | null;
  avatarUrl: string | null;
}

export interface CoachPendingSoloSession {
  sessionId: string;
  playerName: string | null;
  createdAt: string;
  videoUploadedAt: string | null;
  durationSeconds: number | null;
}

export interface StudentGameplaySubmission {
  submissionId: string;
  coachId: string;
  coachName: string;
  gameplayId: string;
  filename: string;
  submittedAt: string;
}

export interface CoachReceivedGameplaySubmission {
  submissionId: string;
  studentId: string;
  studentName: string;
  filename: string;
  durationSeconds: number | null;
  submittedAt: string;
}

/** One row on the coach Sessions page (continue or history). */
export interface CoachWorkspaceSession {
  sessionId: string;
  playerName: string;
  sessionType: SessionType;
  createdAt: string;
  lastActivityAt: string;
  pausedAt?: string | null;
  partNumber?: number;
  durationSeconds: number | null;
  pauseExpiresAt: string | null;
  canResume: boolean;
  noteCount: number;
  flagCount: number;
}

export interface CoachSessionsPageData {
  continueSessions: CoachWorkspaceSession[];
  recentSessions: CoachWorkspaceSession[];
  recentSessionCount: number;
  recentPage: number;
  recentPageSize: number;
}

export type CoachSessionStatsPeriod = 'all_time' | 'this_month' | 'last_30_days';

export interface CoachSessionTypeStats {
  completedSessions: number;
  coachingSeconds: number;
}

export interface CoachSessionStatistics {
  live: CoachSessionTypeStats;
  stream: CoachSessionTypeStats;
  record: CoachSessionTypeStats;
  team: CoachSessionTypeStats;
  overall: CoachSessionTypeStats & {
    notesAdded: number;
    flagsCreated: number;
  };
}

/** Curated skill tag a coach has given a player. */
export interface PlayerEndorsement {
  id: string;
  coachId: string;
  playerId: string;
  tag: string;
  createdAt: string;
}

/** Written testimonial a coach left for a player. */
export interface PlayerTestimonial {
  id: string;
  coachId: string;
  playerId: string;
  text: string;
  isFeatured: boolean;
  createdAt: string;
}

/** Fixed tag set for the coach endorsement pills. */
export const ENDORSEMENT_TAGS = [
  'Fast Learner',
  'IGL Material',
  'Aim Beast',
  'Great Communicator',
  'Clutch Player',
  'Strong Game Sense',
  'Team Player',
  'Quick Adapter',
  'Consistent Performer',
  'Coachable',
] as const;

export type EndorsementTag = (typeof ENDORSEMENT_TAGS)[number];

/** Coach calendar reminder — date + optional time + note (no student link). */
export interface CoachReminder {
  id: string;
  coachId: string;
  /** Local calendar day as YYYY-MM-DD. */
  reminderDate: string;
  /** Optional HH:mm (24h). */
  reminderTime: string | null;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceStudentDetail {
  playerId: string;
  displayName: string;
  sessionCount: number;
  mistakeCount: number;
  lastSessionAt: string | null;
  /** Newest-first session breakdown with per-session mistakes. */
  sessions: WorkspaceStudentSession[];
}

/** Player-side mirror of WorkspaceStudent — bubble grouped by coach. */
export interface WorkspaceCoach {
  coachId: string;
  displayName: string;
  sessionCount: number;
  lastSessionAt: string | null;
}

/** Player-side mirror of WorkspaceStudentDetail for one coach pairing. */
export interface WorkspaceCoachDetail {
  coachId: string;
  displayName: string;
  sessionCount: number;
  mistakeCount: number;
  goodPlayCount: number;
  /** Combined coaching call length of every listed session (0 when nothing is stored yet). */
  trainingSeconds: number;
  lastSessionAt: string | null;
  sessions: WorkspaceStudentSession[];
}

export interface WorkspaceStudentSession {
  sessionId: string;
  createdAt: string;
  /** Sequential label: Session 1 = oldest, counting up. */
  sessionNumber: number;
  mistakes: WorkspaceMistakeNote[];
  goodPlays: WorkspaceMistakeNote[];
  explanations: WorkspaceExplanationNote[];
  /** Coaching call length in seconds; null when not stored yet. */
  durationSeconds: number | null;
  /**
   * Player has never opened this session in Review Mode. Always false in coach
   * views, which cannot read the player's progress rows.
   */
  unwatched: boolean;
}

/** A mistake- or good_play-category session_note within one session. */
export interface WorkspaceMistakeNote {
  id: string;
  text: string | null;
  videoTimestamp: number;
  sessionId: string;
}

/** An explanation recorded during a session. */
export interface WorkspaceExplanationNote {
  id: string;
  title: string | null;
  videoTimestamp: number;
  sessionId: string;
}

/** Newest reviewable session across every coach — powers "Continue Where You Left Off". */
export interface WorkspaceResumeSession {
  sessionId: string;
  coachId: string | null;
  coachName: string;
  createdAt: string;
  /** Never opened in Review Mode — drives the "NEW" badge. */
  unwatched: boolean;
}

/** Player's private notebook entry (`player_personal_notes`). */
export interface PlayerPersonalNote {
  id: string;
  playerId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** Coach's private note about a student (`coach_student_notes`). */
export interface CoachNoteRow {
  coach_id: string;
  player_id: string;
  notes: string | null;
  updated_at: string;
}

/** Payload / response for POST /api/mistakes/cluster */
export interface MistakeClusterInput {
  text: string;
  session_date?: string;
  session_number?: number | null;
  timestamp?: number | null;
  player_id?: string;
  player_name?: string;
}

export interface MistakeClusterOccurrence {
  text: string;
  session_date: string;
  session_number: number | null;
  timestamp: number | null;
  player_id?: string | null;
  player_name?: string | null;
}

export interface MistakeClusterPlayerBreakdown {
  player_name: string;
  count: number;
}

export interface MistakeClusterGroup {
  label: string;
  count: number;
  occurrences: MistakeClusterOccurrence[];
  player_breakdown: MistakeClusterPlayerBreakdown[];
}

/** Per-player mistake / good-play totals for a coach's team analysis. */
export interface TeamPlayerNoteCounts {
  mistakeCount: number;
  goodPlayCount: number;
}

/** One session on the team-wide mistake trend (roster-attributed mistakes only). */
export interface TeamSessionMistakePoint {
  sessionId: string;
  createdAt: string;
  mistakeCount: number;
}

export interface TeamRosterNoteStats {
  byPlayer: Record<string, TeamPlayerNoteCounts>;
  sessionTrend: TeamSessionMistakePoint[];
  mistakes: Array<{
    text: string;
    playerId: string;
    sessionDate: string;
    timestamp: number;
  }>;
}
