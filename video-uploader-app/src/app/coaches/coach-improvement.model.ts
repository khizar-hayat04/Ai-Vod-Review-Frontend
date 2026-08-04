/** Shared shapes for coach improvement / public card APIs. */

export interface CoachImprovedStudent {
  /** Present on named (workspace) payloads only. */
  playerId?: string;
  /** Present on named payloads; public uses `label` instead. */
  displayName?: string;
  /** Public anonymized label, e.g. "Student A". */
  label?: string;
  baselineRankTier: number;
  currentRankTier: number;
  rankDelta: number;
  baselineRankLabel: string | null;
  currentRankLabel: string | null;
  baselineKd: number | null;
  currentKd: number | null;
  baselineWinRate: number | null;
  currentWinRate: number | null;
  baselineRr?: number | null;
  currentRr?: number | null;
}

export interface CoachImprovementStats {
  studentsWithBaseline: number;
  studentsRankedUp: number;
  headline: string;
  improved: CoachImprovedStudent[];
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
