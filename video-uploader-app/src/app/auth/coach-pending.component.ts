import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from './auth.service';

@Component({
  selector: 'app-coach-pending',
  standalone: true,
  templateUrl: './coach-pending.component.html',
  styleUrl: './auth.css',
})
export class CoachPendingComponent {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  readonly checking = signal(false);
  readonly checked = signal(false);
  readonly isApproved = computed(() => this.auth.profile()?.coach_status === 'approved');

  async checkStatus(): Promise<void> {
    this.checking.set(true);
    try {
      await this.auth.refreshProfile();
      this.checked.set(true);
      if (this.isApproved()) {
        await this.router.navigate(['/coach/dashboard']);
      }
    } finally {
      this.checking.set(false);
    }
  }

  async logout(): Promise<void> {
    await this.auth.logout();
    await this.router.navigate(['/']);
  }
}
