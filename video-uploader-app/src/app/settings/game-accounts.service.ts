import { Injectable, inject } from '@angular/core';
import { SupabaseService } from '../supabase/supabase.service';

/** Lowercase keys stored in player_game_accounts.game. */
export const GAME_KEYS = {
  valorant: 'valorant',
} as const;

export type GameKey = string;

export interface PlayerGameAccount {
  player_id: string;
  game: GameKey;
  /** The account handle as the player typed it, e.g. a Riot ID of Name#TAG. */
  handle: string;
  /** Reserved for a resolved provider id (Riot PUUID); unused for now. */
  external_id: string | null;
  metadata: Record<string, unknown>;
  verified: boolean;
  created_at: string;
  updated_at: string;
}

export interface RiotId {
  gameName: string;
  tagLine: string;
}

/** Riot allows a 3-16 char name and a short alphanumeric tag. */
const RIOT_ID_PATTERN = /^([^#]{3,16})#([A-Za-z0-9]{2,5})$/;

export function parseRiotId(input: string): RiotId | null {
  const match = RIOT_ID_PATTERN.exec(input.trim());
  if (!match) return null;
  const gameName = match[1].trim();
  if (!gameName) return null;
  return { gameName, tagLine: match[2] };
}

export function formatRiotId(riotId: RiotId): string {
  return `${riotId.gameName}#${riotId.tagLine}`;
}

/**
 * Player-owned links to external game accounts. RLS scopes every row to
 * player_id = auth.uid(), so this must not be called from coach views.
 */
@Injectable({ providedIn: 'root' })
export class GameAccountsService {
  private readonly supabase = inject(SupabaseService).client;

  async getAccount(playerId: string, game: GameKey): Promise<PlayerGameAccount | null> {
    const { data, error } = await this.supabase
      .from('player_game_accounts')
      .select('*')
      .eq('player_id', playerId)
      .eq('game', game)
      .maybeSingle();

    if (error) throw error;
    return (data as PlayerGameAccount) ?? null;
  }

  async listAccounts(playerId: string): Promise<PlayerGameAccount[]> {
    const { data, error } = await this.supabase
      .from('player_game_accounts')
      .select('*')
      .eq('player_id', playerId)
      .order('game', { ascending: true });

    if (error) throw error;
    return (data ?? []) as PlayerGameAccount[];
  }

  /**
   * Links or updates one game account for this player. external_id, metadata and
   * verified are left out so the column defaults apply on insert and existing
   * values survive an update — nothing writes them yet.
   */
  async saveAccount(
    playerId: string,
    game: GameKey,
    handle: string
  ): Promise<PlayerGameAccount> {
    const trimmed = handle.trim();
    if (!trimmed) throw new Error('Account handle cannot be empty.');

    const { data, error } = await this.supabase
      .from('player_game_accounts')
      .upsert(
        {
          player_id: playerId,
          game: game.toLowerCase(),
          handle: trimmed,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'player_id,game' }
      )
      .select('*')
      .single();

    if (error) throw error;
    return data as PlayerGameAccount;
  }

  async removeAccount(playerId: string, game: GameKey): Promise<void> {
    const { error } = await this.supabase
      .from('player_game_accounts')
      .delete()
      .eq('player_id', playerId)
      .eq('game', game);

    if (error) throw error;
  }
}
