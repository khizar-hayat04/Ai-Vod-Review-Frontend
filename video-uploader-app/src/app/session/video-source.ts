export interface VideoSource {
  play(): Promise<void>;
  pause(): void;
  mute(): void;
  unMute(): void;
  seek(seconds: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  setPlaybackRate(rate: number): void;
  onTimeUpdate(listener: () => void): () => void;
  onPlay(listener: () => void): () => void;
  onPause(listener: () => void): () => void;
  onEnded(listener: () => void): () => void;
  onReady(listener: () => void): () => void;
  onError(listener: (error: unknown) => void): () => void;
  destroy(): void;
}

type VideoSourceEvent = 'timeupdate' | 'play' | 'pause' | 'ended' | 'ready' | 'error';
type VideoSourceListener = (() => void) | ((error: unknown) => void);

export class NativeVideoSource implements VideoSource {
  private readonly listeners = new Map<VideoSourceEvent, Set<VideoSourceListener>>();
  private readonly eventHandlers = new Map<VideoSourceEvent, EventListener>();

  constructor(private readonly element: HTMLVideoElement) {
    for (const event of ['timeupdate', 'play', 'pause', 'ended', 'loadedmetadata', 'error'] as const) {
      const sourceEvent: VideoSourceEvent = event === 'loadedmetadata' ? 'ready' : event;
      const handler = (nativeEvent: Event) => this.emit(sourceEvent, nativeEvent);
      this.eventHandlers.set(sourceEvent, handler);
      element.addEventListener(event, handler);
    }
  }

  play(): Promise<void> {
    return this.element.play();
  }

  pause(): void {
    this.element.pause();
  }

  mute(): void {
    this.element.muted = true;
  }

  unMute(): void {
    this.element.muted = false;
  }

  seek(seconds: number): void {
    this.element.currentTime = seconds;
  }

  getCurrentTime(): number {
    return this.element.currentTime;
  }

  getDuration(): number {
    return this.element.duration || 0;
  }

  setPlaybackRate(rate: number): void {
    this.element.playbackRate = rate;
  }

  onTimeUpdate(listener: VideoSourceListener): () => void {
    return this.subscribe('timeupdate', listener);
  }

  onPlay(listener: VideoSourceListener): () => void {
    return this.subscribe('play', listener);
  }

  onPause(listener: VideoSourceListener): () => void {
    return this.subscribe('pause', listener);
  }

  onEnded(listener: VideoSourceListener): () => void {
    return this.subscribe('ended', listener);
  }

  onReady(listener: VideoSourceListener): () => void {
    return this.subscribe('ready', listener);
  }

  onError(listener: (error: unknown) => void): () => void {
    return this.subscribe('error', listener);
  }

  destroy(): void {
    for (const [event, handler] of this.eventHandlers) {
      const nativeEvent = event === 'ready' ? 'loadedmetadata' : event;
      this.element.removeEventListener(nativeEvent, handler);
    }
    this.listeners.clear();
  }

  private subscribe(event: VideoSourceEvent, listener: VideoSourceListener): () => void {
    const listeners = this.listeners.get(event) ?? new Set<VideoSourceListener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }

  private emit(event: VideoSourceEvent, value?: unknown): void {
    this.listeners.get(event)?.forEach((listener) => listener(value));
  }
}

declare global {
  interface Window {
    YT?: typeof YT;
    onYouTubeIframeAPIReady?: () => void;
  }

  namespace YT {
    class Player {
      constructor(element: HTMLElement | string, options: {
        videoId?: string;
        width?: string;
        height?: string;
        events?: {
          onReady?: () => void;
          onStateChange?: (event: { data: number }) => void;
          onError?: (event: { data: number }) => void;
        };
        playerVars?: {
          controls?: 0 | 1;
          modestbranding?: 0 | 1;
          rel?: 0 | 1;
          playsinline?: 0 | 1;
          origin?: string;
          widget_referrer?: string;
        };
      });
      playVideo(): void;
      pauseVideo(): void;
      mute(): void;
      unMute(): void;
      seekTo(seconds: number, allowSeekAhead?: boolean): void;
      getCurrentTime(): number;
      getDuration(): number;
      setPlaybackRate(rate: number): void;
      mute(): void;
      unMute(): void;
      destroy(): void;
    }
    const PlayerState: {
      PLAYING: number;
      PAUSED: number;
      ENDED: number;
    };
  }
}

export class YouTubeVideoSource implements VideoSource {
  private readonly listeners = new Map<VideoSourceEvent, Set<VideoSourceListener>>();
  private player: YT.Player | null = null;
  private ready = false;
  private timeUpdateTimer: ReturnType<typeof setInterval> | null = null;
  private initializationReject: ((error: unknown) => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private iframeObserver: MutationObserver | null = null;

  private constructor(private readonly host: HTMLElement, private readonly videoId: string) {}

  static async create(host: HTMLElement, videoId: string): Promise<YouTubeVideoSource> {
    const source = new YouTubeVideoSource(host, videoId);
    await YouTubeVideoSource.loadApi();
    await source.initialize();
    return source;
  }

  play(): Promise<void> {
    this.player?.playVideo();
    return Promise.resolve();
  }

  pause(): void {
    this.player?.pauseVideo();
  }

  mute(): void {
    this.player?.mute();
  }

  unMute(): void {
    this.player?.unMute();
  }

  seek(seconds: number): void {
    this.player?.seekTo(seconds, true);
  }

  getCurrentTime(): number {
    return this.player?.getCurrentTime() ?? 0;
  }

  getDuration(): number {
    return this.player?.getDuration() ?? 0;
  }

  setPlaybackRate(rate: number): void {
    this.player?.setPlaybackRate(rate);
  }

  onTimeUpdate(listener: VideoSourceListener): () => void {
    return this.subscribe('timeupdate', listener);
  }

  onPlay(listener: VideoSourceListener): () => void {
    return this.subscribe('play', listener);
  }

  onPause(listener: VideoSourceListener): () => void {
    return this.subscribe('pause', listener);
  }

  onEnded(listener: VideoSourceListener): () => void {
    return this.subscribe('ended', listener);
  }

  onReady(listener: VideoSourceListener): () => void {
    return this.subscribe('ready', listener);
  }

  onError(listener: (error: unknown) => void): () => void {
    return this.subscribe('error', listener);
  }

  destroy(): void {
    if (this.timeUpdateTimer != null) clearInterval(this.timeUpdateTimer);
    this.timeUpdateTimer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.iframeObserver?.disconnect();
    this.iframeObserver = null;
    this.player?.destroy();
    this.player = null;
    this.listeners.clear();
  }

  private initialize(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.initializationReject = reject;
      this.player = new window.YT!.Player(this.host, {
        videoId: this.videoId,
        width: '100%',
        height: '100%',
        playerVars: {
          controls: 0,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          origin: window.location.origin,
          widget_referrer: window.location.href,
        },
        events: {
          onReady: () => {
            this.ready = true;
            this.iframeObserver = new MutationObserver(() => this.styleIframe());
            this.iframeObserver.observe(this.host, { childList: true, subtree: true });
            this.resizeObserver = new ResizeObserver(() => this.styleIframe());
            this.resizeObserver.observe(this.host.parentElement ?? this.host);
            this.styleIframe();
            this.emit('ready');
            resolve();
          },
          onError: (event) => {
            const error = new Error(`YouTube player error ${event.data}`);
            this.emit('error', error);
            this.initializationReject?.(error);
            this.initializationReject = null;
          },
          onStateChange: (event) => {
            if (event.data === window.YT!.PlayerState.PLAYING) {
              this.emit('play');
              this.startTimeUpdates();
            }
            if (event.data === window.YT!.PlayerState.PAUSED) {
              this.stopTimeUpdates();
              this.emit('pause');
            }
            if (event.data === window.YT!.PlayerState.ENDED) {
              this.stopTimeUpdates();
              this.emit('ended');
            }
          },
        },
      });
      void this.ready;
    });
  }

  private subscribe(event: VideoSourceEvent, listener: VideoSourceListener): () => void {
    const listeners = this.listeners.get(event) ?? new Set<VideoSourceListener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    if (event === 'ready' && this.ready) (listener as () => void)();
    return () => listeners.delete(listener);
  }

  private styleIframe(): void {
    const iframe = this.host.querySelector('iframe');
    if (!iframe) return;

    const viewport = this.host.parentElement ?? this.host;
    const { clientWidth: width, clientHeight: height } = viewport;
    if (!width || !height) return;

    if (iframe.matches(':fullscreen')) {
      iframe.style.setProperty('width', '100%', 'important');
      iframe.style.setProperty('height', '100%', 'important');
      iframe.style.setProperty('top', '0', 'important');
      iframe.style.setProperty('left', '0', 'important');
      iframe.style.setProperty('transform', 'none', 'important');
      return;
    }

    const videoWidth = Math.max(width, height * (16 / 9));
    const videoHeight = Math.max(height, width * (9 / 16));
    const left = (width - videoWidth) / 2;
    const top = (height - videoHeight) / 2;
    iframe.style.setProperty('width', `${videoWidth}px`, 'important');
    iframe.style.setProperty('height', `${videoHeight}px`, 'important');
    iframe.style.setProperty('position', 'absolute', 'important');
    iframe.style.setProperty('top', `${top}px`, 'important');
    iframe.style.setProperty('left', `${left}px`, 'important');
    iframe.style.setProperty('transform', 'none', 'important');
  }

  private emit(event: VideoSourceEvent, value?: unknown): void {
    this.listeners.get(event)?.forEach((listener) => listener(value));
  }

  private startTimeUpdates(): void {
    if (this.timeUpdateTimer != null) return;
    this.timeUpdateTimer = setInterval(() => this.emit('timeupdate'), 250);
  }

  private stopTimeUpdates(): void {
    if (this.timeUpdateTimer == null) return;
    clearInterval(this.timeUpdateTimer);
    this.timeUpdateTimer = null;
  }

  private static loadApi(): Promise<void> {
    if (window.YT?.Player) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        previous?.();
        resolve();
      };
      const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
      if (existing) {
        const waitForApi = window.setInterval(() => {
          if (!window.YT?.Player) return;
          window.clearInterval(waitForApi);
          resolve();
        }, 50);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.onerror = () => reject(new Error('Could not load the YouTube player API.'));
      document.head.appendChild(script);
    });
  }
}

