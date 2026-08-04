import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { animate, JSAnimation } from 'animejs';
import { Router } from '@angular/router';
import { AuthService } from './auth/auth.service';
import { SessionsService } from './sessions/sessions.service';
import { ReviewSession } from './sessions/session.model';
import { AppHeaderComponent } from './shared/app-header/app-header.component';

@Component({
  selector: 'app-landing',
  standalone: true,
  imports: [AppHeaderComponent],
  templateUrl: './landing.component.html',
  styleUrl: './landing.component.css',
})
export class LandingComponent implements OnInit, AfterViewInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly router = inject(Router);

  @ViewChild('startBtnTurbulence')
  private startBtnTurbulence?: ElementRef<SVGFETurbulenceElement>;

  @ViewChild('startBtnDisplacement')
  private startBtnDisplacement?: ElementRef<SVGFEDisplacementMapElement>;

  readonly readyReview = signal<(ReviewSession & { coach_display_name: string }) | null>(null);

  private startBtnAnim?: JSAnimation;

  ngOnInit(): void {
    void this.checkReadyReviews();
  }

  ngAfterViewInit(): void {
    const turbulence = this.startBtnTurbulence?.nativeElement;
    const displacement = this.startBtnDisplacement?.nativeElement;
    if (!turbulence || !displacement) return;

    this.startBtnAnim = animate([turbulence, displacement], {
      baseFrequency: 0.05,
      scale: 5,
      alternate: true,
      loop: true,
      duration: 3200,
      ease: 'inOutSine',
    });
  }

  ngOnDestroy(): void {
    this.startBtnAnim?.cancel();
  }

  async letsStart(): Promise<void> {
    if (this.auth.isLoggedIn()) {
      await this.router.navigate(['/host']);
      return;
    }
    await this.router.navigate(['/login']);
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
