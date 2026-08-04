import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { WorkspaceService } from '../workspace/workspace.service';
import { WorkspaceCoach, WorkspaceResumeSession } from '../workspace/workspace.model';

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
export class MyCoachesComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly workspace = inject(WorkspaceService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly coaches = signal<WorkspaceCoach[]>([]);
  /** Null when the player has no reviewable history — the section is then omitted. */
  readonly resumeSession = signal<WorkspaceResumeSession | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.resumeSession.set(null);
    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.error.set('You must be signed in as a player.');
      this.loading.set(false);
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
    } catch (err) {
      console.error('[my-coaches] load failed', err);
      this.error.set(err instanceof Error ? err.message : 'Failed to load coaches.');
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  lastSessionLabel(iso: string): string {
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return 'Last session: unknown';
    const days = Math.max(0, Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24)));
    if (days === 0) return 'Last session: today';
    if (days === 1) return 'Last session: 1 day ago';
    return `Last session: ${days} days ago`;
  }

  sessionCountLabel(count: number): string {
    return count === 1 ? '1 session' : `${count} sessions`;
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
