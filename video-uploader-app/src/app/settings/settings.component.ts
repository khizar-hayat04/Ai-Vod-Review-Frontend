import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { errorMessage } from '../supabase/supabase-error';
import {
  GAME_KEYS,
  GameAccountsService,
  PlayerGameAccount,
  parseRiotId,
} from './game-accounts.service';
import { BaselineService } from '../sessions/baseline.service';

@Component({
  selector: 'app-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, AppHeaderComponent],
  templateUrl: './settings.component.html',
  styleUrl: './settings.component.css',
})
export class SettingsComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly gameAccounts = inject(GameAccountsService);
  private readonly baselines = inject(BaselineService);

  readonly isCoach = computed(() => this.auth.role() === 'coach');
  readonly isPlayer = computed(() => this.auth.role() === 'player');

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);

  readonly riotAccount = signal<PlayerGameAccount | null>(null);
  readonly riotIdDraft = signal('');
  readonly riotSaving = signal(false);
  readonly riotRemoving = signal(false);
  readonly riotSaved = signal(false);
  readonly riotError = signal<string | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    this.riotError.set(null);
    this.riotSaved.set(false);

    const userId = this.auth.user()?.id;
    if (!userId) {
      this.loadError.set('You must be signed in.');
      this.loading.set(false);
      return;
    }

    // Coaches do not link Riot IDs — skip game-account fetch.
    if (this.isCoach()) {
      this.loading.set(false);
      return;
    }

    try {
      const account = await this.gameAccounts.getAccount(userId, GAME_KEYS.valorant);
      this.riotAccount.set(account);
      this.riotIdDraft.set(account?.handle ?? '');
    } catch (err) {
      console.error('[settings] load game accounts failed', err);
      this.loadError.set(errorMessage(err, 'Failed to load your game accounts.'));
    } finally {
      this.loading.set(false);
    }
  }

  onRiotIdInput(value: string): void {
    this.riotIdDraft.set(value);
    this.riotSaved.set(false);
    this.riotError.set(null);
  }

  async saveRiotId(): Promise<void> {
    if (this.riotSaving()) return;

    const playerId = this.auth.user()?.id;
    if (!playerId) return;

    const riotId = parseRiotId(this.riotIdDraft());
    if (!riotId) {
      this.riotError.set('Enter your Riot ID as Name#TAG, for example Sentinel#EUW1.');
      return;
    }

    this.riotSaving.set(true);
    this.riotError.set(null);
    try {
      const saved = await this.gameAccounts.saveAccount(
        playerId,
        GAME_KEYS.valorant,
        `${riotId.gameName}#${riotId.tagLine}`
      );
      this.riotAccount.set(saved);
      this.riotIdDraft.set(saved.handle);
      this.riotSaved.set(true);
      // First session(s) may have happened before a Riot ID existed — backfill now.
      this.baselines.backfillForPlayer(playerId);
    } catch (err) {
      console.error('[settings] save Riot ID failed', err);
      this.riotError.set(errorMessage(err, 'Save failed.'));
    } finally {
      this.riotSaving.set(false);
    }
  }

  async removeRiotId(): Promise<void> {
    if (this.riotRemoving() || !this.riotAccount()) return;

    const playerId = this.auth.user()?.id;
    if (!playerId) return;
    if (!window.confirm('Unlink your Riot ID from this account?')) return;

    this.riotRemoving.set(true);
    this.riotError.set(null);
    try {
      await this.gameAccounts.removeAccount(playerId, GAME_KEYS.valorant);
      this.riotAccount.set(null);
      this.riotIdDraft.set('');
      this.riotSaved.set(false);
    } catch (err) {
      console.error('[settings] remove Riot ID failed', err);
      this.riotError.set(errorMessage(err, 'Could not unlink.'));
    } finally {
      this.riotRemoving.set(false);
    }
  }
}
