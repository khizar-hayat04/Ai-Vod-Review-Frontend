import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import { ReviewSession } from './sessions/session.model';

@Component({
  selector: 'app-landing',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './landing.component.html',
  styleUrl: './landing.component.css',
})
export class LandingComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly router = inject(Router);

  readonly isLoggedIn = this.auth.isLoggedIn;
  readonly profile = this.auth.profile;
  readonly role = this.auth.role;
  readonly isCoach = computed(() => this.role() === 'coach');
  readonly isPlayer = computed(() => this.role() === 'player');

  readonly readyReview = signal<(ReviewSession & { coach_display_name: string }) | null>(null);

  ngOnInit(): void {
    void this.checkReadyReviews();
  }

  async logout(): Promise<void> {
    await this.auth.logout();
    await this.router.navigate(['/']);
  }

  async openReadyReview(): Promise<void> {
    const row = this.readyReview();
    if (!row) return;
    try {
      await this.sessions.markSessionNotified(row.id);
    } catch (err) {
      console.warn('[landing] mark notified failed', err);
    }
    this.readyReview.set(null);
    await this.router.navigate(['/session', row.id, 'watch']);
  }

  async dismissReadyReview(): Promise<void> {
    const row = this.readyReview();
    if (!row) return;
    try {
      await this.sessions.markSessionNotified(row.id);
    } catch (err) {
      console.warn('[landing] mark notified failed', err);
    }
    this.readyReview.set(null);
  }

  private async checkReadyReviews(): Promise<void> {
    // Wait briefly for auth init if needed.
    const maxWait = 40;
    for (let i = 0; i < maxWait && this.auth.initializing(); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const user = this.auth.user();
    if (!user || this.auth.role() !== 'player') return;
    try {
      const list = await this.sessions.listUnseenReadySoloReviews(user.id);
      this.readyReview.set(list[0] ?? null);
    } catch (err) {
      console.warn('[landing] ready reviews query failed', err);
    }
  }
}
