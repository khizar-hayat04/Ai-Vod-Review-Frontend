import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from './auth/auth.service';
import { AppHeaderComponent } from './shared/app-header/app-header.component';

@Component({
  selector: 'app-landing',
  standalone: true,
  imports: [AppHeaderComponent],
  templateUrl: './landing.component.html',
  styleUrl: './landing.component.css',
})
export class LandingComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  readonly bgImages = [
    '/landing-bg-1.png',
    '/landing-bg-2.png',
    '/landing-bg-3.png',
    '/landing-bg-4.png',
  ] as const;
  readonly bgIndex = signal(0);
  private bgTimer: ReturnType<typeof setInterval> | null = null;

  ngOnInit(): void {
    this.bgTimer = setInterval(() => {
      this.bgIndex.update((i) => (i + 1) % this.bgImages.length);
    }, 5000);
  }

  ngOnDestroy(): void {
    if (this.bgTimer) {
      clearInterval(this.bgTimer);
      this.bgTimer = null;
    }
  }

  async letsStart(): Promise<void> {
    if (this.auth.isLoggedIn()) {
      await this.router.navigate(['/host']);
      return;
    }
    await this.router.navigate(['/login']);
  }
}
