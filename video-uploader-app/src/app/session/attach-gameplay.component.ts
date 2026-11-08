import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Component, ElementRef, OnDestroy, OnInit, ViewChild, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { API_BASE_URL } from '../api.config';
import { errorMessage } from '../supabase/supabase-error';
import { ReviewSession } from '../sessions/session.model';
import { SessionsService } from '../sessions/sessions.service';
import { ResumableUploadService } from '../shared/resumable-upload.service';
import { YouTubeVideoSource } from './video-source';

@Component({
  selector: 'app-attach-gameplay',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './attach-gameplay.component.html',
  styleUrl: './attach-gameplay.component.css',
})
export class AttachGameplayComponent implements OnInit, OnDestroy {
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;
  @ViewChild('videoEl') videoEl?: ElementRef<HTMLVideoElement>;
  @ViewChild('youtubePreview') youtubePreview?: ElementRef<HTMLDivElement>;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly uploads = inject(ResumableUploadService);

  readonly loading = signal(true);
  readonly session = signal<ReviewSession | null>(null);
  readonly error = signal<string | null>(null);
  readonly selectedFile = signal<File | null>(null);
  readonly uploading = signal(false);
  readonly progress = signal(0);
  readonly videoUrl = signal<string | null>(null);
  readonly youtubeUrl = signal('');
  readonly youtubeVideoId = signal<string | null>(null);
  readonly draggingFile = signal(false);
  readonly sourceMode = signal<'file' | 'youtube'>('file');
  readonly loadingYouTube = signal(false);
  readonly saving = signal(false);
  readonly optionsOpen = signal(false);
  readonly notifying = signal(false);
  readonly notified = signal(false);
  readonly copied = signal(false);
  readonly actionError = signal<string | null>(null);
  private uploadSession: ReturnType<ResumableUploadService['createSession']> | null = null;
  private youtubeSource: YouTubeVideoSource | null = null;

  ngOnInit(): void {
    void this.load();
  }

  ngOnDestroy(): void {
    this.youtubeSource?.destroy();
    this.youtubeSource = null;
  }

  async load(): Promise<void> {
    const coachId = this.auth.user()?.id;
    const sessionId = this.route.snapshot.paramMap.get('sessionId');
    if (!coachId || !sessionId) {
      this.error.set('Missing session.');
      this.loading.set(false);
      return;
    }
    try {
      const row = await this.sessions.getSession(sessionId);
      if (!row || row.coach_id !== coachId || row.session_type !== 'live_watch') {
        throw new Error('Live Watch session not found.');
      }
      this.session.set(row);
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not open gameplay upload.'));
    } finally {
      this.loading.set(false);
    }
  }

  openPicker(): void {
    if (!this.uploading()) this.fileInput?.nativeElement.click();
  }

  onFileSelected(event: Event): void {
    const file = (event.target as HTMLInputElement).files?.[0] ?? null;
    this.setSelectedFile(file);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (!this.uploading()) this.draggingFile.set(true);
  }

  onDragLeave(event: DragEvent): void {
    event.preventDefault();
    this.draggingFile.set(false);
  }

  onFileDrop(event: DragEvent): void {
    event.preventDefault();
    this.draggingFile.set(false);
    if (this.uploading()) return;
    this.setSelectedFile(event.dataTransfer?.files?.[0] ?? null);
  }

  clearSelectedFile(): void {
    this.selectedFile.set(null);
    if (this.fileInput?.nativeElement) this.fileInput.nativeElement.value = '';
    this.error.set(null);
  }

  private setSelectedFile(file: File | null): void {
    this.selectedFile.set(file);
    this.videoUrl.set(null);
    this.youtubeVideoId.set(null);
    this.error.set(null);
  }

