import { Component, ElementRef, Input, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { PlayerProfileCard, ProfileTestimonial } from './player-profile.service';

@Component({
  selector: 'app-profile-card',
  standalone: true,
  imports: [CommonModule, RouterLink],
  templateUrl: './profile-card.component.html',
  styleUrl: './profile-card.component.css',
})
export class ProfileCardComponent {
  @ViewChild('captureRoot', { static: true })
  private readonly captureRoot!: ElementRef<HTMLElement>;

  @Input({ required: true }) profile!: PlayerProfileCard;
  @Input({ required: true }) featured: ProfileTestimonial[] = [];
  @Input() qrDataUrl: string | null = null;
  /** Shown when there are no featured testimonials. */
  @Input() emptyFeaturedHint = 'No featured testimonials yet.';
  /** When true, team banners link to the player's roster page. */
  @Input() linkTeams = false;

  /** DOM node for html2canvas export. */
  getCaptureElement(): HTMLElement {
    return this.captureRoot.nativeElement;
  }

  initial(name: string): string {
    const trimmed = name?.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : '?';
  }

  formatTrainingTime(seconds: number | null | undefined): string {
    const total = Math.floor(Number(seconds));
    if (!Number.isFinite(total) || total <= 0) return '—';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return '<1m';
  }

  formatTenure(iso: string | null): string {
    if (!iso) return 'No sessions yet';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return 'Training since —';
    const label = d.toLocaleDateString(undefined, {
      month: 'short',
      year: 'numeric',
    });
    return `Training since ${label}`;
  }

  formatRatio(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    return value.toFixed(2);
  }

  formatPercent(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    return `${Math.round(value)}%`;
  }

  formatRr(rr: number | null | undefined): string {
    if (rr == null || !Number.isFinite(rr)) return '';
    return `${Math.round(rr)} RR`;
  }
}
