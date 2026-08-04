import { Injectable, NgZone, inject, signal } from '@angular/core';
import { VoiceSessionService } from '../voice/voice-session.service';

/**
 * Player-only stream_review recording pipeline:
 * canvas compositing of the selected main feed + mixed local/remote mic audio.
 * Buffers WebM chunks in memory — upload/finalization is a later prompt.
 */
@Injectable({ providedIn: 'root' })
export class StreamReviewRecorderService {
  private readonly voice = inject(VoiceSessionService);
  private readonly zone = inject(NgZone);

  readonly isRecording = signal(false);
  readonly chunkCount = signal(0);
  readonly bufferedBytes = signal(0);
  readonly error = signal<string | null>(null);

  private chunks: Blob[] = [];
  private recorder: MediaRecorder | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private sourceVideo: HTMLVideoElement | null = null;

  private audioCtx: AudioContext | null = null;
  private mixDest: MediaStreamAudioDestinationNode | null = null;
  private connectedAudioTrackIds = new Set<string>();
  private audioSyncTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  /**
   * Begin recording once a screen share is active and the main player <video>
   * exists. Safe to call repeatedly — no-ops if already started.
   */
  ensureStarted(sourceVideo: HTMLVideoElement): void {
    this.sourceVideo = sourceVideo;
    if (this.started || this.isRecording()) return;

    try {
      this.startPipeline(sourceVideo);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[stream-recorder] failed to start', err);
      this.error.set(message);
      this.teardown(false);
    }
  }

  /** Keep the compositor pointed at the live main-player <video>. */
  setSourceVideo(sourceVideo: HTMLVideoElement | null): void {
    this.sourceVideo = sourceVideo;
  }

  /** In-memory chunks buffered so far (for next-prompt upload). */
  getBufferedChunks(): readonly Blob[] {
    return this.chunks;
  }

  /** Stop recording and release resources. Keeps chunks unless clearChunks. */
  stop(clearChunks = false): void {
    this.teardown(clearChunks);
  }

  private startPipeline(sourceVideo: HTMLVideoElement): void {
    if (typeof MediaRecorder === 'undefined') {
      throw new Error('MediaRecorder is not supported in this browser.');
    }

    this.canvas = document.createElement('canvas');
    this.canvas.width = Math.max(2, sourceVideo.videoWidth || sourceVideo.clientWidth || 1280);
    this.canvas.height = Math.max(2, sourceVideo.videoHeight || sourceVideo.clientHeight || 720);
    this.canvas.style.display = 'none';
    document.body.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    if (!this.ctx) {
      throw new Error('Could not get 2D canvas context for recording.');
    }

    // Compositor loop outside Angular to avoid change-detection thrash.
    this.zone.runOutsideAngular(() => {
      const draw = () => {
        this.paintFrame();
        this.rafId = requestAnimationFrame(draw);
      };
      this.rafId = requestAnimationFrame(draw);
    });

    const canvasStream = this.canvas.captureStream(30);
    const videoTrack = canvasStream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error('canvas.captureStream() produced no video track.');
    }

    const audioTrack = this.setupAudioMix();
    const tracks: MediaStreamTrack[] = [videoTrack];
    if (audioTrack) tracks.push(audioTrack);
    const combined = new MediaStream(tracks);

    const mimeType = this.pickMimeType();
    const recorder = mimeType
      ? new MediaRecorder(combined, { mimeType, videoBitsPerSecond: 2_500_000 })
      : new MediaRecorder(combined, { videoBitsPerSecond: 2_500_000 });

