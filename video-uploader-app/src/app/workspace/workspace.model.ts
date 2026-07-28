export interface WorkspaceStudent {
  playerId: string;
  displayName: string;
  sessionCount: number;
  lastSessionAt: string;
  noteBody: string;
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

export interface WorkspaceStudentSession {
  sessionId: string;
  createdAt: string;
  /** Sequential label: Session 1 = oldest, counting up. */
  sessionNumber: number;
  mistakes: WorkspaceMistakeNote[];
}

/** Mistake-category session_notes within one session. */
export interface WorkspaceMistakeNote {
  id: string;
  text: string | null;
  videoTimestamp: number;
  sessionId: string;
}

export interface CoachNoteRow {
  id: string;
  coach_id: string;
  player_id: string;
  body: string;
  created_at: string;
  updated_at: string;
}

/** Payload / response for POST /api/mistakes/cluster */
export interface MistakeClusterInput {
  text: string;
  session_date: string;
  session_number: number;
  timestamp: number;
}

export interface MistakeClusterOccurrence {
  text: string;
  session_date: string;
  session_number: number | null;
  timestamp: number | null;
}

export interface MistakeClusterGroup {
  label: string;
  count: number;
  occurrences: MistakeClusterOccurrence[];
}
