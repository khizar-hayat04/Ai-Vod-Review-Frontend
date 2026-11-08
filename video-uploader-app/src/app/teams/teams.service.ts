import { Injectable, inject } from '@angular/core';
import { RealtimeChannel } from '@supabase/supabase-js';
import { NotificationsService } from '../notifications/notifications.service';
import { SupabaseService } from '../supabase/supabase.service';
import {
  CoachTeamView,
  PlayerAcceptedTeam,
  PlayerSearchHit,
  PlayerTeamInvite,
  PlayerTeamRosterView,
  TEAM_MAX_PLAYERS,
  TeamMemberStatus,
  TeamMemberView,
  TeamRow,
} from './team.model';

type MemberJoin = {
  team_id: string;
  player_id: string;
  status: TeamMemberStatus;
  invited_at: string;
  responded_at: string | null;
  player?: { display_name: string | null } | { display_name: string | null }[] | null;
};

type TeamWithCoach = TeamRow & {
  coach?: { display_name: string | null } | { display_name: string | null }[] | null;
};

type InviteJoin = {
  team_id: string;
  player_id: string;
  status: TeamMemberStatus;
  invited_at: string;
  responded_at: string | null;
  team:
    | (TeamRow & {
        coach?: { display_name: string | null } | { display_name: string | null }[] | null;
      })
    | (TeamRow & {
        coach?: { display_name: string | null } | { display_name: string | null }[] | null;
      })[]
    | null;
};

@Injectable({ providedIn: 'root' })
export class TeamsService {
  private readonly supabase = inject(SupabaseService).client;
  private readonly notifications = inject(NotificationsService);

  async searchPlayers(query: string): Promise<PlayerSearchHit[]> {
    const { data, error } = await this.supabase.rpc('search_players', {
      query: query.trim(),
    });
    if (error) throw error;
    return ((data as PlayerSearchHit[]) ?? []).map((row) => ({
      id: row.id,
      display_name: row.display_name?.trim() || 'Player',
    }));
  }

  async registerTeam(args: {
    coachId: string;
    teamName: string;
    playerIds: string[];
    logo?: File | null;
  }): Promise<CoachTeamView> {
    const name = args.teamName.trim();
    if (!name) throw new Error('Team name is required.');

    const uniquePlayers = [...new Set(args.playerIds.filter(Boolean))];
    if (uniquePlayers.length === 0) {
      throw new Error('Invite at least one player.');
    }
    if (uniquePlayers.length > TEAM_MAX_PLAYERS) {
      throw new Error(`A team can have at most ${TEAM_MAX_PLAYERS} players.`);
    }

    const { data: team, error: teamError } = await this.supabase
      .from('teams')
      .insert({ coach_id: args.coachId, team_name: name })
      .select('*')
      .single();
    if (teamError) throw teamError;

    const teamId = (team as TeamRow).id;
    if (args.logo) {
      try {
        await this.uploadLogo(teamId, args.logo);
      } catch (err) {
        await this.supabase.from('teams').delete().eq('id', teamId);
        throw err;
      }
    }
    const coachName = await this.displayNameFor(args.coachId, 'Coach');
    try {
      // Sequential inserts so the RLS cap check sees prior rows.
      for (const playerId of uniquePlayers) {
        const { error: membersError } = await this.supabase
          .from('team_members')
          .insert({
            team_id: teamId,
            player_id: playerId,
            status: 'invited' as const,
          });
        if (membersError) throw membersError;
        await this.notifyTeamInvite(playerId, teamId, name, coachName);
      }
    } catch (err) {
      await this.supabase.from('teams').delete().eq('id', teamId);
      throw err;
    }

    const list = await this.listCoachTeams(args.coachId);
    const created = list.find((t) => t.id === teamId);
    if (!created) throw new Error('Team created but could not be reloaded.');
    return created;
  }

  async listCoachTeams(coachId: string): Promise<CoachTeamView[]> {
    const { data: teams, error } = await this.supabase
      .from('teams')
      .select('*')
      .eq('coach_id', coachId)
      .order('created_at', { ascending: false });
    if (error) throw error;

    const rows = (teams as TeamRow[]) ?? [];
    if (rows.length === 0) return [];

    const teamIds = rows.map((t) => t.id);
    const { data: members, error: membersError } = await this.supabase
      .from('team_members')
      .select('team_id, player_id, status, invited_at, responded_at, player:profiles!player_id(display_name)')
      .in('team_id', teamIds);
    if (membersError) throw membersError;

    const byTeam = new Map<string, TeamMemberView[]>();
    for (const raw of (members as MemberJoin[]) ?? []) {
      const list = byTeam.get(raw.team_id) ?? [];
      list.push({
        playerId: raw.player_id,
        displayName: this.embedName(raw.player, 'Player'),
        status: raw.status,
        invitedAt: raw.invited_at,
        respondedAt: raw.responded_at,
      });
      byTeam.set(raw.team_id, list);
    }

    return rows.map((t) => {
      const mems = (byTeam.get(t.id) ?? []).sort((a, b) =>
        a.displayName.localeCompare(b.displayName)
      );
      return {
        id: t.id,
        teamName: t.team_name,
        logoUrl: t.logo_url ?? null,
        createdAt: t.created_at,
        members: mems,
        acceptedCount: mems.filter((m) => m.status === 'accepted').length,
        pendingCount: mems.filter((m) => m.status === 'invited').length,
        declinedCount: mems.filter((m) => m.status === 'declined').length,
      };
    });
  }

