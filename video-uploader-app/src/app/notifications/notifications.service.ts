import { Injectable, inject, signal } from '@angular/core';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import {
  AppNotification,
  NotificationPayload,
  NotificationType,
  isUnreadNotification,
} from './notification.model';

type NotificationRow = {
  id: string;
  user_id: string;
  type: NotificationType;
  payload: NotificationPayload;
  read_at: string | null;
  dismissed_at: string | null;
  created_at: string;
};

@Injectable({ providedIn: 'root' })
export class NotificationsService {
  private readonly supabase = inject(SupabaseService).client;
  readonly unreadCount = signal(0);

  async listForUser(userId: string, limit = 40): Promise<AppNotification[]> {
    const { data, error } = await this.supabase
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .is('dismissed_at', null)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    return ((data as NotificationRow[]) ?? [])
      .filter((row) => !row.dismissed_at)
      .map((row) => this.mapRow(row));
  }

  async listHistoryPage(
    userId: string,
    offset: number,
    limit: number,
    unreadOnly: boolean
  ): Promise<AppNotification[]> {
    let query = this.supabase
      .from('notifications')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (unreadOnly) {
      query = query.is('read_at', null).is('dismissed_at', null);
    }
    const { data, error } = await query;
    if (error) throw error;
    return ((data as NotificationRow[]) ?? []).map((row) => this.mapRow(row));
  }

  async countUnread(userId: string): Promise<number> {
    const { count, error } = await this.supabase
      .from('notifications')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId)
      .is('read_at', null)
      .is('dismissed_at', null);
    if (error) throw error;
    const unreadCount = count ?? 0;
    this.unreadCount.set(unreadCount);
    return unreadCount;
  }

  async markAllRead(userId: string): Promise<void> {
    const { error } = await this.supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('read_at', null)
      .is('dismissed_at', null);
    if (error) throw error;
    this.unreadCount.set(0);
  }

  async markAllHistoryRead(userId: string): Promise<void> {
    const { error } = await this.supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('read_at', null)
      .is('dismissed_at', null);
    if (error) throw error;
    this.unreadCount.set(0);
  }

  async markRead(notificationId: string, userId: string): Promise<void> {
    const { data, error } = await this.supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', notificationId)
      .eq('user_id', userId)
      .is('read_at', null)
      .select('dismissed_at')
      .maybeSingle();
    if (error) throw error;
    if (
      data &&
      isUnreadNotification({ readAt: null, dismissedAt: data.dismissed_at })
    ) {
      this.decrementUnreadCount(1);
    }
  }

  async markSoloUploadReadyRead(sessionId: string, userId: string): Promise<void> {
    const { data, error } = await this.supabase
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('type', 'solo_upload_ready')
      .filter('payload->>session_id', 'eq', sessionId)
      .is('read_at', null)
      .is('dismissed_at', null)
      .select('id');
    if (error) throw error;
    this.decrementUnreadCount(data?.length ?? 0);
  }

  async dismiss(notificationId: string, userId: string): Promise<void> {
    const { data, error } = await this.supabase
      .from('notifications')
      .update({ dismissed_at: new Date().toISOString() })
      .eq('id', notificationId)
      .eq('user_id', userId)
      .is('dismissed_at', null)
      .select('read_at')
      .maybeSingle();
    if (error) throw error;
    if (
      data &&
      isUnreadNotification({ readAt: data.read_at, dismissedAt: null })
    ) {
      this.decrementUnreadCount(1);
    }
  }

  /** Insert a notification for another user (RPC first, direct insert fallback). */
  async createForUser(
    userId: string,
    type: NotificationType,
    payload: NotificationPayload
  ): Promise<string> {
    const { data, error } = await this.supabase.rpc('create_notification', {
      p_user_id: userId,
      p_type: type,
      p_payload: payload,
    });
    if (!error && data) {
      return data as string;
    }

    // Fallback when RPC is outdated / missing a type — relies on INSERT policies.
    const { data: row, error: insertError } = await this.supabase
      .from('notifications')
      .insert({
        user_id: userId,
        type,
        payload,
      })
      .select('id')
      .single();

    if (insertError) {
      console.error('[notifications] createForUser failed', {
        type,
        userId,
        rpcError: error,
        insertError,
      });
      throw insertError;
    }
    return (row as { id: string }).id;
  }

  async updatePayload(
    notificationId: string,
    payload: NotificationPayload
  ): Promise<void> {
    const { error } = await this.supabase
      .from('notifications')
      .update({ payload })
      .eq('id', notificationId);
    if (error) throw error;
  }

  /** Mark matching team_invite rows as resolved after Accept/Decline. */
  async resolveTeamInvites(
    userId: string,
    teamId: string,
    resolved: 'accepted' | 'declined'
  ): Promise<void> {
    const { data, error } = await this.supabase
      .from('notifications')
      .select('id, payload')
      .eq('user_id', userId)
      .eq('type', 'team_invite')
      .is('dismissed_at', null);
    if (error) throw error;

    for (const row of (data as { id: string; payload: NotificationPayload }[]) ?? []) {
      const payload = row.payload ?? {};
      if ((payload as { team_id?: string }).team_id !== teamId) continue;
      if ((payload as { resolved?: string }).resolved) continue;
      await this.updatePayload(row.id, { ...payload, resolved });
    }
  }

  subscribeUser(
    userId: string,
    onChange: () => void
  ): RealtimeChannel {
    return this.supabase
      .channel(`notifications:${userId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${userId}`,
        },
        () => onChange()
      )
      .subscribe();
  }

  async removeChannel(channel: RealtimeChannel | null): Promise<void> {
    if (!channel) return;
    await this.supabase.removeChannel(channel);
  }

  private mapRow(row: NotificationRow): AppNotification {
    return {
      id: row.id,
      userId: row.user_id,
      type: row.type,
      payload: row.payload ?? {},
      readAt: row.read_at,
      dismissedAt: row.dismissed_at,
      createdAt: row.created_at,
    };
  }

  private decrementUnreadCount(amount: number): void {
    if (amount > 0) {
      this.unreadCount.update((count) => Math.max(0, count - amount));
    }
  }
}
