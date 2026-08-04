/** Prior session where a similar mistake was logged (excludes the active session). */
export interface RecurringPriorSession {
  sessionId: string;
  sessionNumber: number | null;
  sessionDate: string;
}

export interface RecurringMistakeMatch {
  recurring: boolean;
  label: string;
  priorSessions: RecurringPriorSession[];
  priorSessionCount: number;
}

export interface RecurringCheckArgs {
  coachId: string;
  playerId: string;
  currentSessionId: string;
}
