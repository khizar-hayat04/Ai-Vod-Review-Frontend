import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import { CoachImprovementService } from './coach-improvement.service';
import { CoachPublicProfile } from './coach-improvement.model';
import { ImprovementGraphsComponent } from './improvement-graphs.component';

@Component({
  selector: 'app-public-coach-profile',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent, ImprovementGraphsComponent],
  templateUrl: './public-coach-profile.component.html',
  styleUrl: './public-coach-profile.component.css',
})
export class PublicCoachProfileComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly improvement = inject(CoachImprovementService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly profile = signal<CoachPublicProfile | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);

    const coachId = this.route.snapshot.paramMap.get('coachId')?.trim() ?? '';
    if (!coachId) {
      this.error.set('Missing coach id.');
      this.loading.set(false);
      return;
    }

    try {
      const card = await this.improvement.getPublicProfile(coachId);
      this.profile.set(card);
    } catch (err) {
      console.error('[public-coach] load failed', err);
      this.error.set(errorMessage(err, 'This coach profile could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const t = name?.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }
}
