import {
  AfterViewInit,
  Component,
  ElementRef,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild,
} from '@angular/core';

interface Ripple {
  x: number;
  y: number;
  born: number;
  strength: number;
}

@Component({
  selector: 'app-pixel-blast-background',
  standalone: true,
  template: `
    <canvas
      #canvas
      class="pixel-blast-canvas"
      aria-hidden="true"
    ></canvas>
  `,
  styles: [
    `
      :host {
        position: absolute;
        inset: 0;
        display: block;
        pointer-events: none;
        z-index: 0;
        overflow: hidden;
      }

      .pixel-blast-canvas {
        display: block;
        width: 100%;
        height: 100%;
        image-rendering: pixelated;
        image-rendering: crisp-edges;
      }
    `,
  ],
})
export class PixelBlastBackgroundComponent implements AfterViewInit, OnChanges, OnDestroy {
  @ViewChild('canvas', { static: true })
  private canvasRef!: ElementRef<HTMLCanvasElement>;

  /** Square cell size in CSS pixels (approx). */
  @Input() pixelSize = 6;
  /** Accent pixel color. */
  @Input() color = '#1e5fd6';
  /** Ambient drift speed. */
  @Input() speed = 0.55;
  /** Ripple displacement strength. */
  @Input() rippleIntensity = 1;
  /** Edge fade band as fraction of shortest side (0–0.5). */
  @Input() edgeFade = 0.28;
  /** When true, clear to transparent each frame. */
  @Input() transparent = true;

  private ctx: CanvasRenderingContext2D | null = null;
  private buffer: HTMLCanvasElement | null = null;
  private bufferCtx: CanvasRenderingContext2D | null = null;
  private rafId = 0;
  private running = false;
  private reducedMotion = false;
  private cols = 0;
  private rows = 0;
  private cssW = 0;
  private cssH = 0;
  private ripples: Ripple[] = [];
  private lastAutoRipple = 0;
  private lastPointerRipple = 0;
  private resizeObserver: ResizeObserver | null = null;
  private rgb = { r: 30, g: 95, b: 214 };
  private readonly boundLoop = (t: number) => this.loop(t);

  ngAfterViewInit(): void {
    this.reducedMotion =
      typeof matchMedia !== 'undefined' &&
      matchMedia('(prefers-reduced-motion: reduce)').matches;

    const canvas = this.canvasRef.nativeElement;
    this.ctx = canvas.getContext('2d', { alpha: true });
    this.buffer = document.createElement('canvas');
    this.bufferCtx = this.buffer.getContext('2d', { alpha: true });
    this.parseColor(this.color);
    this.observeSize();
    this.resize();
    this.running = true;
    if (this.reducedMotion) {
      this.paint(performance.now());
    } else {
      this.rafId = requestAnimationFrame(this.boundLoop);
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['color'] && !changes['color'].firstChange) {
      this.parseColor(this.color);
    }
    if (
      (changes['pixelSize'] || changes['edgeFade']) &&
      !changes['pixelSize']?.firstChange &&
      this.ctx
    ) {
      this.resize();
    }
  }

  ngOnDestroy(): void {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.ripples.length = 0;
    this.ctx = null;
    this.bufferCtx = null;
    this.buffer = null;
  }

  /** Pointer ripples — host has pointer-events:none, so landing listens and forwards. */
  triggerRipple(clientX: number, clientY: number, strength = 1): void {
    if (this.reducedMotion || !this.cols || !this.rows) return;
    const now = performance.now();
    if (now - this.lastPointerRipple < 90) return;
    this.lastPointerRipple = now;

    const host = this.canvasRef.nativeElement.getBoundingClientRect();
    const x = ((clientX - host.left) / Math.max(1, host.width)) * this.cols;
    const y = ((clientY - host.top) / Math.max(1, host.height)) * this.rows;
    this.spawnRipple(x, y, strength);
  }

  @HostListener('window:resize')
  onWindowResize(): void {
    this.resize();
  }

