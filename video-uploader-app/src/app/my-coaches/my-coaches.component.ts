import { Component, Input, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Router, RouterLink } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import { SessionsService } from '../sessions/sessions.service';
import { TeamReviewSessionInvite } from '../sessions/session.model';
import {
  PendingConnectedSessionInvite,
  SessionInvitesService,
} from '../sessions/session-invites.service';
import { WorkspaceService } from '../workspace/workspace.service';
import {
  WorkspaceCoach,
  WorkspaceCoachConnectionPreview,
  WorkspaceResumeSession,
} from '../workspace/workspace.model';

const RESUME_DISMISS_KEY = 'vod-resume-dismissed';

interface DismissedResume {
  playerId: string;
  sessionId: string;
}

@Component({
  selector: 'app-my-coaches',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent],
  templateUrl: './my-coaches.component.html',
  styleUrl: './my-coaches.component.css',
})
export class MyCoachesComponent implements OnDestroy, OnInit {
  /** When true, omit page chrome — used inside workspace shell. */
  @Input() embedded = true;

  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);
  private readonly sessions = inject(SessionsService);
  private readonly sessionInvitesApi = inject(SessionInvitesService);
  private readonly router = inject(Router);
  private connectionChannel: RealtimeChannel | null = null;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly coaches = signal<WorkspaceCoach[]>([]);
  readonly addCoachModalOpen = signal(false);
  readonly connectionCodeInput = signal('');
  readonly coachPreview = signal<WorkspaceCoachConnectionPreview | null>(null);
  readonly connectionPreviewBusy = signal(false);
  readonly connectionBusy = signal(false);
  readonly connectionError = signal<string | null>(null);
  readonly connectionSucceeded = signal(false);
  /** Null when the player has no reviewable history — the section is then omitted. */
  readonly resumeSession = signal<WorkspaceResumeSession | null>(null);

  readonly sessionInvite = signal<TeamReviewSessionInvite | null>(null);
  readonly sessionInviteBusy = signal(false);
  readonly connectedSessionInvites = signal<PendingConnectedSessionInvite[]>([]);
  readonly connectedInvitesLoading = signal(true);
  readonly connectedInvitesError = signal<string | null>(null);
  readonly connectedInviteResponseId = signal<string | null>(null);

  ngOnInit(): void {
    const playerId = this.auth.user()?.id;
    if (playerId) {
      this.connectionChannel = this.workspace.subscribeToCoachStudentConnections(
        playerId,
        'player',
        () => void this.refreshConnectedCoaches(),
        'coaches-page'
      );
    }
    void this.load();
  }

  ngOnDestroy(): void {
    void this.workspace.removeChannel(this.connectionChannel);
    this.connectionChannel = null;
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.resumeSession.set(null);
    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.error.set('You must be signed in as a player.');
      this.loading.set(false);
      this.connectedInvitesLoading.set(false);
      return;
    }
    try {
      const [list, latest] = await Promise.all([
        this.workspace.listCoaches(playerId),
        this.workspace.getLatestPlayerSession(playerId),
      ]);
      this.coaches.set(list);
      const dismissedId = this.getDismissedResumeSessionId(playerId);
      this.resumeSession.set(
        latest && latest.sessionId !== dismissedId ? latest : null
      );
      await Promise.all([
        this.loadSessionInvites(playerId),
        this.loadConnectedSessionInvites(),
      ]);
    } catch (err) {
      console.error('[my-coaches] load failed', err);
      this.error.set(err instanceof Error ? err.message : 'Failed to load coaches.');
      this.connectedInvitesLoading.set(false);
    } finally {
      this.loading.set(false);
    }
  }

  private async loadSessionInvites(playerId: string): Promise<void> {
    try {
      const sessionInvites =
        await this.sessions.listPendingTeamReviewSessionInvites(playerId);
      this.sessionInvite.set(sessionInvites[0] ?? null);
    } catch (err) {
      console.warn('[my-coaches] session invites load failed', err);
    }
  }

  async loadConnectedSessionInvites(): Promise<void> {
    this.connectedInvitesLoading.set(true);
    this.connectedInvitesError.set(null);
    try {
      this.connectedSessionInvites.set(await this.sessionInvitesApi.listPendingForStudent());
    } catch (err) {
      console.error('[my-coaches] connected session invites load failed', err);
      this.connectedInvitesError.set(
        this.connectionRequestError(err, 'Could not load pending session invitations.')
      );
    } finally {
      this.connectedInvitesLoading.set(false);
    }
  }

  async respondToConnectedInvite(
    invite: PendingConnectedSessionInvite,
    action: 'accept' | 'decline'
  ): Promise<void> {
    if (this.connectedInviteResponseId()) return;
    this.connectedInviteResponseId.set(invite.id);
    this.connectedInvitesError.set(null);
    try {
      const response = await this.sessionInvitesApi.respond(invite.id, action);
      this.connectedSessionInvites.update((current) =>
        current.filter((item) => item.id !== invite.id)
      );
      if (action === 'accept') {
        if (!response.route) {
          throw new Error('Invite accepted, but no session route was returned.');
        }
        const navigated = await this.router.navigateByUrl(response.route);
        if (!navigated) {
          throw new Error('Invite accepted, but the session could not be opened.');
        }
      }
    } catch (err) {
      console.error('[my-coaches] connected session invite response failed', err);
      this.connectedInvitesError.set(
        this.connectionRequestError(err, 'Could not respond to this session invitation.')
      );
    } finally {
      this.connectedInviteResponseId.set(null);
    }
  }

  sessionTypeLabel(type: PendingConnectedSessionInvite['session_type']): string {
    if (type === 'live') return 'Live Session';
    if (type === 'recorded') return 'Recorded Session';
    return 'Stream Review';
  }

  async joinSessionInvite(): Promise<void> {
    const invite = this.sessionInvite();
    const playerId = this.auth.user()?.id;
    if (!invite || !playerId || this.sessionInviteBusy()) return;
    this.sessionInviteBusy.set(true);
    try {
      await this.sessions.joinTeamReviewParticipant(invite.sessionId, playerId);
      this.sessionInvite.set(null);
      await this.router.navigate(['/session', invite.sessionId, 'watch']);
    } catch (err) {
      console.warn('[my-coaches] session invite join failed', err);
      this.error.set(errorMessage(err, 'Could not join this session.'));
    } finally {
      this.sessionInviteBusy.set(false);
    }
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  lastSessionLabel(iso: string | null): string {
    if (!iso) return 'No sessions yet';
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return 'Last session: unknown';
    const days = Math.max(0, Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24)));
    if (days === 0) return 'Last session: today';
    if (days === 1) return 'Last session: 1 day ago';
    return `Last session: ${days} days ago`;
  }

  sessionCountLabel(count: number): string {
    if (count === 0) return 'Connected';
    return count === 1 ? '1 session' : `${count} sessions`;
  }

  openAddCoachModal(): void {
    this.connectionCodeInput.set('');
    this.coachPreview.set(null);
    this.connectionError.set(null);
    this.connectionSucceeded.set(false);
    this.addCoachModalOpen.set(true);
  }

  closeAddCoachModal(): void {
    if (this.connectionPreviewBusy() || this.connectionBusy()) return;
    this.addCoachModalOpen.set(false);
  }

  updateConnectionCode(event: Event): void {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    this.connectionCodeInput.set(input.value);
    this.coachPreview.set(null);
    this.connectionError.set(null);
  }

  cancelConnectionPreview(): void {
    this.coachPreview.set(null);
    this.connectionError.set(null);
  }

  async previewConnectionCode(): Promise<void> {
    const code = this.connectionCodeInput().trim();
    if (!code || this.connectionPreviewBusy()) return;
    this.connectionPreviewBusy.set(true);
    this.connectionError.set(null);
    this.coachPreview.set(null);
    try {
      this.coachPreview.set(await this.workspace.previewCoachConnectionCode(code));
    } catch (err) {
      console.error('[my-coaches] connection-code preview failed', err);
      this.connectionError.set(
        this.connectionRequestError(err, 'Could not check this connection code.')
      );
    } finally {
      this.connectionPreviewBusy.set(false);
    }
  }

  async confirmCoachConnection(): Promise<void> {
    const coach = this.coachPreview();
    if (!coach || this.connectionBusy()) return;
    this.connectionBusy.set(true);
    this.connectionError.set(null);
    try {
      await this.workspace.redeemCoachConnectionCode(this.connectionCodeInput().trim());
      this.coaches.update((current) =>
        current.some((existing) => existing.coachId === coach.coachId)
          ? current
          : [
              ...current,
              {
                coachId: coach.coachId,
                displayName: coach.displayName,
                sessionCount: 0,
                lastSessionAt: null,
              },
            ]
      );
      this.connectionSucceeded.set(true);
    } catch (err) {
      console.error('[my-coaches] coach connection failed', err);
      this.connectionError.set(
        this.connectionRequestError(err, 'Could not connect to this coach.')
      );
    } finally {
      this.connectionBusy.set(false);
    }
  }

  private async refreshConnectedCoaches(): Promise<void> {
    const playerId = this.auth.user()?.id;
    if (!playerId) return;
    try {
      this.coaches.set(await this.workspace.listCoaches(playerId));
    } catch (err) {
      console.error('[my-coaches] connection refresh failed', err);
      this.error.set(errorMessage(err, 'Could not refresh connected coaches.'));
    }
  }

  private connectionRequestError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse && typeof err.error?.error === 'string') {
      return err.error.error;
    }
    return errorMessage(err, fallback);
  }

  formatSessionDate(iso: string): string {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return 'unknown date';
    return d.toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  dismissResume(): void {
    const resume = this.resumeSession();
    const playerId = this.auth.user()?.id;
    if (!resume || !playerId) return;
    this.setDismissedResumeSessionId(playerId, resume.sessionId);
    this.resumeSession.set(null);
  }

  private getDismissedResumeSessionId(playerId: string): string | null {
    try {
      const raw = localStorage.getItem(RESUME_DISMISS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as DismissedResume;
      return parsed.playerId === playerId ? parsed.sessionId : null;
    } catch {
      return null;
    }
  }

  private setDismissedResumeSessionId(playerId: string, sessionId: string): void {
    const payload: DismissedResume = { playerId, sessionId };
    localStorage.setItem(RESUME_DISMISS_KEY, JSON.stringify(payload));
  }
}