    this.chunks = [];
    this.chunkCount.set(0);
    this.bufferedBytes.set(0);
    this.error.set(null);

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (!ev.data || ev.data.size === 0) return;
      this.chunks.push(ev.data);
      const count = this.chunks.length;
      const bytes = this.chunks.reduce((sum, b) => sum + b.size, 0);
      this.zone.run(() => {
        this.chunkCount.set(count);
        this.bufferedBytes.set(bytes);
      });
      // Temporary sanity log (upload comes in the next prompt).
      console.log('[stream-recorder] chunk buffered', {
        chunkIndex: count,
        chunkBytes: ev.data.size,
        totalChunks: count,
        totalBytes: bytes,
        mimeType: recorder.mimeType,
      });
    };

    recorder.onerror = (ev) => {
      console.error('[stream-recorder] MediaRecorder error', ev);
      this.zone.run(() => this.error.set('MediaRecorder error'));
    };

    recorder.onstop = () => {
      console.log('[stream-recorder] stopped', {
        totalChunks: this.chunks.length,
        totalBytes: this.chunks.reduce((sum, b) => sum + b.size, 0),
      });
    };

    // timeslice → periodic chunks while recording (don't wait for stop).
    recorder.start(1000);
    this.recorder = recorder;
    this.started = true;
    this.isRecording.set(true);

    this.audioSyncTimer = setInterval(() => this.syncAudioSources(), 2000);

    console.log('[stream-recorder] started', {
      mimeType: recorder.mimeType,
      canvas: { w: this.canvas.width, h: this.canvas.height },
      hasAudio: !!audioTrack,
    });
  }

  private paintFrame(): void {
    const video = this.sourceVideo;
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!video || !canvas || !ctx) return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;

    const w = video.videoWidth || video.clientWidth;
    const h = video.videoHeight || video.clientHeight;
    if (!(w > 0 && h > 0)) return;

    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(video, 0, 0, w, h);
  }

  private setupAudioMix(): MediaStreamTrack | null {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      console.warn('[stream-recorder] AudioContext unavailable — recording video only');
      return null;
    }

    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume().catch(() => undefined);
    }
    this.mixDest = this.audioCtx.createMediaStreamDestination();
    this.connectedAudioTrackIds.clear();
    this.syncAudioSources();

    const mixed = this.mixDest.stream.getAudioTracks()[0] ?? null;
    return mixed;
  }

  /**
   * Attach any local/remote mic tracks not yet in the mix.
   * Muted/disabled Daily tracks naturally contribute silence.
   */
  private syncAudioSources(): void {
    if (!this.audioCtx || !this.mixDest) return;

    const candidates = [
      this.voice.getLocalAudioTrack(),
      ...this.voice.getRemoteAudioTracks(),
    ].filter((t): t is MediaStreamTrack => !!t);

    for (const track of candidates) {
      if (this.connectedAudioTrackIds.has(track.id)) continue;
      if (track.readyState === 'ended') continue;
      try {
        const source = this.audioCtx.createMediaStreamSource(new MediaStream([track]));
        source.connect(this.mixDest);
        this.connectedAudioTrackIds.add(track.id);
        console.log('[stream-recorder] audio track connected', {
          id: track.id,
          label: track.label,
          muted: track.muted,
          enabled: track.enabled,
        });
      } catch (err) {
        console.warn('[stream-recorder] failed to connect audio track', track.id, err);
      }
    }
  }

  private pickMimeType(): string | undefined {
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ];
    for (const type of candidates) {
      if (MediaRecorder.isTypeSupported(type)) return type;
    }
    return undefined;
  }

  private teardown(clearChunks: boolean): void {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.audioSyncTimer != null) {
      clearInterval(this.audioSyncTimer);
      this.audioSyncTimer = null;
    }

    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }

    if (this.canvas?.parentNode) {
      this.canvas.parentNode.removeChild(this.canvas);
    }
    this.canvas = null;
    this.ctx = null;
    this.sourceVideo = null;

    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
    }
    this.audioCtx = null;
    this.mixDest = null;
    this.connectedAudioTrackIds.clear();

    this.started = false;
    this.isRecording.set(false);

    if (clearChunks) {
      this.chunks = [];
      this.chunkCount.set(0);
      this.bufferedBytes.set(0);
    }
  }
}
