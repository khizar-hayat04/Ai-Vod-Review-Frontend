import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { BookingRequestDetailed } from '../coach/coaching.model';
import { SupabaseService } from '../supabase/supabase.service';

@Component({
  selector: 'app-my-requests',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './my-requests.component.html',
  styleUrl: './my-requests.component.css',
})
export class MyRequestsComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly supabase = inject(SupabaseService).client;

  readonly requests = signal<BookingRequestDetailed[]>([]);
  readonly loading = signal(true);

  async ngOnInit(): Promise<void> {
    const playerId = this.auth.user()?.id;
    if (!playerId) {
      this.loading.set(false);
      return;
    }
    const { data, error } = await this.supabase
      .from('booking_requests')
      .select('*, offer:coach_offers(*), coach:profiles!coach_id(display_name)')
      .eq('player_id', playerId)
      .order('created_at', { ascending: false });
    if (error) {
      console.error('Failed to load requests:', error);
    } else {
      this.requests.set((data as unknown as BookingRequestDetailed[]) ?? []);
    }
    this.loading.set(false);
  }
}
