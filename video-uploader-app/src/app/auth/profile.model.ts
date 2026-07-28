export type UserRole = 'player' | 'coach';
export type CoachStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface Profile {
  id: string;
  email: string;
  role: UserRole;
  display_name: string | null;
  discord_id: string | null;
  bio: string | null;
  coach_status: CoachStatus;
  games: string[];
  created_at: string;
}
