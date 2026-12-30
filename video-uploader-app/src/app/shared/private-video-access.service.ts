import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../auth/auth.service';
import { API_BASE_URL } from '../api.config';

interface SignedVideoResponse {
  url: string;
  expires_in: number;
}

@Injectable({ providedIn: 'root' })
export class PrivateVideoAccessService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);

  async attach(
    sessionId: string,
    reference: string,
    element: HTMLVideoElement,
    onError?: (message: string) => void
  ): Promise<() => void> {
    if (!reference.startsWith('r2://')) return () => undefined;

    let active = true;
    let refreshTimer: number | null = null;
    const refresh = async (): Promise<void> => {
      const token = await this.auth.getAccessToken();
      if (!token) throw new Error('Sign in again to continue watching this video.');
      const response = await firstValueFrom(
        this.http.get<SignedVideoResponse>(
          `${API_BASE_URL}/r2/sessions/${encodeURIComponent(sessionId)}/video-access`,
          { headers: { Authorization: `Bearer ${token}` } }
        )
      );
      if (!active) return;

      const position = Number.isFinite(element.currentTime) ? element.currentTime : 0;
      const wasPlaying = !element.paused;
      const playbackRate = element.playbackRate;
      const metadataLoaded = new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error('Timed out while refreshing video access.')),
          20_000
        );
        element.addEventListener('loadedmetadata', () => {
          window.clearTimeout(timeout);
          resolve();
        }, { once: true });
        element.addEventListener('error', () => {
          window.clearTimeout(timeout);
          reject(new Error('The video could not be loaded from private storage.'));
        }, { once: true });
      });

      element.src = response.url;
      element.load();
      await metadataLoaded;
      if (!active) return;
      if (Number.isFinite(element.duration) && element.duration > 0) {
        element.currentTime = Math.min(position, Math.max(0, element.duration - 0.1));
      }
      element.playbackRate = playbackRate;
      if (wasPlaying) await element.play();

      const refreshIn = Math.max(60_000, (response.expires_in - 300) * 1000);
      refreshTimer = window.setTimeout(() => {
        void refresh().catch((error: unknown) => {
          if (active) {
            console.error('Could not refresh authorized video access', error);
            onError?.('Video access expired. Refresh the session to continue watching.');
          }
        });
      }, refreshIn);
    };

    await refresh();
    return () => {
      active = false;
      if (refreshTimer != null) window.clearTimeout(refreshTimer);
    };
  }
}
