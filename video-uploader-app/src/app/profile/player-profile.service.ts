import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { SupabaseService } from '../supabase/supabase.service';
import { GAME_KEYS, GameAccountsService } from '../settings/game-accounts.service';
import { ValorantStatsService } from '../valorant/valorant-stats.service';
import { ValorantStatsResponse } from '../valorant/valorant-stats.model';
import { SessionStatus } from '../sessions/session.model';
import { API_BASE_URL } from '../api.config';
import { PlayerAcceptedTeam } from '../teams/team.model';
import { TeamsService } from '../teams/teams.service';

const WORKSPACE_STATUSES: SessionStatus[] = ['reviewing', 'completed'];
const TOP_SKILLS_LIMIT = 5;
const FEATURED_DISPLAY_LIMIT = 3;

export interface ProfileTeamBadge {
  teamId: string;
  teamName: string;
  coachDisplayName: string;
}

export interface ProfileSkillBadge {
  tag: string;
  count: number;
}

export interface ProfileTestimonial {
  id: string;
  coachId: string;
  coachName: string;
  text: string;
  isFeatured: boolean;
  createdAt: string;
}

export interface PlayerProfileCard {
  playerId: string;
  displayName: string;
  sessionCount: number;
  trainingSeconds: number;
  /** Earliest session created_at; null when the player has no sessions yet. */
  trainingSince: string | null;
  verified: boolean;
  topSkills: ProfileSkillBadge[];
  testimonials: ProfileTestimonial[];
  valorant: ValorantStatsResponse | null;
  /** Accepted team memberships only — omit/empty means no Team section on the card. */
  teams: ProfileTeamBadge[];
}

interface SessionAggRow {
  id: string;
  created_at: string;
  duration_seconds?: number | string | null;
}

interface EndorsementRow {
  tag: string;
}

interface TestimonialRow {
  id: string;
  coach_id: string;
  text: string;
  is_featured: boolean;
  created_at: string;
  coach?: { display_name: string | null } | { display_name: string | null }[] | null;
}

interface PublicProfileApiResponse {
  playerId: string;
  displayName: string;
  sessionCount: number;
  trainingSeconds: number;
  trainingSince: string | null;
  verified: boolean;
  topSkills: ProfileSkillBadge[];
  featuredTestimonials: Array<{
    id: string;
    text: string;
    coachName: string;
    createdAt: string;
  }>;
  valorant: ValorantStatsResponse | null;
  teams?: Array<{
    teamId: string;
    teamName: string;
    coachDisplayName: string;
  }>;
}

