import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Subject, debounceTime, distinctUntilChanged } from 'rxjs';
import { SupabaseService } from '../supabase/supabase.service';
import { Profile } from '../auth/profile.model';

@Component({
  selector: 'app-coaches',
  standalone: true,
  imports: [FormsModule, RouterLink],
  templateUrl: './coaches.component.html',
  styleUrl: './coaches.component.css',
})
export class CoachesComponent {
  private readonly supabase = inject(SupabaseService).client;
  private readonly destroyRef = inject(DestroyRef);
  private readonly query$ = new Subject<string>();

  query = '';
  readonly results = signal<Profile[]>([]);
  readonly loading = signal(false);
  readonly lastQuery = signal('');
  readonly total = signal<number | null>(null);
  readonly hasQuery = computed(() => this.lastQuery().length > 0);

  constructor() {
    this.query$
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((q) => void this.handleQuery(q));

    // Total approved coaches: fetched once on load, independent of search.
    void this.loadTotal();
  }

  onQueryChange(value: string): void {
    this.query = value;
    this.query$.next(value);
  }

  private async loadTotal(): Promise<void> {
    const { count } = await this.supabase
      .from('profiles')
      .select('*', { count: 'exact', head: true })
      .eq('role', 'coach')
      .eq('coach_status', 'approved');
    this.total.set(count ?? 0);
  }

  private async handleQuery(rawQuery: string): Promise<void> {
    const query = rawQuery.trim();
    this.lastQuery.set(query);

    // Empty input -> default state: no cards, only the total count line.
    if (!query) {
      this.results.set([]);
      this.loading.set(false);
      return;
    }

    await this.search(query);
  }

  private async search(query: string): Promise<void> {
    this.loading.set(true);
    try {
      const { data, error } = await this.supabase.rpc('search_coaches', { query });
      if (error) {
        console.error('Coach search failed:', error);
        this.results.set([]);
        return;
      }
      this.results.set((data as Profile[]) ?? []);
    } finally {
      this.loading.set(false);
    }
  }
}
