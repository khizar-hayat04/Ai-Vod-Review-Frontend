/** Shapes returned by Flask's GET /api/players/:playerId/valorant-stats. */

export interface ValorantAccount {
  name: string;
  tag: string;
  riot_id: string;
  region: string;
  level: number | null;
}

export interface ValorantRank {
  tier: string | null;
  tier_id: number | null;
  /** Rank rating inside the current tier, 0-100. */
  rr: number | null;
  elo: number | null;
  last_change: number | null;
  icon: string | null;
  peak_tier: string | null;
}

export interface ValorantPerformance {
  matches: number;
  kills: number;
  deaths: number;
  assists: number;
  kd: number | null;
  wins: number;
  losses: number;
  draws: number;
  win_rate: number | null;
  headshot_pct: number | null;
  avg_score: number | null;
}

export type ValorantMatchResult = 'win' | 'loss' | 'draw' | null;

export interface ValorantMatch {
  match_id: string | null;
  map: string | null;
  mode: string | null;
  started_at: string | null;
  result: ValorantMatchResult;
  /** Round score as 'own-other', e.g. '13-7'. */
  score: string | null;
  agent: string;
  kills: number;
  deaths: number;
  assists: number;
}

export interface ValorantAgent {
  agent: string;
  matches: number;
  wins: number;
  win_rate: number | null;
  kd: number | null;
}

export interface ValorantStatsResponse {
  /** false when the player has not saved a Riot ID in Settings. */
  linked: boolean;
  /** false when the upstream provider could not be reached. */
  available?: boolean;
  cached?: boolean;
  /** Served from an expired cache because the refresh failed. */
  stale?: boolean;
  fetched_at?: string;
  reason?: string;
  account?: ValorantAccount;
  rank?: ValorantRank;
  performance?: ValorantPerformance;
  matches?: ValorantMatch[];
  agents?: ValorantAgent[];
  /** How many competitive matches the aggregates cover. */
  sample_size?: number;
}
