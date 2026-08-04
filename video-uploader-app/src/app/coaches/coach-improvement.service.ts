import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import { CoachImprovementStats, CoachPublicProfile } from './coach-improvement.model';

@Injectable({ providedIn: 'root' })
export class CoachImprovementService {
  private readonly http = inject(HttpClient);

  async getPublicProfile(coachId: string): Promise<CoachPublicProfile> {
    return firstValueFrom(
      this.http.get<CoachPublicProfile>(
        `${API_BASE_URL}/coaches/${encodeURIComponent(coachId)}/public-profile`
      )
    );
  }

  /** Named improvers for the coach's own workspace. */
  async getImprovement(coachId: string): Promise<CoachImprovementStats> {
    return firstValueFrom(
      this.http.get<CoachImprovementStats>(
        `${API_BASE_URL}/coaches/${encodeURIComponent(coachId)}/improvement`
      )
    );
  }
}
