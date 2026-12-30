import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  Component,
  ElementRef,
  AfterViewChecked,
  OnDestroy,
  OnInit,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthService } from '../auth/auth.service';
import { API_BASE_URL } from '../api.config';
import { errorMessage } from '../supabase/supabase-error';
import { ReviewSession } from '../sessions/session.model';
import { SessionsService } from '../sessions/sessions.service';
import { ResumableUploadService } from '../shared/resumable-upload.service';
import { PrivateVideoAccessService } from '../shared/private-video-access.service';
import { YouTubeVideoSource } from './video-source';

@Component({
  selector: 'app-attach-gameplay',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './attach-gameplay.component.html',
  styleUrl: './attach-gameplay.component.css',
})
export class AttachGameplayComponent implements OnInit, OnDestroy, AfterViewChecked {
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;
  @ViewChild('videoEl') videoEl?: ElementRef<HTMLVideoElement>;
  @ViewChild('youtubePreview') youtubePreview?: ElementRef<HTMLDivElement>;

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly sessions = inject(SessionsService);
  private readonly uploads = inject(ResumableUploadService);
  private readonly privateVideoAccess = inject(PrivateVideoAccessService);

  readonly loading = signal(true);
  readonly session = signal<ReviewSession | null>(null);
  readonly error = signal<string | null>(null);
  readonly selectedFile = signal<File | null>(null);
  readonly uploading = signal(false);
  readonly progress = signal(0);
  readonly videoUrl = signal<string | null>(null);
  readonly videoReference = signal<string | null>(null);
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
  private youtubeSource: YouTubeVideoSource | null = null;
  private previewObjectUrl: string | null = null;
  private stopPrivateVideoAccess: (() => void) | null = null;
  private privateVideoAccessStarting = false;
  private privateVideoAccessFailed = false;
  private destroyed = false;

  ngOnInit(): void {
    void this.load();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.youtubeSource?.destroy();
    this.youtubeSource = null;
    this.stopPrivateVideoAccess?.();
    this.stopPrivateVideoAccess = null;
    this.revokePreviewObjectUrl();
  }

  ngAfterViewChecked(): void {
    const session = this.session();
    const reference = this.videoReference();
    const element = this.videoEl?.nativeElement;
    if (
      !session?.id ||
      !element ||
      !reference?.startsWith('r2://') ||
      session.video_url !== reference ||
      this.privateVideoAccessStarting ||
      this.stopPrivateVideoAccess ||
      this.privateVideoAccessFailed
    ) {
      return;
    }
    this.privateVideoAccessStarting = true;
    void this.privateVideoAccess.attach(
      session.id,
      reference,
      element,
      (message) => this.error.set(message)
    ).then(
      (stop) => {
        this.privateVideoAccessStarting = false;
        if (this.destroyed) stop();
        else this.stopPrivateVideoAccess = stop;
      },
      (error: unknown) => {
        this.privateVideoAccessStarting = false;
        this.privateVideoAccessFailed = true;
        if (!this.destroyed) {
          this.error.set(errorMessage(error, 'Could not load the saved private video.'));
        }
      }
    );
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
      if (row.video_url) {
        this.videoReference.set(row.video_url);
        this.videoUrl.set(row.video_url);
      }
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
    this.setSelectedFile(null);
    if (this.fileInput?.nativeElement) this.fileInput.nativeElement.value = '';
  }

  private setSelectedFile(file: File | null): void {
    this.revokePreviewObjectUrl();
    this.selectedFile.set(file);
    this.videoUrl.set(null);
    this.videoReference.set(null);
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
    this.revokePreviewObjectUrl();
    this.selectedFile.set(null);
    this.videoUrl.set(null);
    this.videoReference.set(null);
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

  async upload(): Promise<void> {
    const file = this.selectedFile();
    const sessionId = this.session()?.id;
    if (!file || !sessionId || this.uploading()) return;
    this.uploading.set(true);
    this.error.set(null);
    try {
      const accessToken = await this.auth.getAccessToken();
      if (!accessToken) throw new Error('You must be signed in to upload this video.');
      const uploadSession = this.uploads.createSession({
        apiBaseUrl: API_BASE_URL,
        sessionId,
        resourcePath: `/r2/sessions/${sessionId}`,
        file,
        authorizationToken: accessToken,
        directMultipart: true,
        onProgress: (value) => this.progress.set(value),
      });
      void uploadSession.start().then(
        (result) => {
          this.uploading.set(false);
          if (!result) return;
          const reference = result.video_url || result.url;
          this.videoReference.set(reference);
          this.previewObjectUrl = URL.createObjectURL(file);
          this.videoUrl.set(this.previewObjectUrl);
        },
        (err) => {
          this.uploading.set(false);
          this.error.set(errorMessage(err, 'Upload failed.'));
        }
      );
    } catch (err) {
      this.uploading.set(false);
      this.error.set(errorMessage(err, 'Could not authenticate this upload.'));
    }
  }

  async confirm(): Promise<void> {
    const sessionId = this.session()?.id;
    const videoReference = this.videoReference();
    const youtubeVideoId = this.youtubeVideoId();
    if (!sessionId || (!videoReference && !youtubeVideoId) || this.saving()) return;
    this.saving.set(true);
    this.error.set(null);
    try {
      if (youtubeVideoId) {
        await this.sessions.attachGameplayYouTube(sessionId, youtubeVideoId);
      } else if (videoReference) {
        await this.sessions.attachGameplayVideo({ sessionId, videoUrl: videoReference });
      }
      await this.openPostLoadOptions(sessionId);
      this.revokePreviewObjectUrl();
    } catch (err) {
      this.error.set(errorMessage(err, 'Could not save the gameplay attachment.'));
    } finally {
      this.saving.set(false);
    }
  }

  private revokePreviewObjectUrl(): void {
    if (this.previewObjectUrl) URL.revokeObjectURL(this.previewObjectUrl);
    this.previewObjectUrl = null;
  }

  get previewVideoUrl(): string | null {
    const url = this.videoUrl();
    return url?.startsWith('r2://') ? null : url;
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