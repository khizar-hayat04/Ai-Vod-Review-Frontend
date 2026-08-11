/** Shared shapes for coach improvement / public card APIs. */

export interface CoachImprovedStudent {
  /** Present on named (workspace) payloads only. */
  playerId?: string;
  /** Present on named payloads; public uses `label` instead. */
  displayName?: string;
  /** Public anonymized label, e.g. "Student A". */
  label?: string;
  baselineRankTier: number | null;
  currentRankTier: number | null;
  rankDelta: number | null;
  baselineRankLabel: string | null;
  currentRankLabel: string | null;
  baselineKd: number | null;
  currentKd: number | null;
  baselineWinRate: number | null;
  currentWinRate: number | null;
  baselineRr?: number | null;
  currentRr?: number | null;
  /** False when current Valorant stats could not be loaded. */
  statsAvailable?: boolean;
}

export interface CoachImprovementStats {
  studentsWithBaseline: number;
  studentsRankedUp: number;
  headline: string;
  /** Positive rank-ups only (graphs / public proof points). */
  improved: CoachImprovedStudent[];
  /** Every baseline student for the coach's private improvement dashboard. */
  roster?: CoachImprovedStudent[];
}

export interface CoachPublicProfile {
  coachId: string;
  displayName: string;
  bio: string | null;
  games: string[];
  coachStatus: string | null;
  totalStudents: number;
  totalSessions: number;
  studentsWithBaseline: number;
  studentsRankedUp: number;
  headline: string;
  improvedGraphs: CoachImprovedStudent[];
}
