import { Injectable, signal } from '@angular/core';

export type BackendConnectionState = 'idle' | 'connecting' | 'unavailable';

@Injectable({ providedIn: 'root' })
export class BackendConnectionService {
  readonly state = signal<BackendConnectionState>('idle');

  private activeRequests = 0;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;

  beginRequest(): void {
    this.activeRequests += 1;
    if (this.activeRequests === 1) {
      this.clearTimer();
      this.connectionTimer = setTimeout(() => {
        if (this.activeRequests > 0) this.state.set('connecting');
      }, 1200);
    }
  }

  endRequest(unavailable: boolean): void {
    if (unavailable) this.state.set('unavailable');
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    if (this.activeRequests > 0) return;

    this.clearTimer();
    if (!unavailable) this.state.set('idle');
  }

  private clearTimer(): void {
    if (this.connectionTimer) clearTimeout(this.connectionTimer);
    this.connectionTimer = null;
  }
}
