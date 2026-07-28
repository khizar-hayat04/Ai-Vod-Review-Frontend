import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { SupabaseService } from '../supabase/supabase.service';
import { BookingRequestDetailed, CoachOffer } from './coaching.model';

@Component({
  selector: 'app-coach-dashboard',
  standalone: true,
  imports: [FormsModule, RouterLink],
  templateUrl: './dashboard.component.html',
  styleUrl: './dashboard.component.css',
})
export class CoachDashboardComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly supabase = inject(SupabaseService).client;

  readonly profile = this.auth.profile;
  readonly coachStatus = computed(() => this.profile()?.coach_status ?? 'none');
  readonly isApproved = computed(() => this.coachStatus() === 'approved');
  readonly isPending = computed(() => this.coachStatus() === 'pending');
  readonly isRejected = computed(() => this.coachStatus() === 'rejected');

  // Offers
  readonly offers = signal<CoachOffer[]>([]);
  newTitle = '';
  newDuration: number | null = null;
  newPrice: number | null = null;
  readonly offerError = signal<string | null>(null);
  readonly savingOffer = signal(false);

  // Incoming session requests
  readonly requests = signal<BookingRequestDetailed[]>([]);
  readonly respondingId = signal<string | null>(null);

  private get coachId(): string | null {
    return this.auth.user()?.id ?? null;
  }

  async ngOnInit(): Promise<void> {
    if (this.isApproved()) {
      await Promise.all([this.loadOffers(), this.loadRequests()]);
    }
  }

  private async loadOffers(): Promise<void> {
    const coachId = this.coachId;
    if (!coachId) return;
    const { data, error } = await this.supabase
      .from('coach_offers')
      .select('*')
      .eq('coach_id', coachId)
      .order('created_at', { ascending: true });
    if (error) {
      console.error('Failed to load offers:', error);
      return;
    }
    this.offers.set((data as CoachOffer[]) ?? []);
  }

  async addOffer(): Promise<void> {
    this.offerError.set(null);
    const coachId = this.coachId;
    if (!coachId) return;

    const duration = Number(this.newDuration);
    const price = Number(this.newPrice);
    if (!Number.isFinite(duration) || duration <= 0) {
      this.offerError.set('Enter a valid duration in minutes.');
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      this.offerError.set('Enter a valid price.');
      return;
    }

    this.savingOffer.set(true);
    try {
      const { error } = await this.supabase.from('coach_offers').insert({
        coach_id: coachId,
        title: this.newTitle.trim() || null,
        duration_minutes: duration,
        price,
      });
      if (error) {
        console.error('Failed to add offer:', error);
        this.offerError.set(error.message);
        return;
      }
      this.newTitle = '';
      this.newDuration = null;
      this.newPrice = null;
      await this.loadOffers();
    } finally {
      this.savingOffer.set(false);
    }
  }

  async deleteOffer(id: string): Promise<void> {
    const { error } = await this.supabase.from('coach_offers').delete().eq('id', id);
    if (error) {
      console.error('Failed to delete offer:', error);
      return;
    }
    await this.loadOffers();
  }

  private async loadRequests(): Promise<void> {
    const coachId = this.coachId;
    if (!coachId) return;
    const { data, error } = await this.supabase
      .from('booking_requests')
      .select('*, offer:coach_offers(*), player:profiles!player_id(display_name)')
      .eq('coach_id', coachId)
      .eq('status', 'pending')
      .order('created_at', { ascending: true });
    if (error) {
      console.error('Failed to load requests:', error);
      return;
    }
    this.requests.set((data as unknown as BookingRequestDetailed[]) ?? []);
  }

  async respond(id: string, status: 'accepted' | 'declined'): Promise<void> {
    this.respondingId.set(id);
    try {
      const { error } = await this.supabase
        .from('booking_requests')
        .update({ status, responded_at: new Date().toISOString() })
        .eq('id', id);
      if (error) {
        console.error('Failed to respond to request:', error);
        return;
      }
      await this.loadRequests();
    } finally {
      this.respondingId.set(null);
    }
  }

  async logout(): Promise<void> {
    await this.auth.logout();
    await this.router.navigate(['/']);
  }
}
