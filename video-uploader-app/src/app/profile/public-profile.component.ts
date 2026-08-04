import { Component, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import { PlayerProfileCard, PlayerProfileService } from './player-profile.service';
import { ProfileCardComponent } from './profile-card.component';
import { generateProfileQrDataUrl } from './profile-share';

@Component({
  selector: 'app-public-profile',
  standalone: true,
  imports: [CommonModule, RouterLink, AppHeaderComponent, ProfileCardComponent],
  templateUrl: './public-profile.component.html',
  styleUrl: './public-profile.component.css',
})
export class PublicProfileComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly profileService = inject(PlayerProfileService);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly profile = signal<PlayerProfileCard | null>(null);
  readonly qrDataUrl = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);

    const playerId = this.route.snapshot.paramMap.get('playerId')?.trim() ?? '';
    if (!playerId) {
      this.error.set('Missing player id.');
      this.loading.set(false);
      return;
    }

    try {
      const [card, qr] = await Promise.all([
        this.profileService.getPublicProfile(playerId),
        generateProfileQrDataUrl(playerId),
      ]);
      this.profile.set(card);
      this.qrDataUrl.set(qr);
    } catch (err) {
      console.error('[public-profile] load failed', err);
      this.error.set(errorMessage(err, 'This profile could not be loaded.'));
    } finally {
      this.loading.set(false);
    }
  }
}
