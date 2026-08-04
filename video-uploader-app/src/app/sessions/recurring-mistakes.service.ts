import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_BASE_URL } from '../api.config';
import {
  RecurringCheckArgs,
  RecurringMistakeMatch,
  RecurringPriorSession,
} from './recurring-mistake.model';

interface ApiPriorSession {
  session_id: string;
  session_number: number | null;
  session_date: string;
}

interface ApiMatch {
  recurring: boolean;
  label: string;
  prior_sessions: ApiPriorSession[];
  prior_session_count: number;
}

@Injectable({ providedIn: 'root' })
export class RecurringMistakesService {
  private readonly http = inject(HttpClient);

  async checkRecurringMistake(
    text: string,
    args: RecurringCheckArgs
  ): Promise<RecurringMistakeMatch> {
    const res = await firstValueFrom(
      this.http.post<ApiMatch>(`${API_BASE_URL}/mistakes/recurring-check`, {
        text,
        coach_id: args.coachId,
        player_id: args.playerId,
        current_session_id: args.currentSessionId,
      })
    );
    return this.mapMatch(res);
  }

  /** Enrich many note texts in one round-trip (hydrate path). */
  async checkRecurringMistakesBatch(
    texts: string[],
    args: RecurringCheckArgs
  ): Promise<Map<string, RecurringMistakeMatch>> {
    const unique = [...new Set(texts.map((t) => t.trim()).filter(Boolean))];
    const out = new Map<string, RecurringMistakeMatch>();
    if (unique.length === 0) return out;

    const res = await firstValueFrom(
      this.http.post<{ matches: Record<string, ApiMatch> }>(
        `${API_BASE_URL}/mistakes/recurring-check`,
        {
          texts: unique,
          coach_id: args.coachId,
          player_id: args.playerId,
          current_session_id: args.currentSessionId,
        }
      )
    );

    for (const [text, match] of Object.entries(res?.matches ?? {})) {
      out.set(text, this.mapMatch(match));
    }
    return out;
  }

  formatPriorSessionsLabel(sessions: RecurringPriorSession[]): string {
    const labels = sessions
      .map((s) => (s.sessionNumber != null ? `Session ${s.sessionNumber}` : null))
      .filter((v): v is string => !!v);
    return labels.join(', ');
  }

  private mapMatch(raw: ApiMatch | null | undefined): RecurringMistakeMatch {
    const priorSessions: RecurringPriorSession[] = (raw?.prior_sessions ?? []).map(
      (s) => ({
        sessionId: s.session_id,
        sessionNumber:
          typeof s.session_number === 'number' ? s.session_number : null,
        sessionDate: s.session_date || '',
      })
    );
    return {
      recurring: !!raw?.recurring && priorSessions.length > 0,
      label: (raw?.label || '').trim(),
      priorSessions,
      priorSessionCount: priorSessions.length,
    };
  }
}
