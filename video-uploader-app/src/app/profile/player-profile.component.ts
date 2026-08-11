import { Component, Input, OnInit, ViewChild, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import html2canvas from 'html2canvas';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import {
  PlayerProfileCard,
  PlayerProfileService,
  ProfileTestimonial,
} from './player-profile.service';
import { ProfileCardComponent } from './profile-card.component';
import { generateProfileQrDataUrl, publicProfileUrl } from './profile-share';

@Component({
  selector: 'app-player-profile',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent, ProfileCardComponent],
  templateUrl: './player-profile.component.html',
  styleUrl: './player-profile.component.css',
})
export class PlayerProfileComponent implements OnInit {
  /** When true, omit page chrome (header) — used inside workspace shell. */
  @Input() embedded = false;

  @ViewChild(ProfileCardComponent) private readonly card?: ProfileCardComponent;

  private readonly auth = inject(AuthService);
  private readonly profileService = inject(PlayerProfileService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly profile = signal<PlayerProfileCard | null>(null);
  readonly togglingId = signal<string | null>(null);
  readonly toggleError = signal<string | null>(null);
  readonly qrDataUrl = signal<string | null>(null);
  readonly copyStatus = signal<string | null>(null);
  readonly downloading = signal(false);
  readonly downloadError = signal<string | null>(null);

  readonly featured = computed(() => {
    const p = this.profile();
    return p ? this.profileService.featuredForDisplay(p.testimonials) : [];
  });

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    this.toggleError.set(null);
    this.downloadError.set(null);

    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.error.set('You must be signed in.');
      this.loading.set(false);
      return;
    }

    const displayName =
      this.auth.profile()?.display_name?.trim() ||
      this.auth.user()?.email?.split('@')[0] ||
      'Player';

    try {
      const [card, qr] = await Promise.all([
        this.profileService.getProfile(playerId, displayName),
        generateProfileQrDataUrl(playerId),
      ]);
      this.profile.set(card);
      this.qrDataUrl.set(qr);
    } catch (err) {
      console.error('[profile] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load your profile.'));
    } finally {
      this.loading.set(false);
    }
  }

  async toggleFeatured(item: ProfileTestimonial): Promise<void> {
    if (this.togglingId()) return;

    const next = !item.isFeatured;
    this.togglingId.set(item.id);
    this.toggleError.set(null);

    try {
      await this.profileService.setTestimonialFeatured(item.id, next);
      this.profile.update((p) => {
        if (!p) return p;
        return {
          ...p,
          testimonials: p.testimonials.map((t) =>
            t.id === item.id ? { ...t, isFeatured: next } : t
          ),
        };
      });
    } catch (err) {
      console.error('[profile] featured toggle failed', err);
      this.toggleError.set(errorMessage(err, 'Could not update featured status.'));
    } finally {
      this.togglingId.set(null);
    }
  }

  async copyPublicLink(): Promise<void> {
    const playerId = this.profile()?.playerId ?? this.auth.user()?.id;
    if (!playerId) return;

    const url = publicProfileUrl(playerId);
    try {
      await navigator.clipboard.writeText(url);
      this.copyStatus.set('Copied!');
    } catch (err) {
      console.warn('[profile] clipboard write failed', err);
      this.copyStatus.set(url);
    }
    window.setTimeout(() => this.copyStatus.set(null), 2500);
  }

  async downloadCard(): Promise<void> {
    const card = this.card;
    const profile = this.profile();
    if (!card || !profile || this.downloading()) return;

    this.downloading.set(true);
    this.downloadError.set(null);

    try {
      const el = card.getCaptureElement();
      const canvas = await html2canvas(el, {
        backgroundColor: '#0c0e14',
        scale: 2,
        useCORS: true,
        allowTaint: false,
        logging: false,
      });

      const slug = profile.displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'player';

      const anchor = document.createElement('a');
      anchor.download = `elusive-profile-${slug}.png`;
      anchor.href = canvas.toDataURL('image/png');
      anchor.click();
    } catch (err) {
      console.error('[profile] download card failed', err);
      this.downloadError.set(errorMessage(err, 'Could not export the card image.'));
    } finally {
      this.downloading.set(false);
    }
  }
}