  private observeSize(): void {
    const hostEl = this.canvasRef.nativeElement.parentElement;
    if (!hostEl || typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(hostEl);
  }

  private parseColor(hex: string): void {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
    if (!m) return;
    this.rgb = {
      r: parseInt(m[1], 16),
      g: parseInt(m[2], 16),
      b: parseInt(m[3], 16),
    };
  }

  private resize(): void {
    const canvas = this.canvasRef.nativeElement;
    const parent = canvas.parentElement;
    if (!parent || !this.ctx || !this.buffer || !this.bufferCtx) return;

    const rect = parent.getBoundingClientRect();
    this.cssW = Math.max(1, Math.floor(rect.width));
    this.cssH = Math.max(1, Math.floor(rect.height));

    const size = Math.max(3, Math.min(16, this.pixelSize || 6));
    let cols = Math.ceil(this.cssW / size);
    let rows = Math.ceil(this.cssH / size);

    // Cap cell count for stable 60fps on mid-range machines.
    const maxCells = 140 * 80;
    const cells = cols * rows;
    if (cells > maxCells) {
      const scale = Math.sqrt(maxCells / cells);
      cols = Math.max(40, Math.floor(cols * scale));
      rows = Math.max(24, Math.floor(rows * scale));
    }

    this.cols = cols;
    this.rows = rows;
    this.buffer.width = cols;
    this.buffer.height = rows;

    canvas.width = this.cssW;
    canvas.height = this.cssH;
    this.ctx.imageSmoothingEnabled = false;
  }

  private spawnRipple(x: number, y: number, strength: number): void {
    this.ripples.push({
      x,
      y,
      born: performance.now(),
      strength: strength * this.rippleIntensity,
    });
    if (this.ripples.length > 12) this.ripples.shift();
  }

  private loop(now: number): void {
    if (!this.running || this.reducedMotion) return;
    this.paint(now);

    if (now - this.lastAutoRipple > 2800) {
      this.lastAutoRipple = now;
      this.spawnRipple(
        Math.random() * this.cols,
        Math.random() * this.rows,
        0.65 + Math.random() * 0.5
      );
    }

    this.rafId = requestAnimationFrame(this.boundLoop);
  }

  private paint(now: number): void {
    const ctx = this.ctx;
    const buf = this.bufferCtx;
    const buffer = this.buffer;
    if (!ctx || !buf || !buffer || !this.cols || !this.rows) return;

    const cols = this.cols;
    const rows = this.rows;
    const img = buf.createImageData(cols, rows);
    const data = img.data;
    const t = this.reducedMotion ? 0 : now * 0.001 * this.speed;
    const fade = Math.max(0.05, Math.min(0.5, this.edgeFade));
    const { r, g, b } = this.rgb;

    // Prune finished ripples.
    this.ripples = this.ripples.filter((rp) => now - rp.born < 3200);

    for (let y = 0; y < rows; y++) {
      const ny = y / rows;
      const edgeY = Math.min(ny / fade, (1 - ny) / fade, 1);

      for (let x = 0; x < cols; x++) {
        const nx = x / cols;
        const edgeX = Math.min(nx / fade, (1 - nx) / fade, 1);
        const edge = edgeX * edgeY;

        // Scattered dither field — layered sines, not a solid fill.
        let field =
          0.55 *
            Math.sin(x * 0.37 + t * 1.7) *
            Math.cos(y * 0.29 - t * 1.1) +
          0.35 * Math.sin((x + y) * 0.18 - t * 0.8) +
          0.25 * Math.sin(x * 0.09 - y * 0.11 + t * 0.45);

        // Hash-like scatter so the grid feels speckled.
        const hash = ((x * 374761393 + y * 668265263) ^ (x * y * 127)) >>> 0;
        const speck = (hash % 1000) / 1000;
        field = field * 0.55 + (speck - 0.5) * 0.9;

        // Ripple wobble.
        let ripple = 0;
        for (let i = 0; i < this.ripples.length; i++) {
          const rp = this.ripples[i];
          const age = (now - rp.born) / 1000;
          const dx = x - rp.x;
          const dy = y - rp.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const waveR = age * 38;
          const band = Math.abs(dist - waveR);
          if (band < 10) {
            const envelope = (1 - band / 10) * Math.exp(-age * 1.15) * rp.strength;
            ripple += Math.sin(dist * 0.55 - age * 9) * envelope;
          }
        }

        let v = field + ripple * 1.35;
        v = (v + 1) * 0.5; // 0..1-ish
        v = Math.max(0, Math.min(1, v));
        // Threshold + soft dither for sparse pixels.
        let a = v > 0.52 ? (v - 0.52) / 0.48 : 0;
        a = Math.pow(a, 1.35) * edge;

        if (a < 0.04) {
          const i4 = (y * cols + x) * 4;
          data[i4 + 3] = 0;
          continue;
        }

        const boost = 0.55 + a * 0.45;
        const i4 = (y * cols + x) * 4;
        data[i4] = Math.min(255, Math.round(r * boost + 40 * ripple));
        data[i4 + 1] = Math.min(255, Math.round(g * boost + 20 * Math.abs(ripple)));
        data[i4 + 2] = Math.min(255, Math.round(b * boost + 50 * Math.abs(ripple)));
        data[i4 + 3] = Math.min(255, Math.round(a * 220));
      }
    }

    buf.putImageData(img, 0, 0);

    if (this.transparent) {
      ctx.clearRect(0, 0, this.cssW, this.cssH);
    } else {
      ctx.fillStyle = '#0a1a3f';
      ctx.fillRect(0, 0, this.cssW, this.cssH);
    }

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(buffer, 0, 0, this.cssW, this.cssH);
  }
}