  selectMode(mode: 'file' | 'youtube'): void {
    this.sourceMode.set(mode);
    this.error.set(null);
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

  async loadYouTube(): Promise<void> {
    const id = this.extractYouTubeId(this.youtubeUrl());
    if (!id) {
      this.error.set('Paste a valid YouTube watch, youtu.be, or live link.');
      return;
    }
    this.loadingYouTube.set(true);
    this.error.set(null);
    this.selectedFile.set(null);
    if (this.fileInput?.nativeElement) this.fileInput.nativeElement.value = '';
    this.youtubeVideoId.set(id);
    await new Promise((resolve) => setTimeout(resolve));
    try {
      this.youtubeSource?.destroy();
      if (!this.youtubePreview?.nativeElement) throw new Error('YouTube preview is not ready.');
      this.youtubeSource = await YouTubeVideoSource.create(this.youtubePreview.nativeElement, id);
    } catch (err) {
      this.youtubeSource?.destroy();
      this.youtubeSource = null;
      this.youtubeVideoId.set(null);
      this.error.set("This video can't be embedded — try a different link, or download and upload the file instead.");
    } finally {
      this.loadingYouTube.set(false);
    }
  }

  upload(): void {
    const file = this.selectedFile();
    const sessionId = this.session()?.id;
    if (!file || !sessionId || this.uploading()) return;
    this.uploading.set(true);
    this.error.set(null);
    this.uploadSession = this.uploads.createSession({
      apiBaseUrl: API_BASE_URL,
      sessionId,
      file,
      onProgress: (value) => this.progress.set(value),
    });
    void this.uploadSession.start().then(
      (result) => {
        this.uploading.set(false);
        if (!result) return;
        const url = result.video_url || result.url;
        this.videoUrl.set(url.startsWith('http') ? url : `${API_BASE_URL}/sessions/${sessionId}/video/${url}`);
      },
      (err) => {
        this.uploading.set(false);
        this.error.set(errorMessage(err, 'Upload failed.'));
      }
    );
  }

  async confirm(): Promise<void> {
    const sessionId = this.session()?.id;
    const videoUrl = this.videoUrl();
    const youtubeVideoId = this.youtubeVideoId();
    if (!sessionId || (!videoUrl && !youtubeVideoId) || this.saving()) return;
    this.saving.set(true);
    this.error.set(null);
    try {
      if (youtubeVideoId) {
        await this.sessions.attachGameplayYouTube(sessionId, youtubeVideoId);
      } else if (videoUrl) {
        await this.sessions.attachGameplayVideo({ sessionId, videoUrl });
      }
      await this.openPostLoadOptions(sessionId);
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not save the gameplay attachment.'));
    } finally {
      this.saving.set(false);
    }
  }

  private async openPostLoadOptions(sessionId: string): Promise<void> {
    const transitioned = await this.sessions.transitionLiveWatchToTeamReview(sessionId);
    this.session.set(transitioned);
    this.optionsOpen.set(true);
  }

  async notifyTeam(): Promise<void> {
    const sessionId = this.session()?.id;
    if (!sessionId || this.notifying() || this.notified()) return;
    this.notifying.set(true);
    this.actionError.set(null);
    try {
      await this.sessions.sendTeamReviewSessionInvites(sessionId, { liveWatchUpload: true });
      this.notified.set(true);
    } catch (err) {
      this.actionError.set(errorMessage(err, 'Could not notify the team.'));
    } finally {
      this.notifying.set(false);
    }
  }

  async copySessionLink(): Promise<void> {
    const sessionId = this.session()?.id;
    if (!sessionId || typeof window === 'undefined') return;
    const link = `${window.location.origin}/session/${sessionId}/watch`;
    try {
      await navigator.clipboard.writeText(link);
      this.copied.set(true);
      window.setTimeout(() => this.copied.set(false), 1800);
    } catch (err) {
      this.actionError.set(errorMessage(err, 'Could not copy the session link.'));
    }
  }

  async proceedToReview(): Promise<void> {
    const sessionId = this.session()?.id;
    if (sessionId) await this.router.navigate(['/session', sessionId, 'host-live']);
  }

  async returnToAnalysis(): Promise<void> {
    const teamId = this.session()?.team_id;
    if (teamId) await this.router.navigate(['/workspace/teams', teamId, 'analysis']);
    else await this.router.navigate(['/workspace/teams']);
  }
}