@Injectable({ providedIn: 'root' })
export class PlayerProfileService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly gameAccounts = inject(GameAccountsService);
  private readonly valorantStats = inject(ValorantStatsService);
  private readonly teams = inject(TeamsService);
  private readonly http = inject(HttpClient);

  async getProfile(playerId: string, displayName: string): Promise<PlayerProfileCard> {
    const [sessionAgg, topSkills, testimonials, account, valorant, acceptedTeams] =
      await Promise.all([
        this.loadSessionAggregate(playerId),
        this.loadTopSkills(playerId),
        this.listTestimonials(playerId),
        this.gameAccounts.getAccount(playerId, GAME_KEYS.valorant).catch(() => null),
        this.loadValorant(playerId),
        this.teams.listAcceptedTeams(playerId).catch(() => [] as PlayerAcceptedTeam[]),
      ]);

    return {
      playerId,
      displayName: displayName.trim() || 'Player',
      sessionCount: sessionAgg.sessionCount,
      trainingSeconds: sessionAgg.trainingSeconds,
      trainingSince: sessionAgg.trainingSince,
      verified: !!account?.verified,
      topSkills,
      testimonials,
      valorant,
      teams: acceptedTeams.map((t) => ({
        teamId: t.teamId,
        teamName: t.teamName,
        coachDisplayName: t.coachDisplayName,
      })),
    };
  }

  async listTestimonials(playerId: string): Promise<ProfileTestimonial[]> {
    const { data, error } = await this.supabase
      .from('player_testimonials')
      .select('id, coach_id, text, is_featured, created_at, coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return ((data ?? []) as TestimonialRow[]).map((row) => ({
      id: row.id,
      coachId: row.coach_id,
      coachName: this.pickDisplayName(row.coach) || 'Coach',
      text: row.text,
      isFeatured: !!row.is_featured,
      createdAt: row.created_at,
    }));
  }

  /** Player-controlled featured flag — RLS allows update when auth.uid() = player_id. */
  async setTestimonialFeatured(testimonialId: string, isFeatured: boolean): Promise<void> {
    const { error } = await this.supabase
      .from('player_testimonials')
      .update({ is_featured: isFeatured })
      .eq('id', testimonialId);

    if (error) throw error;
  }

  /** Featured testimonials for the card face, newest first, capped. */
  featuredForDisplay(testimonials: ProfileTestimonial[]): ProfileTestimonial[] {
    return testimonials
      .filter((t) => t.isFeatured)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, FEATURED_DISPLAY_LIMIT);
  }

  /**
   * Public card payload via Flask (service role). Only featured testimonials
   * and aggregate stats — safe for logged-out visitors.
   */
  async getPublicProfile(playerId: string): Promise<PlayerProfileCard> {
    const data = await firstValueFrom(
      this.http.get<PublicProfileApiResponse>(
        `${API_BASE_URL}/players/${encodeURIComponent(playerId)}/public-profile`
      )
    );

    const testimonials: ProfileTestimonial[] = (data.featuredTestimonials ?? []).map((t) => ({
      id: t.id,
      coachId: '',
      coachName: t.coachName,
      text: t.text,
      isFeatured: true,
      createdAt: t.createdAt,
    }));

    return {
      playerId: data.playerId,
      displayName: data.displayName?.trim() || 'Player',
      sessionCount: Number(data.sessionCount) || 0,
      trainingSeconds: Number(data.trainingSeconds) || 0,
      trainingSince: data.trainingSince ?? null,
      verified: !!data.verified,
      topSkills: data.topSkills ?? [],
      testimonials,
      valorant: data.valorant ?? null,
      teams: (data.teams ?? []).map((t) => ({
        teamId: t.teamId,
        teamName: t.teamName?.trim() || 'Team',
        coachDisplayName: t.coachDisplayName?.trim() || 'Coach',
      })),
    };
  }

  private async loadSessionAggregate(playerId: string): Promise<{
    sessionCount: number;
    trainingSeconds: number;
    trainingSince: string | null;
  }> {
    const { data, error } = await this.supabase
      .from('sessions')
      .select('id, created_at, duration_seconds')
      .eq('player_id', playerId)
      .in('status', WORKSPACE_STATUSES)
      .eq('hidden_from_player', false)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const rows = (data ?? []) as SessionAggRow[];
    let trainingSeconds = 0;
    for (const row of rows) {
      const duration = Number(row.duration_seconds);
      if (Number.isFinite(duration) && duration > 0) trainingSeconds += duration;
    }

    return {
      sessionCount: rows.length,
      trainingSeconds,
      trainingSince: rows[0]?.created_at ?? null,
    };
  }

  private async loadTopSkills(playerId: string): Promise<ProfileSkillBadge[]> {
    const { data, error } = await this.supabase
      .from('player_endorsements')
      .select('tag')
      .eq('player_id', playerId);

    if (error) throw error;

    const counts = new Map<string, number>();
    for (const row of (data ?? []) as EndorsementRow[]) {
      const tag = row.tag?.trim();
      if (!tag) continue;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }

    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, TOP_SKILLS_LIMIT);
  }

  private async loadValorant(playerId: string): Promise<ValorantStatsResponse | null> {
    try {
      return await this.valorantStats.getPlayerStats(playerId);
    } catch (err) {
      console.warn('[profile] valorant stats unavailable', err);
      return null;
    }
  }

  private pickDisplayName(
    value: { display_name: string | null } | { display_name: string | null }[] | null | undefined
  ): string {
    if (!value) return '';
    const row = Array.isArray(value) ? value[0] : value;
    return row?.display_name?.trim() ?? '';
  }
}
