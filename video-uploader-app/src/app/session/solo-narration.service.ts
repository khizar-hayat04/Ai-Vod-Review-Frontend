import { Injectable, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import ysFixWebmDuration from 'fix-webm-duration';
import { SupabaseService } from '../supabase/supabase.service';
import { ResumableUploadService } from '../shared/resumable-upload.service';
import { API_BASE_URL } from '../api.config';
import { errorMessage } from '../supabase/supabase-error';

@Injectable({ providedIn: 'root' })
export class SoloNarrationService {
  readonly isRecording = signal(false);
  readonly isMuted = signal(false);
  readonly isPaused = signal(false);
  readonly recordingMs = signal(0);
  readonly error = signal<string | null>(null);

  private readonly supabase = inject(SupabaseService).client;
  private readonly http = inject(HttpClient);
  private readonly uploads = inject(ResumableUploadService);
  private recorder: MediaRecorder | null = null;
  private micStream: MediaStream | null = null;
  private captureCanvas: HTMLCanvasElement | null = null;
  private captureContext: CanvasRenderingContext2D | null = null;
  private visibleVideo: HTMLVideoElement | null = null;
  private captureSourceProvider: (() => HTMLVideoElement | null) | null = null;
  private drawOverlay: HTMLCanvasElement | null = null;
  private animationFrame: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private accumulatedMs = 0;
  private lastUnpausedAt = 0;
  private audioContext: AudioContext | null = null;
  private micGain: GainNode | null = null;
  private recordingDestination: MediaStreamAudioDestinationNode | null = null;
  private screenAudioStream: MediaStream | null = null;
  private screenSourceNode: MediaStreamAudioSourceNode | null = null;
  private screenGainNode: GainNode | null = null;
  private screenAudioEnabled = false;
  private pausedRecordingInputTracks: Map<MediaStreamTrack, boolean> | null = null;
  private uploadSession: ReturnType<ResumableUploadService['createSession']> | null = null;

  async start(
    sessionId: string,
    video: HTMLVideoElement,
    overlay: HTMLCanvasElement,
    captureSourceProvider?: () => HTMLVideoElement | null
  ): Promise<void> {
    if (this.recorder) return;
    if (!navigator.mediaDevices?.getUserMedia || window.isSecureContext === false) {
      throw new Error(
        'Microphone access requires HTTPS. Open this review through the Pages URL (or localhost during development), not the LAN IP.'
      );
    }
    if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) {
      throw new Error('This browser does not support solo recording capture.');
    }

    try {
      this.error.set(null);
      this.visibleVideo = video;
      this.captureSourceProvider = captureSourceProvider ?? null;
      this.drawOverlay = overlay;
      this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const width = Math.min(video.videoWidth || 1280, 1280);
      const height = Math.min(video.videoHeight || 720, 720);
      this.captureCanvas = document.createElement('canvas');
      this.captureCanvas.width = width;
      this.captureCanvas.height = height;
      this.captureContext = this.captureCanvas.getContext('2d');
      if (!this.captureContext) throw new Error('Could not create the solo recording canvas.');

      const audioContext = new AudioContext();
      const videoSource = audioContext.createMediaElementSource(video);
      const videoGain = audioContext.createGain();
      const micSource = audioContext.createMediaStreamSource(this.micStream);
      const micGain = audioContext.createGain();
      const destination = audioContext.createMediaStreamDestination();
      this.audioContext = audioContext;
      this.recordingDestination = destination;
      this.micGain = micGain;
      videoGain.gain.value = 0.25;
      micGain.gain.value = 1;
      videoSource.connect(videoGain);
      videoGain.connect(destination);
      videoGain.connect(audioContext.destination);
      micSource.connect(micGain);
      micGain.connect(destination);
      this.connectScreenAudio();

      const canvasStream = this.captureCanvas.captureStream(12);
      const audioTrack = destination.stream.getAudioTracks()[0];
      const videoTrack = canvasStream.getVideoTracks()[0];
      console.log('[solo-narration] MediaStream tracks attached:', {
        videoTrackCount: canvasStream.getVideoTracks().length,
        audioTrackCount: destination.stream.getAudioTracks().length,
      });
      if (!audioTrack || !videoTrack) throw new Error('Could not create the solo recording media tracks.');
      const mimeType = this.pickMimeType();
      const stream = new MediaStream([videoTrack, audioTrack]);
      this.recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      this.chunks = [];
      this.startedAt = Date.now();
      this.lastUnpausedAt = Date.now();
      this.accumulatedMs = 0;
      this.isPaused.set(false);
      this.recordingMs.set(0);
      this.recordFrame();
      this.recordingMs.set(this.elapsedRecordingMs());
      this.startRecordingTimer();
      this.recorder.ondataavailable = (event) => {
        if (event.data.size > 0) this.chunks.push(event.data);
      };
      this.recorder.start(5000);
      this.isRecording.set(true);
      this.isMuted.set(false);
      const { error } = await this.supabase
        .from('sessions')
        .update({ narration_status: 'recording' })
        .eq('id', sessionId)
        .eq('session_type', 'solo_recording');
      if (error) throw error;
    } catch (error) {
      this.release();
      const message = errorMessage(error, 'Unknown recording error.');
      this.error.set(message);
      throw new Error(`Solo recording could not start: ${message}`);
    }
  }

  toggleMute(): void {
    if (!this.micGain || !this.recorder) return;
    this.isMuted.update((muted) => {
      const next = !muted;
      this.micGain!.gain.value = next ? 0 : 1;
      return next;
    });
  }

  setScreenShareAudio(stream: MediaStream | null, enabled = false): boolean {
    this.disconnectScreenAudio();
    this.screenAudioStream = stream;
    this.screenAudioEnabled = enabled;
    if (!stream) return false;
    const hasAudio = stream.getAudioTracks().length > 0;
    if (hasAudio) this.connectScreenAudio();
    return hasAudio;
  }

  setScreenAudioEnabled(enabled: boolean): void {
    this.screenAudioEnabled = enabled;
    if (this.screenGainNode) this.screenGainNode.gain.value = enabled ? 0.25 : 0;
  }

  pause(): void {
    if (!this.recorder || this.recorder.state !== 'recording' || this.isPaused()) return;
    try {
      this.recorder.pause();
    } catch (e) {
      console.warn('[solo-narration] MediaRecorder pause error', e);
      return;
    }
    this.pauseRecordingInputs();
    const now = Date.now();
    this.accumulatedMs += (now - this.lastUnpausedAt);
    this.recordingMs.set(this.accumulatedMs);
    this.isPaused.set(true);
    if (this.timer != null) clearInterval(this.timer);
    this.timer = null;
  }

  resume(): void {
    if (!this.recorder || this.recorder.state !== 'paused' || !this.isPaused()) return;
    try {
      this.recorder.resume();
    } catch (e) {
      console.warn('[solo-narration] MediaRecorder resume error', e);
      return;
    }
    this.resumeRecordingInputs();
    this.lastUnpausedAt = Date.now();
    this.isPaused.set(false);
    this.recordingMs.set(this.elapsedRecordingMs());
    this.startRecordingTimer();
  }

  /** Milliseconds of solo recording at this instant. Frozen while Pause Session is active. */
  elapsedRecordingMs(): number {
    if (this.isPaused() || this.lastUnpausedAt === 0) return this.accumulatedMs;
    return this.accumulatedMs + (Date.now() - this.lastUnpausedAt);
  }

  togglePause(): void {
    if (this.isPaused()) {
      this.resume();
    } else {
      this.pause();
    }
  }

  async stopAndFinalize(sessionId: string): Promise<void> {
    if (!this.recorder) return;
    const recorder = this.recorder;
    const blob = await new Promise<Blob>((resolve, reject) => {
      recorder.addEventListener('stop', () => resolve(new Blob(this.chunks, { type: recorder.mimeType || 'video/webm' })), { once: true });
      recorder.addEventListener('error', () => reject(new Error('MediaRecorder failed while stopping.')), { once: true });
      recorder.stop();
    });
    const durationMs = this.elapsedRecordingMs();
    this.recordingMs.set(durationMs);
    this.release();

    try {
      await this.setStatus(sessionId, 'processing');
      const fixedBlob = await new Promise<Blob>((resolve) => {
        try {
          ysFixWebmDuration(blob, durationMs, (fixed) => resolve(fixed));
        } catch (e) {
          console.warn('[solo-narration] ysFixWebmDuration failed, falling back to raw blob', e);
          resolve(blob);
        }
      });
      const file = new File([fixedBlob], `solo-recording-${sessionId}.webm`, { type: fixedBlob.type || 'video/webm' });
      const { data: authData, error: authError } = await this.supabase.auth.getSession();
      if (authError) throw authError;
      const authorizationToken = authData.session?.access_token;
      if (!authorizationToken) throw new Error('You must be signed in to finalize this recording.');
      this.uploadSession = this.uploads.createSession({
        apiBaseUrl: API_BASE_URL,
        sessionId,
        file,
        authorizationToken,
      });
      const result = await this.uploadSession.start();
      if (!result?.video_url) throw new Error('Storage upload did not return a video URL.');
      const { error } = await this.supabase
        .from('sessions')
        .update({
          narration_video_url: result.video_url,
          narration_duration_seconds: this.recordingMs() / 1000,
          narration_status: 'ready',
        })
        .eq('id', sessionId)
        .eq('session_type', 'solo_recording');
      if (error) throw error;
    } catch (error) {
      const message = errorMessage(error, 'Unknown finalization error.');
      await this.setStatus(sessionId, 'failed').catch(() => undefined);
      this.error.set(message);
      throw new Error(`Solo recording finalization failed: ${message}`);
    } finally {
      this.uploadSession = null;
    }
  }

  stopWithoutUpload(): void {
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.release();
  }

  async cancelSession(sessionId: string): Promise<void> {
    if (this.uploadSession) {
      await this.uploadSession.cancel().catch(() => undefined);
      this.uploadSession = null;
    }
    this.stopWithoutUpload();

    const { data, error: authError } = await this.supabase.auth.getSession();
    if (authError) throw authError;
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error('You must be signed in to cancel this session.');

    try {
      await firstValueFrom(
        this.http.delete(
          `${API_BASE_URL}/sessions/${encodeURIComponent(sessionId)}/cancel`,
          { headers: { Authorization: `Bearer ${accessToken}` } }
        )
      );
    } catch (err) {
      const message =
        err instanceof HttpErrorResponse &&
        err.error &&
        typeof err.error === 'object' &&
        typeof err.error.error === 'string'
          ? err.error.error
          : errorMessage(err, 'Could not cancel this session.');
      throw new Error(message);
    }
  }

  private recordFrame(): void {
    const context = this.captureContext;
    const canvas = this.captureCanvas;
    if (!context || !canvas) return;
    const video = this.captureSourceProvider
      ? this.captureSourceProvider()
      : this.visibleVideo;
    context.fillStyle = '#000';
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (
      video &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      if (video !== this.visibleVideo) {
        const scale = Math.min(
          canvas.width / video.videoWidth,
          canvas.height / video.videoHeight
        );
        const width = video.videoWidth * scale;
        const height = video.videoHeight * scale;
        context.drawImage(
          video,
          (canvas.width - width) / 2,
          (canvas.height - height) / 2,
          width,
          height
        );
      } else {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
      }
    }
    if (this.drawOverlay) context.drawImage(this.drawOverlay, 0, 0, canvas.width, canvas.height);
    this.animationFrame = requestAnimationFrame(() => this.recordFrame());
  }

  private connectScreenAudio(): void {
    const context = this.audioContext;
    const destination = this.recordingDestination;
    const stream = this.screenAudioStream;
    const tracks = stream?.getAudioTracks() ?? [];
    if (!context || !destination || tracks.length === 0 || this.screenGainNode) return;

    const source = context.createMediaStreamSource(new MediaStream(tracks));
    const gain = context.createGain();
    gain.gain.value = this.screenAudioEnabled ? 0.25 : 0;
    source.connect(gain);
    gain.connect(destination);
    this.screenSourceNode = source;
    this.screenGainNode = gain;
  }

  private disconnectScreenAudio(): void {
    this.screenSourceNode?.disconnect();
    this.screenGainNode?.disconnect();
    this.screenSourceNode = null;
    this.screenGainNode = null;
    this.screenAudioStream = null;
    this.screenAudioEnabled = false;
  }

  private async setStatus(sessionId: string, status: 'processing' | 'failed'): Promise<void> {
    const { error } = await this.supabase.from('sessions').update({ narration_status: status }).eq('id', sessionId);
    if (error) {
      throw new Error(errorMessage(error, `Could not set narration status to ${status}.`));
    }
  }

  private pickMimeType(): string | undefined {
    for (const type of ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']) {
      if (MediaRecorder.isTypeSupported(type)) return type;
    }
    return undefined;
  }

  private startRecordingTimer(): void {
    if (this.timer != null) return;
    this.timer = setInterval(() => {
      this.recordingMs.set(this.elapsedRecordingMs());
    }, 250);
  }

  private pauseRecordingInputs(): void {
    if (this.pausedRecordingInputTracks) return;
    const tracks = [
      ...(this.recorder?.stream.getTracks() ?? []),
      ...(this.micStream?.getAudioTracks() ?? []),
      ...(this.screenAudioStream?.getAudioTracks() ?? []),
    ];
    this.pausedRecordingInputTracks = new Map(
      tracks.map((track) => [track, track.enabled])
    );
    for (const track of this.pausedRecordingInputTracks.keys()) {
      track.enabled = false;
    }
  }

  private resumeRecordingInputs(): void {
    if (!this.pausedRecordingInputTracks) return;
    this.pausedRecordingInputTracks.forEach((wasEnabled, track) => {
      if (track.readyState !== 'ended') track.enabled = wasEnabled;
    });
    this.pausedRecordingInputTracks = null;
  }

  private release(): void {
    if (this.animationFrame != null) cancelAnimationFrame(this.animationFrame);
    if (this.timer != null) clearInterval(this.timer);
    this.animationFrame = null;
    this.timer = null;
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = null;
    this.pausedRecordingInputTracks = null;
    this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
    this.micGain = null;
    this.disconnectScreenAudio();
    this.recordingDestination = null;
    this.recorder = null;
    this.captureCanvas = null;
    this.captureContext = null;
    this.visibleVideo = null;
    this.captureSourceProvider = null;
    this.drawOverlay = null;
    this.isRecording.set(false);
    this.isMuted.set(false);
    this.isPaused.set(false);
    this.accumulatedMs = 0;
    this.lastUnpausedAt = 0;
  }
}
