import { Injectable, inject } from '@angular/core';
import { RealtimeChannel, RealtimePresenceState } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import { SessionSyncEvent } from './session-sync.model';

export type SessionPresenceRole = 'player' | 'coach';

export interface SessionPresenceMeta {
  role: SessionPresenceRole;
  userId?: string;
  displayName?: string;
}

export interface JoinSessionChannelOptions {
  onEvent?: (event: SessionSyncEvent) => void;
  /** When set, track local presence and/or listen for presence sync. */
  presence?: SessionPresenceMeta & {
    track?: boolean;
    onSync?: (playerOnline: boolean) => void;
    onCoachSync?: (coachOnline: boolean) => void;
  };
}

/**
 * Broadcast + presence channel for live review sync (coach ↔ player).
 * Channel name: session:{sessionId}
 */
@Injectable({ providedIn: 'root' })
export class SessionSyncService {
  private readonly supabase = inject(SupabaseService).client;
  private channel: RealtimeChannel | null = null;
  private sessionId: string | null = null;

  async joinBroadcaster(
    sessionId: string,
    onEvent?: (event: SessionSyncEvent) => void
  ): Promise<void> {
    await this.joinChannel(sessionId, {
      onEvent,
      presence: { role: 'coach', track: true },
    });
  }

  async joinFollower(
    sessionId: string,
    onEvent: (event: SessionSyncEvent) => void,
    presence?: SessionPresenceMeta & {
      onCoachPresence?: (online: boolean) => void;
    }
  ): Promise<void> {
    await this.joinChannel(sessionId, {
      onEvent,
      presence: presence
        ? {
            ...presence,
            track: true,
            onCoachSync: presence.onCoachPresence,
          }
        : { role: 'player', track: true },
    });
  }

  /** Host lobby: listen for player presence and send coach_message presets. */
  async joinHostLobby(
    sessionId: string,
    args: {
      onPlayerPresence: (online: boolean) => void;
      onEvent?: (event: SessionSyncEvent) => void;
      coach?: SessionPresenceMeta;
    }
  ): Promise<void> {
    await this.joinChannel(sessionId, {
      onEvent: args.onEvent,
      presence: {
        role: args.coach?.role ?? 'coach',
        userId: args.coach?.userId,
        displayName: args.coach?.displayName,
        track: true,
        onSync: args.onPlayerPresence,
      },
    });
  }

  private async joinChannel(
    sessionId: string,
    options: JoinSessionChannelOptions = {}
  ): Promise<void> {
    await this.leave();
    this.sessionId = sessionId;

    const presenceKey =
      options.presence?.userId ||
      `${options.presence?.role ?? 'anon'}-${Math.random().toString(36).slice(2, 10)}`;

    this.channel = this.supabase.channel(`session:${sessionId}`, {
      config: {
        broadcast: { self: false },
        presence: { key: presenceKey },
      },
    });

    if (options.onEvent) {
      this.channel.on('broadcast', { event: 'sync' }, ({ payload }) => {
        options.onEvent!(payload as SessionSyncEvent);
      });
    }

    if (options.presence?.onSync || options.presence?.onCoachSync) {
      const report = () => {
        if (options.presence?.onSync) {
          options.presence.onSync(this.hasPlayerPresence());
        }
        if (options.presence?.onCoachSync) {
          options.presence.onCoachSync(this.hasCoachPresence());
        }
      };
      this.channel.on('presence', { event: 'sync' }, report);
      this.channel.on('presence', { event: 'join' }, report);
      this.channel.on('presence', { event: 'leave' }, report);
    }

    await new Promise<void>((resolve, reject) => {
      this.channel!.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          try {
            if (options.presence?.track) {
              await this.channel!.track({
                role: options.presence.role,
                user_id: options.presence.userId ?? null,
                display_name: options.presence.displayName ?? null,
                online_at: new Date().toISOString(),
              });
            }
            if (options.presence?.onSync) {
              options.presence.onSync(this.hasPlayerPresence());
            }
            if (options.presence?.onCoachSync) {
              options.presence.onCoachSync(this.hasCoachPresence());
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        }
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          reject(new Error(`Failed to join sync channel: ${status}`));
        }
      });
    });
  }

  hasPlayerPresence(): boolean {
    return this.hasRolePresence('player');
  }

  hasCoachPresence(): boolean {
    return this.hasRolePresence('coach');
  }

  private hasRolePresence(role: SessionPresenceRole): boolean {
    const state = (this.channel?.presenceState() ?? {}) as RealtimePresenceState<{
      role?: string;
    }>;
    for (const metas of Object.values(state)) {
      for (const meta of metas) {
        if (meta?.role === role) return true;
      }
    }
    return false;
  }

  broadcast(event: SessionSyncEvent): void {
    void this.broadcastAsync(event);
  }

  /** Prefer this when the sender navigates away immediately after (e.g. session_ended). */
  async broadcastAsync(event: SessionSyncEvent): Promise<void> {
    if (!this.channel) {
      console.warn('[session-sync] broadcast skipped — no channel', event.type);
      return;
    }
    const result = await this.channel.send({
      type: 'broadcast',
      event: 'sync',
      payload: event,
    });
    if (result !== 'ok') {
      console.warn('[session-sync] broadcast result', result, event.type);
    }
  }

  async leave(): Promise<void> {
    if (this.channel) {
      try {
        await this.channel.untrack();
      } catch {
        // ignore
      }
      await this.supabase.removeChannel(this.channel);
    }
    this.channel = null;
    this.sessionId = null;
  }
}
