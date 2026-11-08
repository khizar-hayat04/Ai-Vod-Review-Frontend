export type TeamMemberStatus = 'invited' | 'accepted' | 'declined';

export interface TeamRow {
  id: string;
  coach_id: string;
  team_name: string;
  logo_url: string | null;
  created_at: string;
}

export interface TeamMemberRow {
  team_id: string;
  player_id: string;
  status: TeamMemberStatus;
  invited_at: string;
  responded_at: string | null;
}

export interface PlayerSearchHit {
  id: string;
  display_name: string;
}

export interface TeamMemberView {
  playerId: string;
  displayName: string;
  status: TeamMemberStatus;
  invitedAt: string;
  respondedAt: string | null;
}

export interface CoachTeamView {
  id: string;
  teamName: string;
  logoUrl: string | null;
  createdAt: string;
  members: TeamMemberView[];
  acceptedCount: number;
  pendingCount: number;
  declinedCount: number;
}

export interface PlayerTeamInvite {
  teamId: string;
  teamName: string;
  coachId: string;
  coachDisplayName: string;
  invitedAt: string;
}

export interface PlayerAcceptedTeam {
  teamId: string;
  teamName: string;
  coachId: string;
  coachDisplayName: string;
  acceptedAt: string | null;
}

/** Player-facing roster page — names only, no performance data. */
export interface PlayerTeamRosterView {
  teamId: string;
  teamName: string;
  coachId: string;
  coachDisplayName: string;
  members: Array<{
    playerId: string;
    displayName: string;
  }>;
}

export const TEAM_MAX_PLAYERS = 5;
