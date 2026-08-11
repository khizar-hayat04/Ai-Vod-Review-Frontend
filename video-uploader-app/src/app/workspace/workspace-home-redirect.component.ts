import { Component, OnInit, inject } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from '../auth/auth.service';

/** Sends /workspace to the role-appropriate landing section. */
@Component({
  selector: 'app-workspace-home-redirect',
  standalone: true,
  template: `<p class="status">Opening workspace…</p>`,
  styles: `
    .status {
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
  `,
})
export class WorkspaceHomeRedirectComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);

  async ngOnInit(): Promise<void> {
    const maxWait = 40;
    for (let i = 0; i < maxWait && this.auth.initializing(); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const role = this.auth.role();
    if (role === 'coach') {
      await this.router.navigateByUrl('/workspace/students', { replaceUrl: true });
      return;
    }
    if (role === 'player') {
      await this.router.navigateByUrl('/workspace/coaches', { replaceUrl: true });
      return;
    }
    await this.router.navigateByUrl('/', { replaceUrl: true });
  }
}