  async uploadLogo(teamId: string, file: File): Promise<string> {
    if (file.type !== 'image/png') throw new Error('Team logos must be PNG files.');
    const path = `${teamId}/logo.png`;
    const { error: uploadError } = await this.supabase.storage
      .from('team-logos')
      .upload(path, file, { cacheControl: '3600', contentType: 'image/png', upsert: true });
    if (uploadError) throw uploadError;

    const { data } = this.supabase.storage.from('team-logos').getPublicUrl(path);
    const logoUrl = `${data.publicUrl}?v=${Date.now()}`;
    const { error: updateError } = await this.supabase
      .from('teams')
      .update({ logo_url: logoUrl })
      .eq('id', teamId);
    if (updateError) throw updateError;
    return logoUrl;
  }

  async listPendingInvites(playerId: string): Promise<PlayerTeamInvite[]> {
    const { data, error } = await this.supabase
      .from('team_members')
      .select(
        'team_id, player_id, status, invited_at, responded_at, team:teams!team_id(id, coach_id, team_name, created_at, coach:profiles!coach_id(display_name))'
      )
      .eq('player_id', playerId)
      .eq('status', 'invited')
      .order('invited_at', { ascending: false });
    if (error) throw error;

    return ((data as InviteJoin[]) ?? [])
      .map((row) => {
        const team = this.one(row.team);
        if (!team) return null;
        return {
          teamId: team.id,
          teamName: team.team_name,
          coachId: team.coach_id,
          coachDisplayName: this.embedName(team.coach, 'Coach'),
          invitedAt: row.invited_at,
        } satisfies PlayerTeamInvite;
      })
      .filter((x): x is PlayerTeamInvite => !!x);
  }

  async listAcceptedTeams(playerId: string): Promise<PlayerAcceptedTeam[]> {
    const { data, error } = await this.supabase
      .from('team_members')
      .select(
        'team_id, player_id, status, invited_at, responded_at, team:teams!team_id(id, coach_id, team_name, created_at, coach:profiles!coach_id(display_name))'
      )
      .eq('player_id', playerId)
      .eq('status', 'accepted')
      .order('responded_at', { ascending: false });
    if (error) throw error;

    return ((data as InviteJoin[]) ?? [])
      .map((row) => {
        const team = this.one(row.team);
        if (!team) return null;
        return {
          teamId: team.id,
          teamName: team.team_name,
          coachId: team.coach_id,
          coachDisplayName: this.embedName(team.coach, 'Coach'),
          acceptedAt: row.responded_at,
        } satisfies PlayerAcceptedTeam;
      })
      .filter((x): x is PlayerAcceptedTeam => !!x);
  }

  async respondToInvite(
    teamId: string,
    playerId: string,
    status: Extract<TeamMemberStatus, 'accepted' | 'declined'>
  ): Promise<void> {
    const { data: team, error: teamError } = await this.supabase
      .from('teams')
      .select('id, coach_id, team_name')
      .eq('id', teamId)
      .maybeSingle();
    if (teamError) throw teamError;
    if (!team) throw new Error('Team not found.');

    const { error } = await this.supabase
      .from('team_members')
      .update({
        status,
        responded_at: new Date().toISOString(),
      })
      .eq('team_id', teamId)
      .eq('player_id', playerId)
      .eq('status', 'invited');
    if (error) throw error;

    const playerName = await this.displayNameFor(playerId, 'Player');
    const teamName = (team as TeamRow).team_name;
    const coachId = (team as TeamRow).coach_id;

    try {
      await this.notifications.createForUser(coachId, 'team_response', {
        team_id: teamId,
        team_name: teamName,
        player_name: playerName,
        response: status,
      });
    } catch (err) {
      console.warn('[teams] team_response notification failed', err);
    }

    try {
      await this.notifications.resolveTeamInvites(playerId, teamId, status);
    } catch (err) {
      console.warn('[teams] resolve team_invite notifications failed', err);
    }
  }

  async getCoachTeam(
    coachId: string,
    teamId: string
  ): Promise<CoachTeamView | null> {
    const list = await this.listCoachTeams(coachId);
    return list.find((t) => t.id === teamId) ?? null;
  }