declare global {
  interface Window {
    Twitch?: {
      Embed: new (elementId: string, options: {
        width: string;
        height: string;
        channel: string;
        parent: string[];
        autoplay?: boolean;
      }) => TwitchEmbedPlayer;
    };
  }
}

interface TwitchEmbedPlayer {
  addEventListener(event: string, listener: (...args: unknown[]) => void): void;
  removeEventListener?(event: string, listener: (...args: unknown[]) => void): void;
  play?(): void;
  pause?(): void;
  setMuted?(muted: boolean): void;
  getCurrentTime?(): number;
  getDuration?(): number;
  seek?(seconds: number): void;
  destroy?(): void;
}

export class TwitchVideoSource implements VideoSource {
  private readonly listeners = new Map<VideoSourceEvent, Set<VideoSourceListener>>();
  private player: TwitchEmbedPlayer | null = null;
  private readonly elementId = `twitch-live-stream-${Math.random().toString(36).slice(2)}`;

  private constructor(private readonly host: HTMLElement, private readonly channel: string) {}

  static async create(host: HTMLElement, channel: string): Promise<TwitchVideoSource> {
    const source = new TwitchVideoSource(host, channel);
    await TwitchVideoSource.loadApi();
    await source.initialize();
    return source;
  }

  play(): Promise<void> { this.player?.play?.(); return Promise.resolve(); }
  pause(): void { this.player?.pause?.(); }
  mute(): void { this.player?.setMuted?.(true); }
  unMute(): void { this.player?.setMuted?.(false); }
  seek(seconds: number): void { this.player?.seek?.(seconds); }
  getCurrentTime(): number { return this.player?.getCurrentTime?.() ?? 0; }
  getDuration(): number { return this.player?.getDuration?.() ?? 0; }
  setPlaybackRate(_rate: number): void {}
  onTimeUpdate(listener: VideoSourceListener): () => void { return this.subscribe('timeupdate', listener); }
  onPlay(listener: VideoSourceListener): () => void { return this.subscribe('play', listener); }
  onPause(listener: VideoSourceListener): () => void { return this.subscribe('pause', listener); }
  onEnded(listener: VideoSourceListener): () => void { return this.subscribe('ended', listener); }
  onReady(listener: VideoSourceListener): () => void { return this.subscribe('ready', listener); }
  onError(listener: (error: unknown) => void): () => void { return this.subscribe('error', listener); }

