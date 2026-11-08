import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AuthService } from '../auth/auth.service';
import { errorMessage } from '../supabase/supabase-error';
import {
  CoachTeamView,
  PlayerSearchHit,
  TEAM_MAX_PLAYERS,
  TeamMemberView,
} from '../teams/team.model';
import { TeamsService } from '../teams/teams.service';

interface InviteSlot {
  query: string;
  selected: PlayerSearchHit | null;
  suggestions: PlayerSearchHit[];
  searching: boolean;
  open: boolean;
}

@Component({
  selector: 'app-workspace-teams',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './workspace-teams.component.html',
  styleUrl: './workspace.component.css',
})
export class WorkspaceTeamsComponent implements OnInit, OnDestroy {
  private readonly auth = inject(AuthService);
  private readonly teams = inject(TeamsService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly coachId = signal<string | null>(null);

  readonly coachTeams = signal<CoachTeamView[]>([]);
  readonly teamsLoading = signal(false);
  readonly teamsError = signal<string | null>(null);
  readonly showRegisterForm = signal(false);
  readonly registering = signal(false);
  readonly registerError = signal<string | null>(null);
  readonly teamName = signal('');
  readonly logoFile = signal<File | null>(null);
  readonly logoUploading = signal(false);
  readonly inviteSlots = signal<InviteSlot[]>(this.emptySlots());

  /** When set, My Teams shows this team's management detail. */
  readonly selectedTeamId = signal<string | null>(null);
  readonly detailActionError = signal<string | null>(null);
  readonly detailBusy = signal(false);
  /** Player id being replaced; null = fill an open roster slot. */
  readonly replaceTargetId = signal<string | null>(null);
  readonly showDetailInvite = signal(false);
  readonly detailInviteQuery = signal('');
  readonly detailInviteSelected = signal<PlayerSearchHit | null>(null);
  readonly detailSuggestions = signal<PlayerSearchHit[]>([]);
  readonly detailSearching = signal(false);
  readonly detailSuggestOpen = signal(false);

  private teamsChannel: RealtimeChannel | null = null;
  private searchTimers: Record<number, ReturnType<typeof setTimeout> | undefined> = {};
  private searchSeq = 0;
  private detailSearchTimer: ReturnType<typeof setTimeout> | undefined;
  private detailSearchSeq = 0;

  ngOnInit(): void {
    void this.load();
  }

  ngOnDestroy(): void {
    void this.teams.removeChannel(this.teamsChannel);
    this.teamsChannel = null;
    for (const t of Object.values(this.searchTimers)) {
      if (t) clearTimeout(t);
    }
    if (this.detailSearchTimer) clearTimeout(this.detailSearchTimer);
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const coachId = this.auth.user()?.id ?? null;
    this.coachId.set(coachId);
    if (!coachId) {
      this.error.set('You must be signed in as a coach.');
      this.loading.set(false);
      return;
    }
    try {
      await this.loadTeams(coachId);
      this.bindTeamsRealtime(coachId);
      const manageId = this.route.snapshot.queryParamMap.get('manage');
      if (manageId) {
        this.openTeamDetail(manageId);
      } else if (this.route.snapshot.queryParamMap.get('register') === '1') {
        this.openRegisterForm();
      }
    } catch (err) {
      console.error('[workspace-teams] load failed', err);
      this.error.set(errorMessage(err, 'Failed to load teams.'));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadTeams(coachId: string): Promise<void> {
    this.teamsLoading.set(true);
    this.teamsError.set(null);
    try {
      const list = await this.teams.listCoachTeams(coachId);
      this.coachTeams.set(list);
      const selectedId = this.selectedTeamId();
      if (selectedId && !list.some((t) => t.id === selectedId)) {
        this.closeTeamDetail();
      }
    } catch (err) {
      console.warn('[workspace-teams] teams load failed', err);
      this.teamsError.set(errorMessage(err, 'Could not load teams.'));
    } finally {
      this.teamsLoading.set(false);
    }
  }

  selectedTeam(): CoachTeamView | null {
    const id = this.selectedTeamId();
    if (!id) return null;
    return this.coachTeams().find((t) => t.id === id) ?? null;
  }

  openTeamDetail(teamId: string): void {
    this.selectedTeamId.set(teamId);
    this.showRegisterForm.set(false);
    this.cancelDetailInvite();
    this.detailActionError.set(null);
  }

  openAnalysis(teamId: string): void {
    void this.router.navigate(['/workspace/teams', teamId, 'analysis']);
  }

  closeTeamDetail(): void {
    this.selectedTeamId.set(null);
    this.cancelDetailInvite();
    this.detailActionError.set(null);
  }

  statusLabel(status: TeamMemberView['status']): string {
    if (status === 'accepted') return 'Accepted';
    if (status === 'declined') return 'Declined';
    return 'Invited';
  }

  openSlots(team: CoachTeamView): number {
    return Math.max(0, TEAM_MAX_PLAYERS - team.members.length);
  }

  startReplaceInvite(member: TeamMemberView): void {
    this.replaceTargetId.set(member.playerId);
    this.showDetailInvite.set(true);
    this.detailActionError.set(null);
    this.detailInviteQuery.set('');
    this.detailInviteSelected.set(null);
    this.detailSuggestions.set([]);
    this.detailSuggestOpen.set(false);
  }

  startAddInvite(): void {
    this.replaceTargetId.set(null);
    this.showDetailInvite.set(true);
    this.detailActionError.set(null);
    this.detailInviteQuery.set('');
    this.detailInviteSelected.set(null);
    this.detailSuggestions.set([]);
    this.detailSuggestOpen.set(false);
  }

  cancelDetailInvite(): void {
    this.showDetailInvite.set(false);
    this.replaceTargetId.set(null);
    this.detailInviteQuery.set('');
    this.detailInviteSelected.set(null);
    this.detailSuggestions.set([]);
    this.detailSuggestOpen.set(false);
    this.detailSearching.set(false);
    if (this.detailSearchTimer) clearTimeout(this.detailSearchTimer);
  }

  onDetailInviteQuery(value: string): void {
    this.detailInviteQuery.set(value);
    this.detailInviteSelected.set(null);
    if (this.detailSearchTimer) clearTimeout(this.detailSearchTimer);
    this.detailSearching.set(true);
    this.detailSuggestOpen.set(true);
    const seq = ++this.detailSearchSeq;
    this.detailSearchTimer = setTimeout(() => {
      void this.runDetailPlayerSearch(value.trim(), seq);
    }, 220);
  }

  onDetailInviteFocus(): void {
    if (this.detailInviteSelected()) return;
    this.detailSearching.set(true);
    this.detailSuggestOpen.set(true);
    const seq = ++this.detailSearchSeq;
    void this.runDetailPlayerSearch(this.detailInviteQuery().trim(), seq);
  }

  private async runDetailPlayerSearch(query: string, seq: number): Promise<void> {
    try {
      const hits = await this.teams.searchPlayers(query);
      if (seq !== this.detailSearchSeq) return;
      const team = this.selectedTeam();
      const taken = new Set(team?.members.map((m) => m.playerId) ?? []);
      const replaceId = this.replaceTargetId();
      if (replaceId) taken.delete(replaceId);
      this.detailSuggestions.set(hits.filter((h) => !taken.has(h.id)));
      this.detailSearching.set(false);
      this.detailSuggestOpen.set(true);
    } catch (err) {
      console.warn('[workspace-teams] detail player search failed', err);
      if (seq !== this.detailSearchSeq) return;
      this.detailSuggestions.set([]);
      this.detailSearching.set(false);
    }
  }

  selectDetailPlayer(hit: PlayerSearchHit): void {
    this.detailInviteSelected.set(hit);
    this.detailInviteQuery.set(hit.display_name);
    this.detailSuggestions.set([]);
    this.detailSuggestOpen.set(false);
    this.detailSearching.set(false);
  }

  closeDetailSuggestions(): void {
    setTimeout(() => this.detailSuggestOpen.set(false), 120);
  }

  async submitDetailInvite(): Promise<void> {
    const team = this.selectedTeam();
    const player = this.detailInviteSelected();
    const coachId = this.coachId();
    if (!team || !player || !coachId || this.detailBusy()) return;

    this.detailBusy.set(true);
    this.detailActionError.set(null);
    try {
      await this.teams.invitePlayer({
        teamId: team.id,
        playerId: player.id,
        replacePlayerId: this.replaceTargetId(),
      });
      this.cancelDetailInvite();
      await this.loadTeams(coachId);
    } catch (err) {
      console.error('[workspace-teams] detail invite failed', err);
      this.detailActionError.set(errorMessage(err, 'Could not send invite.'));
    } finally {
      this.detailBusy.set(false);
    }
  }

  async removeAcceptedMember(member: TeamMemberView): Promise<void> {
    const team = this.selectedTeam();
    const coachId = this.coachId();
    if (!team || !coachId || this.detailBusy()) return;
    if (member.status !== 'accepted') return;

    const ok = window.confirm(
      `Remove ${member.displayName} from ${team.teamName}? They will lose team membership on their profile.`
    );
    if (!ok) return;

    this.detailBusy.set(true);
    this.detailActionError.set(null);
    try {
      await this.teams.removeMember(team.id, member.playerId);
      await this.loadTeams(coachId);
    } catch (err) {
      console.error('[workspace-teams] remove member failed', err);
      this.detailActionError.set(errorMessage(err, 'Could not remove member.'));
    } finally {
      this.detailBusy.set(false);
    }
  }

  private bindTeamsRealtime(coachId: string): void {
    void this.teams.removeChannel(this.teamsChannel);
    this.teamsChannel = this.teams.subscribeCoachTeamMembers(coachId, () => {
      void this.loadTeams(coachId);
    });
  }

  openRegisterForm(): void {
    this.showRegisterForm.set(true);
    this.registerError.set(null);
    this.teamName.set('');
    this.logoFile.set(null);
    this.inviteSlots.set(this.emptySlots());
  }

  cancelRegisterForm(): void {
    this.showRegisterForm.set(false);
    this.registerError.set(null);
    this.teamName.set('');
    this.logoFile.set(null);
    this.inviteSlots.set(this.emptySlots());
  }

  onTeamName(value: string): void {
    this.teamName.set(value);
  }

  onLogoSelected(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0] ?? null;
    this.registerError.set(file && file.type !== 'image/png' ? 'Team logos must be PNG files.' : null);
    this.logoFile.set(file?.type === 'image/png' ? file : null);
  }

  async uploadTeamLogo(team: CoachTeamView, event: Event): Promise<void> {
    const file = (event.target as HTMLInputElement).files?.[0] ?? null;
    if (!file || this.logoUploading()) return;
    if (file.type !== 'image/png') {
      this.detailActionError.set('Team logos must be PNG files.');
      return;
    }
    this.logoUploading.set(true);
    this.detailActionError.set(null);
    try {
      await this.teams.uploadLogo(team.id, file);
      const coachId = this.coachId();
      if (coachId) await this.loadTeams(coachId);
    } catch (err) {
      this.detailActionError.set(errorMessage(err, 'Could not upload team logo.'));
    } finally {
      this.logoUploading.set(false);
    }
  }

  onSlotFocus(index: number): void {
    const slot = this.inviteSlots()[index];
    if (!slot || slot.selected) return;
    this.patchSlot(index, { open: true, searching: true });
    const seq = ++this.searchSeq;
    void this.runPlayerSearch(index, slot.query.trim(), seq);
  }

  onSlotQuery(index: number, value: string): void {
    const slots = this.inviteSlots().map((s, i) =>
      i === index
        ? { ...s, query: value, selected: null, open: true }
        : s
    );
    this.inviteSlots.set(slots);

    if (this.searchTimers[index]) clearTimeout(this.searchTimers[index]);
    const q = value.trim();
    this.patchSlot(index, { searching: true, open: true });
    const seq = ++this.searchSeq;
    this.searchTimers[index] = setTimeout(() => {
      void this.runPlayerSearch(index, q, seq);
    }, 220);
  }

  private async runPlayerSearch(
    index: number,
    query: string,
    seq: number
  ): Promise<void> {
    try {
      const hits = await this.teams.searchPlayers(query);
      if (seq !== this.searchSeq) return;
      const taken = new Set(
        this.inviteSlots()
          .map((s) => s.selected?.id)
          .filter((id): id is string => !!id)
      );
      const filtered = hits.filter((h) => !taken.has(h.id));
      this.patchSlot(index, {
        suggestions: filtered,
        searching: false,
        open: true,
      });
    } catch (err) {
      console.warn('[workspace-teams] player search failed', err);
      if (seq !== this.searchSeq) return;
      this.patchSlot(index, { suggestions: [], searching: false });
    }
  }

  selectPlayer(index: number, hit: PlayerSearchHit): void {
    const slots = this.inviteSlots().map((s, i) => {
      if (i !== index) return s;
      return {
        ...s,
        selected: hit,
        query: hit.display_name,
        suggestions: [],
        open: false,
        searching: false,
      };
    });
    this.inviteSlots.set(slots);
  }

  clearSlot(index: number): void {
    this.patchSlot(index, {
      query: '',
      selected: null,
      suggestions: [],
      open: false,
      searching: false,
    });
  }

  closeSuggestions(index: number): void {
    // Delay so mousedown on a suggestion can fire first.
    setTimeout(() => this.patchSlot(index, { open: false }), 120);
  }

  async submitRegister(): Promise<void> {
    const coachId = this.coachId();
    if (!coachId || this.registering()) return;

    const playerIds = this.inviteSlots()
      .map((s) => s.selected?.id)
      .filter((id): id is string => !!id);

    this.registering.set(true);
    this.registerError.set(null);
    try {
      await this.teams.registerTeam({
        coachId,
        teamName: this.teamName(),
        playerIds,
        logo: this.logoFile(),
      });
      this.showRegisterForm.set(false);
      this.teamName.set('');
      this.logoFile.set(null);
      this.inviteSlots.set(this.emptySlots());
      await this.loadTeams(coachId);
    } catch (err) {
      console.error('[workspace-teams] register team failed', err);
      this.registerError.set(errorMessage(err, 'Could not register team.'));
    } finally {
      this.registering.set(false);
    }
  }

  memberStatusSummary(team: CoachTeamView): string {
    const parts: string[] = [];
    if (team.acceptedCount) {
      parts.push(
        `${team.acceptedCount} accepted`
      );
    }
    if (team.pendingCount) {
      parts.push(`${team.pendingCount} pending`);
    }
    if (team.declinedCount) {
      parts.push(`${team.declinedCount} declined`);
    }
    return parts.length ? parts.join(', ') : 'No members';
  }

  initial(name: string): string {
    const t = name.trim();
    return t ? t.charAt(0).toUpperCase() : '?';
  }

  private emptySlots(): InviteSlot[] {
    return Array.from({ length: TEAM_MAX_PLAYERS }, () => ({
      query: '',
      selected: null,
      suggestions: [],
      searching: false,
      open: false,
    }));
  }

  private patchSlot(index: number, patch: Partial<InviteSlot>): void {
    this.inviteSlots.set(
      this.inviteSlots().map((s, i) => (i === index ? { ...s, ...patch } : s))
    );
  }
}
