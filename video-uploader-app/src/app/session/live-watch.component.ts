import { Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { SessionNotesService, SessionNoteCategory } from '../sessions/session-notes.service';
import { SessionsService } from '../sessions/sessions.service';
import { TeamMemberView } from '../teams/team.model';
import { TeamsService } from '../teams/teams.service';
import { errorMessage } from '../supabase/supabase-error';
import { formatElapsedMmSs } from './session-timer';
import { TwitchVideoSource, YouTubeVideoSource } from './video-source';

type TagCategory = SessionNoteCategory;

interface LiveWatchTag {
  id: string;
  playerId: string | null;
  teamWide: boolean;
  playerName: string;
  category: TagCategory;
  text: string;
  timestamp: number;
}

@Component({
  selector: 'app-live-watch',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './live-watch.component.html',
  styleUrl: './live-watch.component.css',
})
export class LiveWatchComponent implements OnInit, OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly notes = inject(SessionNotesService);
  private readonly teams = inject(TeamsService);
  @ViewChild('liveStreamHost') liveStreamHost?: ElementRef<HTMLDivElement>;

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly teamName = signal('');
  readonly teamId = signal<string | null>(null);
  readonly roster = signal<TeamMemberView[]>([]);
  readonly category = signal<TagCategory>('mistake');
  readonly noteText = signal('');
  readonly attributionOpen = signal(false);
  readonly pendingNoteText = signal('');
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);
  readonly ending = signal(false);
  readonly canceling = signal(false);
  readonly paused = signal(false);
  readonly restarting = signal(false);
  readonly historyView = signal(false);
  readonly gameplayAttached = signal(false);
  readonly savedModalOpen = signal(false);
  readonly cancelModalOpen = signal(false);
  readonly tags = signal<LiveWatchTag[]>([]);
  readonly elapsedSec = signal(0);
  readonly startOffsetSec = signal(0);
  readonly sessionDurationSec = signal(0);
  readonly setupRequired = signal(false);
  readonly startMinutesInput = signal('00');
  readonly startSecondsInput = signal('00');
  readonly starting = signal(false);
  readonly streamModalOpen = signal(false);
  readonly youtubeStreamUrl = signal('');
  readonly twitchStreamUrl = signal('');
  readonly liveStreamVideoId = signal<string | null>(null);
  readonly liveStreamChannel = signal<string | null>(null);
  readonly liveStreamOpen = computed(() => !!this.liveStreamVideoId() || !!this.liveStreamChannel());
  readonly loadingLiveStream = signal(false);
  readonly liveStreamError = signal<string | null>(null);
  readonly streamMuted = signal(false);
  readonly tagConfirmation = signal<string | null>(null);
  readonly timerHelpOpen = signal(false);
  readonly tagHelpAutoOpen = signal(false);
  readonly timerHelpBelow = signal(false);
  readonly tagHelpBelow = signal(false);
  private sessionStartGuidanceShown = false;

  private sessionId: string | null = null;
  private startedAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private liveStreamSource: YouTubeVideoSource | TwitchVideoSource | null = null;
  private liveStreamLoadVersion = 0;
  private tagConfirmationTimer: ReturnType<typeof setTimeout> | null = null;

  ngOnInit(): void {
    void this.load();
  }

  ngOnDestroy(): void {
    this.stopTimer();
    this.liveStreamSource?.destroy();
    if (this.tagConfirmationTimer != null) clearTimeout(this.tagConfirmationTimer);
  }

  elapsedLabel(): string {
    return formatElapsedMmSs(this.elapsedSec());
  }
  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const coachId = this.auth.user()?.id;
    const sessionId = this.route.snapshot.paramMap.get('sessionId');
    const historyView = this.route.snapshot.queryParamMap.get('history') === '1';
    const setupRequired = this.route.snapshot.queryParamMap.get('setup') === '1';
    this.historyView.set(historyView);
    this.setupRequired.set(!historyView && setupRequired);
    this.sessionId = sessionId;
    if (!coachId || !sessionId) {
      this.error.set('Missing session.');
      this.loading.set(false);
      return;
    }

    try {
      const session = await this.sessions.getSession(sessionId);
      if (!session || session.coach_id !== coachId) {
        this.error.set('Session not found.');
        this.loading.set(false);
        return;
      }
      if (session.session_type !== 'live_watch') {
        this.error.set('This is not a Live Watch session.');
        this.loading.set(false);
        return;
      }
      this.gameplayAttached.set(!!session.video_url);
      this.startOffsetSec.set(Math.max(0, session.start_offset_seconds ?? 0));
      this.sessionDurationSec.set(
        this.coachingDuration(session.duration_seconds)
      );
      this.setTimeSegmentInputs(this.startOffsetSec());
      if (!historyView && setupRequired) this.elapsedSec.set(this.startOffsetSec());
      if (!session.team_id) {
        this.error.set('This Live Watch session has no team.');
        this.loading.set(false);
        return;
      }

      const team = await this.teams.getCoachTeam(coachId, session.team_id);
      if (!team) {
        this.error.set('Team not found.');
        this.loading.set(false);
        return;
      }

      const accepted = team.members.filter((m) => m.status === 'accepted');
      this.teamId.set(team.id);
      this.teamName.set(team.teamName);
      this.roster.set(accepted);

      const savedNotes = await this.notes.listForSession(sessionId);
      this.tags.set(
        savedNotes
          .filter((note) => note.category === 'mistake' || note.category === 'good_play' || note.category === 'question')
          .map((note) => ({
            id: note.id,
            playerId: note.player_id,
            teamWide: note.team_wide,
            playerName: note.team_wide
              ? 'Whole Team'
              : note.player_display_name || (note.player_id ? 'Player' : 'None'),
            category: note.category as TagCategory,
            text: note.text || '',
            timestamp: note.video_timestamp,
          }))
            .sort((left, right) => left.timestamp - right.timestamp)
      );

      if (historyView) {
        this.stopTimer();
        this.elapsedSec.set(
          Math.max(0, (session.duration_seconds ?? 0) + this.startOffsetSec())
        );
      } else if (!setupRequired) {
        this.startTimer(true);
      }
    } catch (err) {
      console.error('[live-watch] load failed', err);
      this.error.set(errorMessage(err, 'Failed to open Live Watch.'));
    } finally {
      this.loading.set(false);
    }
  }

  async beginSession(): Promise<void> {
    if (this.starting()) return;
    const offset = this.parseTime(`${this.startMinutesInput() || '00'}:${this.startSecondsInput() || '00'}`);
    if (offset == null) {
      this.saveError.set('Enter the broadcast start time as mm:ss or hh:mm:ss.');
      return;
    }
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.starting.set(true);
    this.saveError.set(null);
    try {
      await this.sessions.setLiveWatchStartOffset(sessionId, offset);
      this.startOffsetSec.set(offset);
      this.setupRequired.set(false);
      this.startTimer(true);
      this.showSessionStartGuidance();
      if (this.liveStreamVideoId()) {
        await new Promise((resolve) => setTimeout(resolve));
        await this.initializeLiveStream(this.liveStreamVideoId(), this.liveStreamChannel());
      }
    } catch (err) {
      this.saveError.set(errorMessage(err, 'Could not save the match start time.'));
    } finally {
      this.starting.set(false);
    }
  }

  parseTime(value: string): number | null {
    if (!value.trim()) return 0;
    const parts = value.trim().split(':').map((part) => Number(part));
    if (
      parts.length < 1 ||
      parts.length > 3 ||
      parts.some((part) => !Number.isFinite(part) || part < 0) ||
      (parts.length > 1 && parts.slice(1).some((part) => part >= 60))
    ) return null;
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }

  formatOffset(seconds: number): string {
    const total = Math.max(0, Math.floor(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  adjustStartTime(deltaSeconds: number): void {
    if (!this.setupRequired() || this.starting()) return;
    const offset = Math.max(0, this.startOffsetSec() + deltaSeconds);
    this.startOffsetSec.set(offset);
    this.setTimeSegmentInputs(offset);
    this.elapsedSec.set(offset);
  }

  private showSessionStartGuidance(): void {
    if (this.sessionStartGuidanceShown) return;
    this.sessionStartGuidanceShown = true;
    setTimeout(() => {
      this.positionTimerHelp(document.querySelector('.timer-help-wrap'));
      this.positionTagHelp(document.querySelector('.tag-help'));
      this.timerHelpOpen.set(true);
      this.tagHelpAutoOpen.set(true);
    });
  }

  dismissTimerHelp(): void {
    this.timerHelpOpen.set(false);
  }

  dismissTagHelp(): void {
    this.tagHelpAutoOpen.set(false);
  }

  positionTimerHelp(target: EventTarget | null): void {
    const element = target as HTMLElement | null;
    if (element) this.timerHelpBelow.set(element.getBoundingClientRect().top < 120);
  }

  positionTagHelp(target: EventTarget | null): void {
    const element = target as HTMLElement | null;
    if (element) this.tagHelpBelow.set(element.getBoundingClientRect().top < 120);
  }

  @HostListener('document:click', ['$event'])
  dismissStartGuidanceOnOutsideClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (target?.closest('.timer-help-wrap, .tag-help')) return;
    this.timerHelpOpen.set(false);
    this.tagHelpAutoOpen.set(false);
  }

  selectTimeSegment(event: MouseEvent): void {
    const element = event.currentTarget as HTMLElement;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(element);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  updateTimeSegment(segment: 'minutes' | 'seconds', event: Event): void {
    const element = event.currentTarget as HTMLElement;
    const digits = element.textContent?.replace(/\D/g, '').slice(0, 2) ?? '';
    if (segment === 'minutes') {
      this.startMinutesInput.set(digits);
    } else {
      this.startSecondsInput.set(digits);
    }
  }

  commitTimeSegment(segment: 'minutes' | 'seconds', event: Event): void {
    const element = event.currentTarget as HTMLElement;
    const rawValue = element.textContent?.replace(/\D/g, '') ?? '';
    const numericValue = Number(rawValue || 0);
    const value = segment === 'seconds' ? Math.min(59, numericValue) : Math.min(99, numericValue);
    const formatted = String(value).padStart(2, '0');
    element.textContent = formatted;
    if (segment === 'minutes') {
      this.startMinutesInput.set(formatted);
    } else {
      this.startSecondsInput.set(formatted);
    }
    this.syncStartOffsetFromSegments();
  }

  confirmTimeSegment(event: Event): void {
    event.preventDefault();
    (event.currentTarget as HTMLElement).blur();
    this.beginSession();
  }

  private setTimeSegmentInputs(seconds: number): void {
    const total = Math.max(0, Math.floor(seconds));
    this.startMinutesInput.set(String(Math.floor(total / 60)).padStart(2, '0'));
    this.startSecondsInput.set(String(total % 60).padStart(2, '0'));
  }

  private syncStartOffsetFromSegments(): void {
    const minutes = Number(this.startMinutesInput() || 0);
    const seconds = Math.min(59, Number(this.startSecondsInput() || 0));
    const offset = minutes * 60 + seconds;
    this.startOffsetSec.set(offset);
    this.elapsedSec.set(offset);
    if (!this.setupRequired() && this.timer != null) {
      this.startedAt = Date.now() - offset * 1000;
    }
  }

  openStreamModal(): void {
    this.liveStreamError.set(null);
    this.streamModalOpen.set(true);
  }

  closeStreamModal(): void {
    this.liveStreamLoadVersion += 1;
    this.loadingLiveStream.set(false);
    this.streamModalOpen.set(false);
  }

  extractYouTubeId(value: string): string | null {
    try {
      const url = new URL(value.trim());
      if (url.hostname === 'youtu.be') return url.pathname.slice(1).split('/')[0] || null;
      if (url.hostname.endsWith('youtube.com')) {
        if (url.pathname === '/watch') return url.searchParams.get('v');
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts[0] === 'live' || parts[0] === 'embed') return parts[1] || null;
      }
    } catch {
      return null;
    }
    return null;
  }

  extractTwitchChannel(value: string): string | null {
    const trimmed = value.trim();
    if (/^[a-zA-Z0-9_]+$/.test(trimmed)) return trimmed;
    try {
      const url = new URL(trimmed);
      if (!url.hostname.toLowerCase().endsWith('twitch.tv')) return null;
      const channel = url.pathname.split('/').filter(Boolean)[0];
      return channel && /^[a-zA-Z0-9_]+$/.test(channel) ? channel : null;
    } catch {
      return null;
    }
  }

  async loadYouTubeStream(): Promise<void> {
    const youtubeId = this.extractYouTubeId(this.youtubeStreamUrl());
    if (!youtubeId) {
      this.liveStreamError.set("This video can't be embedded — try a different link.");
      return;
    }
    await this.loadStream(youtubeId, null);
  }

  async loadTwitchStream(): Promise<void> {
    const twitchChannel = this.extractTwitchChannel(this.twitchStreamUrl());
    if (!twitchChannel) {
      this.liveStreamError.set('Enter a valid Twitch channel name or twitch.tv channel link.');
      return;
    }
    await this.loadStream(null, twitchChannel);
  }

  private async loadStream(youtubeId: string | null, twitchChannel: string | null): Promise<void> {
    const loadVersion = ++this.liveStreamLoadVersion;
    this.loadingLiveStream.set(true);
    this.liveStreamError.set(null);
    this.liveStreamVideoId.set(youtubeId);
    this.liveStreamChannel.set(twitchChannel);
    await new Promise((resolve) => setTimeout(resolve));
    if (loadVersion !== this.liveStreamLoadVersion) return;
    try {
      await this.initializeLiveStream(youtubeId, twitchChannel);
      if (loadVersion !== this.liveStreamLoadVersion) {
        this.liveStreamSource?.destroy();
        this.liveStreamSource = null;
        return;
      }
      this.streamModalOpen.set(false);
      if (this.setupRequired()) {
        await this.beginSession();
      }
    } catch (err) {
      if (loadVersion !== this.liveStreamLoadVersion) return;
      console.error('[live-watch] stream load failed', err);
      this.liveStreamSource?.destroy();
      this.liveStreamSource = null;
      this.liveStreamVideoId.set(null);
      this.liveStreamChannel.set(null);
      const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
      this.liveStreamError.set(`This video can't be embedded${detail}`);
    } finally {
      if (loadVersion === this.liveStreamLoadVersion) this.loadingLiveStream.set(false);
    }
  }

  private async initializeLiveStream(id: string | null, channel: string | null): Promise<void> {
    this.liveStreamSource?.destroy();
    const host = this.liveStreamHost?.nativeElement;
    if (!host) throw new Error('Live stream host is not ready.');
    this.liveStreamSource = id
      ? await YouTubeVideoSource.create(host, id)
      : await TwitchVideoSource.create(host, channel!);
    this.liveStreamSource.onError((error) => {
      this.liveStreamError.set(error instanceof Error ? error.message : 'The Twitch channel is offline or unavailable.');
      this.liveStreamSource?.destroy();
      this.liveStreamSource = null;
      this.liveStreamVideoId.set(null);
      this.liveStreamChannel.set(null);
    });
    await this.liveStreamSource.play();
  }

  clearLiveStream(): void {
    this.liveStreamSource?.destroy();
    this.liveStreamSource = null;
    this.liveStreamVideoId.set(null);
    this.liveStreamChannel.set(null);
    this.liveStreamError.set(null);
    this.streamMuted.set(false);
  }

  toggleStreamMute(): void {
    if (!this.liveStreamSource) return;
    const isMuted = this.streamMuted();
    if (isMuted) {
      this.liveStreamSource.unMute();
    } else {
      this.liveStreamSource.mute();
    }
    this.streamMuted.set(!isMuted);
  }

  setCategory(category: TagCategory): void {
    this.category.set(category);
  }

  togglePlayback(): void {
    if (this.ending() || this.restarting()) return;
    if (this.setupRequired()) {
      void this.beginSession();
      return;
    }
    if (this.paused()) {
      this.paused.set(false);
      this.startTimer(false);
    } else {
      this.updateElapsed();
      this.paused.set(true);
      this.stopTimer();
    }
  }

  async restartSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.restarting() || this.ending()) return;

    this.restarting.set(true);
    this.saveError.set(null);
    try {
      await this.notes.deleteForSession(sessionId);
      this.tags.set([]);
      this.noteText.set('');
      this.attributionOpen.set(false);
      this.pendingNoteText.set('');
      this.elapsedSec.set(this.startOffsetSec());
      this.paused.set(false);
      this.startTimer(true);
    } catch (err) {
      console.error('[live-watch] restart failed', err);
      this.saveError.set(errorMessage(err, 'Could not restart the session.'));
    } finally {
      this.restarting.set(false);
    }
  }

  initial(name: string): string {
    const trimmed = name?.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() : '?';
  }

  timestampLabel(seconds: number): string {
    return formatElapsedMmSs(seconds);
  }

  sessionDurationLabel(): string {
    const seconds = this.sessionDurationSec();
    return `Session duration: ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  }

  private coachingDuration(value: number | null | undefined): number {
    const seconds = Number(value);
    return Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  }

  canAdd(): boolean {
    return !!this.noteText().trim() && !this.saving() && !this.ending() && !this.restarting();
  }

  canInstantAdd(): boolean {
    return !this.saving() && !this.ending() && !this.restarting();
  }

  async instantAdd(): Promise<void> {
    if (!this.canInstantAdd()) return;
    await this.saveTag(null, 'Team');
  }

  quickTag(category: TagCategory): void {
    this.setCategory(category);
  }

  async instantQuickTag(category: TagCategory): Promise<void> {
    this.setCategory(category);
    await this.instantAdd();
    this.tagConfirmation.set(category === 'good_play' ? 'Good Play logged' : 'Bad Play logged');
    if (this.tagConfirmationTimer != null) clearTimeout(this.tagConfirmationTimer);
    this.tagConfirmationTimer = setTimeout(() => this.tagConfirmation.set(null), 1600);
  }

  async addTag(): Promise<void> {
    const sessionId = this.sessionId;
    const text = this.noteText().trim() || null;
    if (!sessionId) {
      this.saveError.set('This session is not ready yet.');
      return;
    }
    if (this.saving() || this.restarting()) return;
    if (!text) {
      this.saveError.set('Enter a note before clicking Add.');
      return;
    }

    this.pendingNoteText.set(text);
    this.saveError.set(null);
    this.attributionOpen.set(true);
  }

  async removeTag(tag: LiveWatchTag, event: Event): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (this.saving() || this.restarting()) return;

    this.saving.set(true);
    this.saveError.set(null);
    try {
      await this.notes.deleteNote(tag.id);
      this.tags.update((list) => list.filter((item) => item.id !== tag.id));
    } catch (err) {
      console.error('[live-watch] delete tag failed', err);
      this.saveError.set(errorMessage(err, 'Could not delete tag.'));
    } finally {
      this.saving.set(false);
    }
  }

  cancelAttribution(): void {
    this.attributionOpen.set(false);
    this.pendingNoteText.set('');
  }

  async chooseAttribution(option: string): Promise<void> {
    const player = this.roster().find((member) => member.playerId === option);
    const playerId = player?.playerId ?? null;
    const teamWide = option === 'team';
    const playerName = player?.displayName ?? (teamWide ? 'Whole Team' : 'None');
    const text = this.pendingNoteText();
    if (!text) return;
    this.attributionOpen.set(false);
    this.pendingNoteText.set('');
    await this.saveTag(teamWide ? null : playerId, playerName, text, teamWide);
  }

  private async saveTag(playerId: string | null, playerName: string, text: string | null = null, teamWide = false): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.saving() || this.restarting()) return;

    const timestamp = this.elapsedSec();
    const category = this.category();
    const id = this.newId();

    this.saving.set(true);
    this.saveError.set(null);
    try {
      await this.notes.insertNote({
        id,
        sessionId,
        videoTimestamp: timestamp,
        category,
        text,
        playerId,
        teamWide,
      });
      this.tags.update((list) => [
        ...list,
        {
          id,
          playerId,
          teamWide,
          playerName,
          category,
          text: text ?? '',
          timestamp,
        },
      ]);
      this.noteText.set('');
    } catch (err) {
      console.error('[live-watch] tag failed', err);
      this.saveError.set(errorMessage(err, 'Could not save tag.'));
    } finally {
      this.saving.set(false);
    }
  }

  onNoteEnter(event: Event): void {
    event.preventDefault();
    void this.addTag();
  }

  async endSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.ending()) return;
    if (this.historyView()) {
      await this.router.navigate(['/workspace/teams', this.teamId(), 'analysis']);
      return;
    }
    this.ending.set(true);
    this.saveError.set(null);
    try {
      await this.sessions.saveCoachingDuration(
        sessionId,
        Math.max(0, this.elapsedSec() - this.startOffsetSec())
      );
      if (this.liveStreamVideoId()) {
        await this.sessions.attachGameplayYouTube(sessionId, this.liveStreamVideoId()!);
      }
      await this.sessions.updateStatus(sessionId, 'reviewing');
      this.stopTimer();
      this.savedModalOpen.set(true);
    } catch (err) {
      console.error('[live-watch] end failed', err);
      this.saveError.set(errorMessage(err, 'Could not end session.'));
      this.ending.set(false);
    }
  }

  async closePreStart(): Promise<void> {
    const teamId = this.teamId();
    await this.router.navigate(teamId ? ['/workspace/teams', teamId, 'analysis'] : ['/workspace/teams']);
  }

  requestCancelSession(): void {
    if (this.ending() || this.canceling() || this.historyView()) return;
    this.saveError.set(null);
    this.cancelModalOpen.set(true);
  }

  cancelCancelSession(): void {
    if (!this.canceling()) this.cancelModalOpen.set(false);
  }

  async confirmCancelSession(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || this.canceling()) return;

    this.canceling.set(true);
    this.saveError.set(null);
    try {
      await this.notes.deleteForSession(sessionId);
      await this.sessions.deleteSession(sessionId);
      this.stopTimer();
      const teamId = this.teamId();
      await this.router.navigate(teamId ? ['/workspace/teams', teamId, 'analysis'] : ['/workspace/teams']);
    } catch (err) {
      console.error('[live-watch] cancel failed', err);
      this.saveError.set(errorMessage(err, 'Could not discard the session.'));
      this.canceling.set(false);
    }
  }

  async uploadGameplayNow(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    await this.router.navigate(['/session', sessionId, 'attach-gameplay']);
  }

  async closeSavedModal(): Promise<void> {
    const teamId = this.teamId();
    this.savedModalOpen.set(false);
    if (teamId) {
      await this.router.navigate(['/workspace/teams', teamId, 'analysis']);
    } else {
      await this.router.navigate(['/workspace/teams']);
    }
  }

  async openGameplayAction(): Promise<void> {
    if (!this.sessionId) return;
    if (this.gameplayAttached()) {
      await this.router.navigate(['/session', this.sessionId, 'host-live']);
    } else {
      await this.router.navigate(['/session', this.sessionId, 'attach-gameplay']);
    }
  }

  private startTimer(reset: boolean): void {
    this.stopTimer();
    if (reset) this.elapsedSec.set(this.startOffsetSec());
    this.startedAt = Date.now() - this.elapsedSec() * 1000;
    this.timer = setInterval(() => {
      this.updateElapsed();
    }, 250);
  }

  private updateElapsed(): void {
    this.elapsedSec.set(Math.floor((Date.now() - this.startedAt) / 1000));
    const activeElement = document.activeElement;
    const editingTimer = activeElement instanceof HTMLElement && activeElement.matches('.active-time-segment, .time-segment');
    if (!this.setupRequired() && !editingTimer) this.setTimeSegmentInputs(this.elapsedSec());
  }

  private stopTimer(): void {
    if (this.timer != null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private newId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    } else {
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = Math.floor(Math.random() * 256);
      }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
}