  /**
   * Roster page for an accepted player: team name, coach, teammates.
   * Returns null when the team is missing or the viewer is not accepted.
   */
  async getPlayerTeamRoster(
    teamId: string,
    playerId: string
  ): Promise<PlayerTeamRosterView | null> {
    const { data: team, error: teamError } = await this.supabase
      .from('teams')
      .select(
        'id, coach_id, team_name, coach:profiles!coach_id(display_name)'
      )
      .eq('id', teamId)
      .maybeSingle();
    if (teamError) throw teamError;
    if (!team) return null;

    const { data: self, error: selfError } = await this.supabase
      .from('team_members')
      .select('status')
      .eq('team_id', teamId)
      .eq('player_id', playerId)
      .maybeSingle();
    if (selfError) throw selfError;
    if ((self as { status?: TeamMemberStatus } | null)?.status !== 'accepted') {
      return null;
    }

    const { data: members, error: membersError } = await this.supabase
      .from('team_members')
      .select(
        'player_id, status, player:profiles!player_id(display_name)'
      )
      .eq('team_id', teamId)
      .eq('status', 'accepted');
    if (membersError) throw membersError;

    const roster = ((members as MemberJoin[]) ?? [])
      .map((row) => ({
        playerId: row.player_id,
        displayName: this.embedName(row.player, 'Player'),
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    const row = team as TeamWithCoach;
    return {
      teamId: row.id,
      teamName: row.team_name,
      coachId: row.coach_id,
      coachDisplayName: this.embedName(row.coach, 'Coach'),
      members: roster,
    };
  }

  /** Remove any member row (accepted / invited / declined) — frees a roster slot. */
  async removeMember(teamId: string, playerId: string): Promise<void> {
    const { error } = await this.supabase
      .from('team_members')
      .delete()
      .eq('team_id', teamId)
      .eq('player_id', playerId);
    if (error) throw error;
  }

  /**
   * Replace a declined/invited slot (or fill an open slot) with a new invite.
   * When `replacePlayerId` is set, that row is removed first.
   */
  async invitePlayer(args: {
    teamId: string;
    playerId: string;
    replacePlayerId?: string | null;
  }): Promise<void> {
    if (args.replacePlayerId) {
      await this.removeMember(args.teamId, args.replacePlayerId);
    }

    const { count, error: countError } = await this.supabase
      .from('team_members')
      .select('*', { count: 'exact', head: true })
      .eq('team_id', args.teamId);
    if (countError) throw countError;
    if ((count ?? 0) >= TEAM_MAX_PLAYERS) {
      throw new Error(`A team can have at most ${TEAM_MAX_PLAYERS} players.`);
    }

    const { error } = await this.supabase.from('team_members').insert({
      team_id: args.teamId,
      player_id: args.playerId,
      status: 'invited' as const,
    });
    if (error) {
      if (error.code === '23505') {
        throw new Error('That player is already on this team.');
      }
      throw error;
    }

    const { data: team } = await this.supabase
      .from('teams')
      .select('id, coach_id, team_name')
      .eq('id', args.teamId)
      .maybeSingle();
    if (team) {
      const row = team as TeamRow;
      const coachName = await this.displayNameFor(row.coach_id, 'Coach');
      await this.notifyTeamInvite(
        args.playerId,
        row.id,
        row.team_name,
        coachName
      );
    }
  }

  private async notifyTeamInvite(
    playerId: string,
    teamId: string,
    teamName: string,
    coachName: string
  ): Promise<void> {
    try {
      await this.notifications.createForUser(playerId, 'team_invite', {
        team_id: teamId,
        team_name: teamName,
        coach_name: coachName,
      });
    } catch (err) {
      console.warn('[teams] team_invite notification failed', err);
    }
  }

  private async displayNameFor(userId: string, fallback: string): Promise<string> {
    const { data } = await this.supabase
      .from('profiles')
      .select('display_name')
      .eq('id', userId)
      .maybeSingle();
    return (data as { display_name: string | null } | null)?.display_name?.trim() || fallback;
  }

  /** Live refresh of coach team membership changes. */
  subscribeCoachTeamMembers(
    coachId: string,
    onChange: () => void
  ): RealtimeChannel {
    const channel = this.supabase
      .channel(`coach-teams:${coachId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'team_members' },
        () => onChange()
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'teams',
          filter: `coach_id=eq.${coachId}`,
        },
        () => onChange()
      )
      .subscribe();
    return channel;
  }

  async removeChannel(channel: RealtimeChannel | null): Promise<void> {
    if (!channel) return;
    await this.supabase.removeChannel(channel);
  }

  private one<T>(value: T | T[] | null | undefined): T | null {
    if (!value) return null;
    return Array.isArray(value) ? value[0] ?? null : value;
  }

  private embedName(
    embed:
      | { display_name: string | null }
      | { display_name: string | null }[]
      | null
      | undefined,
    fallback: string
  ): string {
    const row = this.one(embed);
    return row?.display_name?.trim() || fallback;
  }
}
