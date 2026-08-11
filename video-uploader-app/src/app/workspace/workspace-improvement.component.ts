import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import { CoachImprovementService } from '../coaches/coach-improvement.service';
import {
  CoachImprovedStudent,
  CoachImprovementStats,
} from '../coaches/coach-improvement.model';
import { ImprovementGraphsComponent } from '../coaches/improvement-graphs.component';

@Component({
  selector: 'app-workspace-improvement',
  standalone: true,
  imports: [CommonModule, RouterLink, ImprovementGraphsComponent],
  templateUrl: './workspace-improvement.component.html',
  styleUrl: './workspace-improvement.component.css',
})
export class WorkspaceImprovementComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly improvementApi = inject(CoachImprovementService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly stats = signal<CoachImprovementStats | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const coachId = this.auth.user()?.id;
    if (!coachId) {
      this.error.set('You must be signed in as a coach.');
      this.loading.set(false);
      return;
    }
    try {
      this.stats.set(await this.improvementApi.getImprovement(coachId));
    } catch (err) {
      console.error('[workspace-improvement] load failed', err);
      this.error.set(errorMessage(err, 'Could not load improvement data.'));
    } finally {
      this.loading.set(false);
    }
  }

  roster(): CoachImprovedStudent[] {
    const s = this.stats();
    if (!s) return [];
    return s.roster?.length ? s.roster : s.improved;
  }

  deltaLabel(row: CoachImprovedStudent): string {
    if (row.rankDelta == null) return '—';
    if (row.rankDelta > 0) return `+${row.rankDelta}`;
    return `${row.rankDelta}`;
  }

  movementClass(row: CoachImprovedStudent): string {
    if (row.rankDelta == null) return 'is-unknown';
    if (row.rankDelta > 0) return 'is-up';
    if (row.rankDelta < 0) return 'is-down';
    return 'is-flat';
  }
}
