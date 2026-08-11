import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { AuthService } from '../auth/auth.service';
import { WorkspaceCalendarComponent } from './workspace-calendar.component';

@Component({
  selector: 'app-workspace-calendar-page',
  standalone: true,
  imports: [CommonModule, WorkspaceCalendarComponent],
  template: `
    @if (coachId(); as cid) {
      <div class="calendar-wrap">
        <app-workspace-calendar [coachId]="cid" />
      </div>
    } @else {
      <p class="status-line">Sign in as a coach to view the calendar.</p>
    }
  `,
  styles: `
    .status-line {
      font-family: var(--font-mono);
      color: var(--text-secondary);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-size: 0.8rem;
    }
  `,
})
export class WorkspaceCalendarPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  readonly coachId = signal<string | null>(null);

  ngOnInit(): void {
    this.coachId.set(this.auth.user()?.id ?? null);
  }
}
