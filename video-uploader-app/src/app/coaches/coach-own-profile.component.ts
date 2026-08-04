import { Component, ElementRef, OnInit, ViewChild, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import html2canvas from 'html2canvas';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import { generateCoachProfileQrDataUrl, publicCoachProfileUrl } from '../profile/profile-share';
import { CoachImprovementService } from './coach-improvement.service';
import { CoachPublicProfile } from './coach-improvement.model';
import { ImprovementGraphsComponent } from './improvement-graphs.component';

@Component({
  selector: 'app-coach-own-profile',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent, ImprovementGraphsComponent],
  templateUrl: './coach-own-profile.component.html',
  styleUrl: './coach-own-profile.component.css',
})
export class CoachOwnProfileComponent implements OnInit {
  @ViewChild('cardRoot') private readonly cardRoot?: ElementRef<HTMLElement>;

  private readonly auth = inject(AuthService);
  private readonly improvement = inject(CoachImprovementService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly profile = signal<CoachPublicProfile | null>(null);
  readonly qrDataUrl = signal<string | null>(null);
  readonly copyStatus = signal<string | null>(null);
  readonly downloading = signal(false);
  readonly downloadError = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.downloadError.set(null);

    const coachId = this.auth.user()?.id;
    if (!coachId) {
      this.error.set('You must be signed in.');
      this.loading.set(false);
      return;
    }

    try {
      const [card, qr] = await Promise.all([
        this.improvement.getPublicProfile(coachId),
        generateCoachProfileQrDataUrl(coachId),
      ]);
      this.profile.set(card);
      this.qrDataUrl.set(qr);
    } catch (err) {
      console.error('[coach-profile] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load your performance card.'));
    } finally {
      this.loading.set(false);
    }
  }

  initial(name: string): string {
    const t = name?.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  async copyPublicLink(): Promise<void> {
    const coachId = this.profile()?.coachId ?? this.auth.user()?.id;
    if (!coachId) return;

    const url = publicCoachProfileUrl(coachId);
    try {
      await navigator.clipboard.writeText(url);
      this.copyStatus.set('Copied!');
    } catch (err) {
      console.warn('[coach-profile] clipboard write failed', err);
      this.copyStatus.set(url);
    }
    window.setTimeout(() => this.copyStatus.set(null), 2500);
  }

  async downloadCard(): Promise<void> {
    const el = this.cardRoot?.nativeElement;
    const profile = this.profile();
    if (!el || !profile || this.downloading()) return;

    this.downloading.set(true);
    this.downloadError.set(null);

    try {
      const canvas = await html2canvas(el, {
        backgroundColor: '#0c0e14',
        scale: 2,
        useCORS: true,
        allowTaint: false,
        logging: false,
      });

      const slug =
        profile.displayName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'coach';

      const anchor = document.createElement('a');
      anchor.download = `elusive-coach-card-${slug}.png`;
      anchor.href = canvas.toDataURL('image/png');
      anchor.click();
    } catch (err) {
      console.error('[coach-profile] download card failed', err);
      this.downloadError.set(errorMessage(err, 'Could not export the card image.'));
    } finally {
      this.downloading.set(false);
    }
  }
}
