import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import { SupabaseService } from '../supabase/supabase.service';

export type ConnectedSessionInviteType = 'live' | 'recorded' | 'stream_review';
export type ConnectedSessionInviteStatus = 'none' | 'pending' | 'accepted';

export interface ConnectedStudentInviteOption {
  student_id: string;
  display_name: string;
  username: string | null;
  avatar_url: string | null;
  invite_status: ConnectedSessionInviteStatus;
  invite_id: string | null;
}

export interface PendingConnectedSessionInvite {
  id: string;
  session_id: string;
  session_type: ConnectedSessionInviteType;
  coach_id: string;
  coach_name: string;
  coach_avatar_url: string | null;
  session_title: string;
  session_metadata: {
    status: string;
    created_at: string | null;
    has_video: boolean;
  };
}

export interface ConnectedSessionInviteResponse {
  status: 'accepted' | 'declined';
  session_id?: string;
  route?: string;
}

@Injectable({ providedIn: 'root' })
export class SessionInvitesService {
  private readonly http = inject(HttpClient);
  private readonly supabase = inject(SupabaseService).client;

  async listConnectedStudents(
    sessionId: string,
    sessionType: ConnectedSessionInviteType
  ): Promise<ConnectedStudentInviteOption[]> {
    const result = await this.request<{
      students: ConnectedStudentInviteOption[];
    }>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/connected-students?session_type=${encodeURIComponent(sessionType)}`
    );
    return result.students;
  }

  async inviteStudent(
    sessionId: string,
    sessionType: ConnectedSessionInviteType,
    studentId: string
  ): Promise<void> {
    await this.request(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/invite`,
      { session_type: sessionType, student_id: studentId }
    );
  }

  async cancelInvite(sessionId: string, inviteId: string): Promise<void> {
    await this.request(
      'DELETE',
      `/sessions/${encodeURIComponent(sessionId)}/invite/${encodeURIComponent(inviteId)}`
    );
  }

  async listPendingForStudent(): Promise<PendingConnectedSessionInvite[]> {
    const result = await this.request<{
      invites: PendingConnectedSessionInvite[];
    }>('GET', '/student/session-invites');
    return result.invites;
  }

  async respond(
    inviteId: string,
    action: 'accept' | 'decline'
  ): Promise<ConnectedSessionInviteResponse> {
    return this.request(
      'POST',
      `/student/session-invites/${encodeURIComponent(inviteId)}/respond`,
      { action }
    );
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown
  ): Promise<T> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to manage session invites.');
    const headers = new HttpHeaders({ Authorization: `Bearer ${accessToken}` });
    const url = `${API_BASE_URL}${path}`;
    if (method === 'GET') {
      return firstValueFrom(this.http.get<T>(url, { headers }));
    }
    if (method === 'DELETE') {
      return firstValueFrom(this.http.delete<T>(url, { headers }));
    }
    return firstValueFrom(this.http.post<T>(url, body ?? {}, { headers }));
  }
}