  destroy(): void {
    this.player?.destroy?.();
    this.player = null;
    this.host.replaceChildren();
    this.listeners.clear();
  }

  private initialize(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.host.id = this.elementId;
      const parentValue = window.location.hostname;
      if (!parentValue) {
        reject(new Error('Twitch parent domain could not be determined.'));
        return;
      }
      console.log('[twitch] parent domain:', parentValue);
      const isLanAddress = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(parentValue);
      if (isLanAddress && !window.isSecureContext) {
        reject(new Error('Twitch embeds require HTTPS for LAN addresses. Open this app through HTTPS or localhost.'));
        return;
      }
      const player = new window.Twitch!.Embed(this.elementId, {
        width: '100%',
        height: '100%',
        channel: this.channel,
        // Twitch validates this exact runtime hostname; update it if Twitch reports a parent-domain error.
        parent: [parentValue],
        autoplay: true,
      });
      this.player = player;
      player.addEventListener('READY', () => { this.emit('ready'); resolve(); });
      player.addEventListener('PLAY', () => this.emit('play'));
      player.addEventListener('PAUSE', () => this.emit('pause'));
      player.addEventListener('OFFLINE', () => {
        const error = new Error('Twitch channel is offline or unavailable.');
        this.emit('error', error);
        reject(error);
      });
      player.addEventListener('ERROR', () => {
        const error = new Error('Twitch channel could not be loaded.');
        this.emit('error', error);
        reject(error);
      });
      player.addEventListener('VIDEO_PLAY', () => this.emit('play'));
    });
  }

  private subscribe(event: VideoSourceEvent, listener: VideoSourceListener): () => void {
    const listeners = this.listeners.get(event) ?? new Set<VideoSourceListener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }

  private emit(event: VideoSourceEvent, value?: unknown): void {
    this.listeners.get(event)?.forEach((listener) => listener(value));
  }

  private static loadApi(): Promise<void> {
    if (window.Twitch?.Embed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[src="https://embed.twitch.tv/embed/v1.js"]');
      if (existing) {
        const waitForApi = window.setInterval(() => {
          if (!window.Twitch?.Embed) return;
          window.clearInterval(waitForApi);
          resolve();
        }, 50);
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://embed.twitch.tv/embed/v1.js';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Could not load the Twitch embed script.'));
      document.head.appendChild(script);
    });
  }
}
