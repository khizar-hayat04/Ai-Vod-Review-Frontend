import {
  Component,
  OnInit,
  OnDestroy,
  ChangeDetectorRef,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { SessionsService } from '../sessions/sessions.service';
import { ReviewSession } from '../sessions/session.model';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';

@Component({
  selector: 'app-solo-waiting',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent],
  templateUrl: './solo-waiting.component.html',
  styleUrl: './solo-waiting.component.css',
})
export class SoloWaitingComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly cdr = inject(ChangeDetectorRef);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly session = signal<ReviewSession | null>(null);

  private sessionId: string | null = null;
  private channel: RealtimeChannel | null = null;
  private navigated = false;

  ngOnInit(): void {
    this.sessionId = this.route.snapshot.paramMap.get('sessionId');
    if (!this.sessionId) {
      this.loading.set(false);
      this.error.set('Missing session id.');
      return;
    }
    void this.bootstrap(this.sessionId);
  }

  ngOnDestroy(): void {
    void this.sessions.unsubscribe(this.channel);
    this.channel = null;
  }

  private async bootstrap(sessionId: string): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const row = await this.sessions.getSession(sessionId);
      if (!row) {
        this.error.set('Session not found, or you do not have access.');
        return;
      }
      if (row.session_type !== 'solo_recording') {
        await this.router.navigate(['/session', sessionId, 'watch']);
        return;
      }
      this.session.set(row);
      if (row.status === 'reviewing' || row.status === 'completed') {
        await this.goToReview(sessionId);
        return;
      }
      if (row.status === 'declined') {
        this.error.set('This session was cancelled.');
        return;
      }
      this.channel = this.sessions.subscribeToSession(sessionId, (updated) => {
        this.session.set(updated);
        if (updated.status === 'reviewing' || updated.status === 'completed') {
          void this.goToReview(sessionId);
        }
        this.cdr.markForCheck();
      });
    } catch (err) {
      console.error('[solo-waiting] load failed', err);
      this.error.set('Could not load this session.');
    } finally {
      this.loading.set(false);
      this.cdr.markForCheck();
    }
  }

  private async goToReview(sessionId: string): Promise<void> {
    if (this.navigated) return;
    this.navigated = true;
    await this.sessions.unsubscribe(this.channel);
    this.channel = null;
    await this.router.navigate(['/session', sessionId, 'watch']);
  }
}
