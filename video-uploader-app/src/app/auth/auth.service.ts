import { Injectable, computed, inject, signal } from '@angular/core';
import { User } from '@supabase/supabase-js';
import { SupabaseService } from '../supabase/supabase.service';
import { Profile, UserRole } from './profile.model';

interface SignUpArgs {
  email: string;
  password: string;
  displayName: string;
  role: UserRole;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly supabase = inject(SupabaseService).client;

  readonly user = signal<User | null>(null);
  readonly profile = signal<Profile | null>(null);
  readonly initializing = signal(true);

  readonly isLoggedIn = computed(() => this.user() !== null);
  readonly role = computed<UserRole | null>(() => this.profile()?.role ?? null);

  constructor() {
    void this.init();
  }

  private async init(): Promise<void> {
    const { data } = await this.supabase.auth.getSession();
    if (data.session?.user) {
      this.user.set(data.session.user);
      await this.loadProfile(data.session.user.id);
    }

    this.supabase.auth.onAuthStateChange(async (_event, session) => {
      const nextUser = session?.user ?? null;
      this.user.set(nextUser);
      if (nextUser) {
        await this.loadProfile(nextUser.id);
      } else {
        this.profile.set(null);
      }
    });

    this.initializing.set(false);
  }

  private async loadProfile(userId: string): Promise<void> {
    const { data } = await this.supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();
    this.profile.set((data as Profile) ?? null);
  }

  async signUp(args: SignUpArgs): Promise<void> {
    const { email, password, displayName, role } = args;

    const { data, error } = await this.supabase.auth.signUp({ email, password });
    if (error) throw error;

    const newUser = data.user;
    if (!newUser) {
      // Happens when email confirmation is ON (no active session yet).
      throw new Error(
        'No active session after signup. Disable "Confirm email" in Supabase Auth settings.'
      );
    }

    const { error: insertError } = await this.supabase.from('profiles').insert({
      id: newUser.id,
      email,
      display_name: displayName,
      role,
    });
    if (insertError) throw insertError;

    this.user.set(newUser);
    await this.loadProfile(newUser.id);
  }

  async login(email: string, password: string): Promise<void> {
    const { data, error } = await this.supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    this.user.set(data.user);
    await this.loadProfile(data.user.id);
  }

  async logout(): Promise<void> {
    await this.supabase.auth.signOut();
    this.user.set(null);
    this.profile.set(null);
  }

  async refreshProfile(): Promise<void> {
    const current = this.user();
    if (current) await this.loadProfile(current.id);
  }

  async getAccessToken(): Promise<string | null> {
    const { data, error } = await this.supabase.auth.getSession();
    if (error) throw error;
    return data.session?.access_token ?? null;
  }
}
