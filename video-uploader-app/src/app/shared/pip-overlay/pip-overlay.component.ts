import {
  Component,
  EventEmitter,
  HostListener,
  Input,
  OnInit,
  Output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';

type DragMode = 'move' | 'resize' | null;

/**
 * Floating picture-in-picture box: draggable by its header, resizable from the
 * bottom-right corner, and clamped to the viewport.
 *
 * Content-agnostic on purpose — whatever is projected into it becomes the body,
 * so a coach's screen-share <video> and a Compare <iframe> can share one shell.
 */
@Component({
  selector: 'app-pip-overlay',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './pip-overlay.component.html',
  styleUrl: './pip-overlay.component.css',
})
export class PipOverlayComponent implements OnInit {
  @Input() title = '';
  @Input() closable = true;
  @Input() width = 420;
  @Input() height = 260;
  @Input() minWidth = 240;
  @Input() minHeight = 150;
  /** Distance from the viewport's right/bottom edge used for the first render. */
  @Input() offsetRight = 32;
  @Input() offsetBottom = 96;

  @Output() closed = new EventEmitter<void>();

  readonly x = signal(0);
  readonly y = signal(0);
  readonly w = signal(420);
  readonly h = signal(260);
  readonly dragging = signal(false);

  private mode: DragMode = null;
  private pointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private startLeft = 0;
  private startTop = 0;
  private startW = 0;
  private startH = 0;

  ngOnInit(): void {
    this.w.set(this.width);
    this.h.set(this.height);
    this.x.set(Math.max(8, window.innerWidth - this.width - this.offsetRight));
    this.y.set(Math.max(8, window.innerHeight - this.height - this.offsetBottom));
  }

  onDragStart(event: PointerEvent): void {
    this.begin(event, 'move');
  }

  onResizeStart(event: PointerEvent): void {
    this.begin(event, 'resize');
  }

  onPointerMove(event: PointerEvent): void {
    if (!this.mode || event.pointerId !== this.pointerId) return;
    event.preventDefault();
    const dx = event.clientX - this.startX;
    const dy = event.clientY - this.startY;

    if (this.mode === 'move') {
      this.x.set(this.clamp(this.startLeft + dx, 0, window.innerWidth - this.w()));
      this.y.set(this.clamp(this.startTop + dy, 0, window.innerHeight - this.h()));
      return;
    }

    this.w.set(
      this.clamp(this.startW + dx, this.minWidth, window.innerWidth - this.x())
    );
    this.h.set(
      this.clamp(this.startH + dy, this.minHeight, window.innerHeight - this.y())
    );
  }

  onPointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.pointerId) return;
    this.releasePointer(event);
  }

  close(): void {
    this.closed.emit();
  }

  /** Keep the box on screen when the window shrinks under it. */
  @HostListener('window:resize')
  onWindowResize(): void {
    this.w.set(Math.min(this.w(), Math.max(this.minWidth, window.innerWidth - 16)));
    this.h.set(Math.min(this.h(), Math.max(this.minHeight, window.innerHeight - 16)));
    this.x.set(this.clamp(this.x(), 0, Math.max(0, window.innerWidth - this.w())));
    this.y.set(this.clamp(this.y(), 0, Math.max(0, window.innerHeight - this.h())));
  }

  private begin(event: PointerEvent, mode: DragMode): void {
    // Ignore right/middle clicks so the box does not stick to the cursor.
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();

    this.mode = mode;
    this.pointerId = event.pointerId;
    this.startX = event.clientX;
    this.startY = event.clientY;
    this.startLeft = this.x();
    this.startTop = this.y();
    this.startW = this.w();
    this.startH = this.h();
    this.dragging.set(true);

    (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  private releasePointer(event: PointerEvent): void {
    try {
      (event.target as HTMLElement).releasePointerCapture?.(event.pointerId);
    } catch {
      // capture may already be gone
    }
    this.mode = null;
    this.pointerId = null;
    this.dragging.set(false);
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), Math.max(min, max));
  }
}
