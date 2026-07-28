import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { Profile } from '../auth/profile.model';
import { CoachOffer } from '../coach/coaching.model';
import { SupabaseService } from '../supabase/supabase.service';

@Component({
  selector: 'app-coach-profile',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './coach-profile.component.html',
  styleUrl: './coach-profile.component.css',
})
export class CoachProfileComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthService);
  private readonly supabase = inject(SupabaseService).client;

  readonly coach = signal<Profile | null>(null);
  readonly offers = signal<CoachOffer[]>([]);
  readonly loading = signal(true);
  readonly notFound = signal(false);

  // Per-offer request state.
  readonly requestedOfferIds = signal<Set<string>>(new Set());
  readonly sendingOfferId = signal<string | null>(null);

  private coachId = '';

  async ngOnInit(): Promise<void> {
    this.coachId = this.route.snapshot.paramMap.get('coachId') ?? '';
    if (!this.coachId) {
      this.notFound.set(true);
      this.loading.set(false);
      return;
    }
    await Promise.all([this.loadCoach(), this.loadOffers(), this.loadExistingRequests()]);
    this.loading.set(false);
  }

  private async loadCoach(): Promise<void> {
    const { data } = await this.supabase
      .from('profiles')
      .select('*')
      .eq('id', this.coachId)
      .maybeSingle();
    if (!data) {
      this.notFound.set(true);
      return;
    }
    this.coach.set(data as Profile);
  }

  private async loadOffers(): Promise<void> {
    const { data, error } = await this.supabase
      .from('coach_offers')
      .select('*')
      .eq('coach_id', this.coachId)
      .order('created_at', { ascending: true });
    if (error) {
      console.error('Failed to load offers:', error);
      return;
    }
    this.offers.set((data as CoachOffer[]) ?? []);
  }

  private async loadExistingRequests(): Promise<void> {
    const playerId = this.auth.user()?.id;
    if (!playerId) return;
    const { data } = await this.supabase
      .from('booking_requests')
      .select('offer_id')
      .eq('player_id', playerId)
      .eq('coach_id', this.coachId)
      .eq('status', 'pending');
    const ids = new Set((data ?? []).map((r: { offer_id: string }) => r.offer_id));
    this.requestedOfferIds.set(ids);
  }

  isRequested(offerId: string): boolean {
    return this.requestedOfferIds().has(offerId);
  }

  async requestSession(offerId: string): Promise<void> {
    const playerId = this.auth.user()?.id;
    if (!playerId || this.isRequested(offerId)) return;

    this.sendingOfferId.set(offerId);
    try {
      // Guard against duplicate pending requests for the same offer.
      const { data: existing } = await this.supabase
        .from('booking_requests')
        .select('id')
        .eq('player_id', playerId)
        .eq('coach_id', this.coachId)
        .eq('offer_id', offerId)
        .eq('status', 'pending')
        .maybeSingle();

      if (existing) {
        this.markRequested(offerId);
        return;
      }

      const { error } = await this.supabase.from('booking_requests').insert({
        player_id: playerId,
        coach_id: this.coachId,
        offer_id: offerId,
        status: 'pending',
      });
      if (error) {
        console.error('Failed to send request:', error);
        return;
      }
      this.markRequested(offerId);
    } finally {
      this.sendingOfferId.set(null);
    }
  }

  private markRequested(offerId: string): void {
    const next = new Set(this.requestedOfferIds());
    next.add(offerId);
    this.requestedOfferIds.set(next);
  }
}
