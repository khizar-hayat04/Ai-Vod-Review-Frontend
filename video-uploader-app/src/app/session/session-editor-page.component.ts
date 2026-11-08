import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  OnInit,
  ViewChild,
  ChangeDetectorRef,
  inject,
  signal,
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { AppHeaderComponent } from '../shared/app-header/app-header.component';
import { ExplanationsService, ExplanationRow } from '../sessions/explanations.service';
import { SessionNotesService, SessionNoteRow } from '../sessions/session-notes.service';
import { ReviewSession, SessionEditDraft, SessionPhotoOverlay, SessionTextOverlay, SoloReviewState } from '../sessions/session.model';
import { SessionsService } from '../sessions/sessions.service';
import { VideoReviewComponent, Stroke } from '../video-review.component';

interface SessionRangeSelection {
  startMs: number;
  endMs: number;
}

export interface InsertedMediaClip {
  /** Display name (filename) */
  name: string;
  /** Object URL or data URL for preview/playback */
  url: string;
  /** Duration in milliseconds */
  durationMs: number;
  /** 'image' or 'video' */
  type: 'image' | 'video';
  /** Original source duration in milliseconds (used for max duration limit for videos) */
  originalDurationMs?: number;
  /** Source trim start offset in milliseconds */
  trimStartMs?: number;
}

export interface TimelineClip {
  id: string;
  sourceStartMs: number;
  sourceEndMs: number;
  /** When set, this clip is an inserted external media clip, not a segment of the source video */
  insertedMedia?: InsertedMediaClip;
}

export interface VideoSection {
  index: number;
  clipId: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  isInsertedMedia: boolean;
  insertedMedia?: InsertedMediaClip;
}

/** Active clip at a global timeline position, plus the local offset inside that clip. */
interface ResolvedTimelineClip {
  clip: TimelineClip;
  index: number;
  timelineStartMs: number;
  timelineEndMs: number;
  offsetMs: number;
  /** Playhead is at or past the end of the final clip. */
  atEnd: boolean;
}

interface EditorHistoryState {
  clips: TimelineClip[];
  skipRanges: Array<[number, number]>;
  textOverlays?: SessionTextOverlay[];
  photoOverlays?: SessionPhotoOverlay[];
  splitPoints?: number[];
  noteRows: SessionNoteRow[];
  flagRows: SessionNoteRow[];
  explanationRows: ExplanationRow[];
  strokes?: Stroke[];
  currentTimelineSeconds?: number;
  insertedMediaUrls?: Record<string, string>; // clipId -> object URL
}

interface TimelineMarker {
  id: string;
  kind: 'flag' | 'note' | 'explanation' | 'photo';
  timestampMs: number;
  label: string;
  category: string;
  row?: SessionNoteRow | ExplanationRow | SessionPhotoOverlay;
}

interface FilmstripThumbnail {
  timestamp: number;
  url: string;
}

@Component({
  selector: 'app-session-editor-page',
  standalone: true,
  imports: [CommonModule, AppHeaderComponent, VideoReviewComponent],
  template: `
    <div class="editor-page-shell">
      <app-header />

      <main class="editor-page-content">
        <header class="editor-page-header">
          <h1>Session Editor</h1>
          <button type="button" class="btn-secondary" (click)="goBack()">Back</button>
        </header>

        <p *ngIf="editorNotice()" class="editor-notice">{{ editorNotice() }}</p>

        <ng-container *ngIf="!editorNotice() && (videoUrl() || youtubeVideoId())">
        <section class="editor-video-panel">
          <app-video-review
            #videoReview
            [videoUrl]="videoUrl()"
            [youtubeVideoId]="youtubeVideoId()"
            [hideBuiltInScreenShare]="true"
            [disableExplanationRecording]="true"
            [syncSessionId]="sessionId"
            [externalSync]="true"
            mode="editor"
            (sessionNotesChange)="onEditorSessionNotes($event)"
            (explanationsChange)="onEditorExplanations($event)"
            [textOverlays]="editDraft().text_overlays"
            (textOverlaysChange)="onTextOverlaysChange($event)"
            [photoOverlays]="editDraft().photo_overlays ?? []"
            (photoOverlaysChange)="onPhotoOverlaysChange($event)"
            [splitPoints]="splitPoints()"
            (splitPointsChange)="onSplitPointsChange($event)"
            [hasSelectedSection]="selectedSectionIndex() !== null && clips().length > 1"
            (deleteSection)="deleteSelectedSection()"
            [canUndo]="canUndo()"
            (undoEdit)="undo()"
            [timelineDuration]="getSessionDurationMs() / 1000"
            [timelineCurrentTime]="currentTimelineSeconds()"
            [activeInsertedMedia]="activeInsertedMedia"
            [activeInsertedMediaTime]="activeInsertedMediaTimeSeconds"
            (timelineSeek)="seekTimelineTo($event)"
            (playbackStateChange)="onPlaybackStateChange($event)"
            (timeUpdate)="onVideoTimeUpdate($event)"
            (loadedMetadata)="onVideoLoadedMetadata($event)"
            (addMediaRequest)="onAddMediaRequest()"
            (insertedMediaTimeUpdate)="onInsertedMediaTimeUpdate($event)"
            (insertedMediaEnded)="onInsertedMediaEnded()"
          ></app-video-review>

          <!-- Hidden file input for Add Media -->
          <input
            #mediaFileInput
            type="file"
            accept="image/*,video/*"
            style="display: none"
            (change)="onMediaFileSelected($event)"
          />

        </section>

        <div class="editor-ruler-wrapper">
          <span
            *ngIf="isDraggingTimeline"
            class="timeline-scrub-tooltip"
            [style.left.px]="tooltipLeftPx"
          >
            {{ formatDragTooltipSeconds(currentTimelineSeconds()) }}
          </span>

          <section
            #editorRulerSection
            class="editor-ruler-section"
            role="slider"
            aria-label="Video timeline"
            tabindex="0"
            (pointerdown)="onTimelinePointerDown($event)"
            (pointermove)="onTimelinePointerMove($event)"
            (pointerup)="onTimelinePointerUp()"
            (pointerleave)="onTimelinePointerUp()"
            (scroll)="onTimelineScroll()"
          >
            <div #timelineScrollSurface class="timeline-scroll-surface" [style.width.px]="timelineRenderWidthPx">
              <!-- Ruler Row (26px height) with tick marks and time labels -->
              <div class="timeline-ruler-row">
                <div
                  *ngFor="let mark of timelineMarks"
                  class="ruler-mark"
                  [class.ruler-mark--major]="mark.showLabel"
                  [class.ruler-mark--minor]="!mark.showLabel"
                  [style.left.px]="mark.leftPx"
                >
                  <span *ngIf="mark.showLabel" class="ruler-mark-label">{{ formatTimelineMark(mark.seconds) }}</span>
                  <span class="ruler-mark-tick" aria-hidden="true"></span>
                </div>
              </div>

              <!-- Main Timeline Track area below the ruler -->
              <div class="timeline-track-area">
                <!-- Filmstrip row spanning full width -->
                <div class="timeline-filmstrip" *ngIf="filmstripThumbnails().length > 0">
                  <div
                    *ngFor="let thumb of filmstripThumbnails()"
                    class="filmstrip-tile"
                  >
                    <img [src]="thumb.url" alt="" class="filmstrip-img" draggable="false" />
                  </div>
                </div>

                <span
                  *ngFor="let mark of timelineMarks"
                  class="track-grid-line"
                  [class.track-grid-line--major]="mark.showLabel"
                  [style.left.px]="mark.leftPx"
                  aria-hidden="true"
                ></span>

                <!-- Selectable video sections -->
                <div
                  *ngFor="let sec of videoSections; trackBy: trackBySectionIndex"
                  class="timeline-section-overlay"
                  [class.selected]="selectedSectionIndex() === sec.index"
                  [class.inserted-media-clip]="sec.isInsertedMedia"
                  [class.inserted-media-clip--image]="sec.isInsertedMedia && sec.insertedMedia?.type === 'image'"
                  [class.inserted-media-clip--video]="sec.isInsertedMedia && sec.insertedMedia?.type === 'video'"
                  [style.left.px]="secondsToPixels(sec.startMs / 1000)"
                  [style.width.px]="secondsToPixels(sec.durationMs / 1000)"
                  (click)="onSectionClick(sec, $event)"
                  [attr.aria-label]="(sec.isInsertedMedia ? (sec.insertedMedia?.type === 'image' ? 'Image' : 'Video') + ' clip: ' + sec.insertedMedia?.name : 'Section ' + (sec.index + 1)) + ' ' + formatTimelineMark(sec.startMs / 1000) + ' to ' + formatTimelineMark(sec.endMs / 1000)"
                >
                  <!-- Left resize / trim handle for added media -->
                  <div
                    *ngIf="sec.isInsertedMedia"
                    class="media-resize-handle media-resize-handle--left"
                    (pointerdown)="startClipResize(sec, 'left', $event)"
                    title="Trim start of clip"
                    aria-label="Trim start"
                  >
                    <span class="resize-handle-bar"></span>
                  </div>

                  <!-- Inserted media: type badge + name label -->
                  <ng-container *ngIf="sec.isInsertedMedia; else sourceSection">
                    <div class="inserted-media-tag">
                      <span class="inserted-media-icon">
                        <ng-container *ngIf="sec.insertedMedia?.type === 'image'">🖼</ng-container>
                        <ng-container *ngIf="sec.insertedMedia?.type === 'video'">
                          <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
                            <path d="M17 10.5V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3.5l4 4v-11l-4 4z"/>
                          </svg>
                        </ng-container>
                      </span>
                      <span class="inserted-media-name">{{ sec.insertedMedia?.name }}</span>
                      <span class="inserted-media-dur">{{ formatTimelineMark(sec.durationMs / 1000) }}</span>
                    </div>

                    <!-- Delete button on selected inserted media clip -->
                    <button
                      *ngIf="selectedSectionIndex() === sec.index"
                      type="button"
                      class="section-delete-pill section-delete-pill--media"
                      (click)="deleteSelectedSection($event)"
                      [title]="'Remove ' + (sec.insertedMedia?.type === 'image' ? 'image' : 'video') + ' clip'"
                      [attr.aria-label]="'Remove media clip: ' + sec.insertedMedia?.name"
                    >
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="3 6 5 6 21 6"/>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                      </svg>
                      <span>Remove</span>
                    </button>
                  </ng-container>

                  <!-- Right resize / trim handle for added media -->
                  <div
                    *ngIf="sec.isInsertedMedia"
                    class="media-resize-handle media-resize-handle--right"
                    (pointerdown)="startClipResize(sec, 'right', $event)"
                    title="Trim end of clip"
                    aria-label="Trim end"
                  >
                    <span class="resize-handle-bar"></span>
                  </div>

                  <!-- Regular source clip tag -->
                  <ng-template #sourceSection>
                    <div class="section-tag">
                      <span class="section-number">Section {{ sec.index + 1 }}</span>
                      <span class="section-duration">{{ formatTimelineMark(sec.durationMs / 1000) }}</span>
                    </div>

                    <!-- Delete button directly on selected section -->
                    <button
                      *ngIf="selectedSectionIndex() === sec.index"
                      type="button"
                      class="section-delete-pill"
                      (click)="deleteSelectedSection($event)"
                      title="Delete Section {{ sec.index + 1 }}"
                      aria-label="Delete Section {{ sec.index + 1 }}"
                    >
                      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="3 6 5 6 21 6"/>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                      </svg>
                      <span>Delete Section</span>
                    </button>
                  </ng-template>
                </div>
              </div>

              <!-- Split Markers running through ruler and track -->
              <div
                *ngFor="let pt of splitPoints()"
                class="timeline-split-marker"
                [style.left.px]="secondsToPixels(pt / 1000)"
              >
                <span class="split-marker-diamond" [title]="'Split: ' + formatTimelineMark(pt / 1000)"></span>
                <span class="split-marker-line"></span>
                <span class="split-marker-diamond-bottom"></span>
              </div>

              <div class="timeline-markers-layer">
                <button
                  *ngFor="let marker of timelineMarkers"
                  type="button"
                  class="marker-pill"
                  [class.marker-pill--flag]="marker.kind === 'flag'"
                  [class.marker-pill--note]="marker.kind === 'note'"
                  [class.marker-pill--explanation]="marker.kind === 'explanation'"
                  [class.marker-pill--photo]="marker.kind === 'photo'"
                  [class.marker-pill--selected]="marker.kind === 'explanation' && videoReview?.editingExplanationId === marker.id"
                  [style.left.px]="secondsToPixels(marker.timestampMs / 1000)"
                  (pointerdown)="$event.stopPropagation()"
                  (click)="seekToMarker(marker)"
                  [attr.aria-label]="marker.label + ' at ' + formatTimelineMark(marker.timestampMs / 1000)"
                  [title]="marker.label"
                >
                  <span class="marker-graphic">{{ markerGlyph(marker.kind) }}</span>
                  <span
                    *ngIf="marker.kind !== 'photo'"
                    class="marker-delete"
                    (click)="deleteMarker(marker, $event)"
                  >×</span>
                </button>
              </div>

              <!-- Vertical Playhead Line running from playhead circle through track -->
              <div class="timeline-playhead" [style.left.px]="playheadLeftPx">
                <span class="timeline-playhead-line" aria-hidden="true"></span>
              </div>

              <!-- Circular Playhead Handle sitting on the ruler row -->
              <span class="timeline-handle" [style.left.px]="playheadLeftPx" aria-hidden="true"></span>
            </div>
          </section>

          <!-- Zoom controls: outside the scrollable section so they stay pinned and don't trigger timeline drags -->
          <div
            class="timeline-zoom-controls"
            aria-label="Timeline zoom controls"
            (pointerdown)="$event.stopPropagation()"
          >
            <button
              type="button"
              class="timeline-zoom-btn"
              aria-label="Zoom out"
              (click)="zoomOut(); $event.stopPropagation()"
            >−</button>
            <button
              type="button"
              class="timeline-zoom-btn"
              aria-label="Zoom in"
              (click)="zoomIn(); $event.stopPropagation()"
            >＋</button>
            <button
              type="button"
              class="timeline-zoom-btn timeline-fit-btn"
              (click)="resetZoom(); $event.stopPropagation()"
            >fit to full duration</button>
          </div>
        </div>
        </ng-container>

        <!-- Confirmation Warning Modal when section has annotations/drawings -->
        <div class="confirm-modal-overlay" *ngIf="pendingDeleteSection" (click)="cancelDeleteSection()">
          <div class="confirm-modal-card" (click)="$event.stopPropagation()">
            <div class="confirm-modal-icon">
              <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
                <line x1="12" y1="9" x2="12" y2="13"/>
                <line x1="12" y1="17" x2="12.01" y2="17"/>
              </svg>
            </div>
            <h3 class="confirm-modal-title">Delete Section</h3>
            <p class="confirm-modal-message">
              This section contains {{ pendingAnnotationCount }} {{ pendingAnnotationCount === 1 ? 'annotation/drawing' : 'annotations/drawings' }}. Deleting it will also remove them. Continue?
            </p>
            <div class="confirm-modal-actions">
              <button type="button" class="btn-cancel" (click)="cancelDeleteSection()">Cancel</button>
              <button type="button" class="btn-end" (click)="confirmDeleteSection()">Delete</button>
            </div>
          </div>
        </div>
      </main>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
        min-height: 100vh;
        background: #0a0d12;
        color: #f5f7fa;
      }

      .editor-page-shell {
        display: flex;
        flex-direction: column;
        min-height: 100dvh;
        height: 100dvh;
      }

      .editor-page-content {
        width: 100%;
        max-width: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: 18px;
        height: 100dvh;
        min-height: 0;
      }

      .editor-page-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        margin: 0;
        padding: 0;
        width: 100%;
        flex: 0 0 auto;
      }

      .editor-page-header h1 {
        margin: 0;
        font-size: clamp(1.65rem, 2vw, 2.2rem);
      }

      .editor-notice {
        margin: 0;
        color: rgba(255, 255, 255, 0.86);
        font-size: 1rem;
        line-height: 1.5;
      }

      .editor-video-panel {
        width: 100%;
        flex: 1 1 auto;
        min-height: 0;
        height: 0;
        background: rgba(15, 19, 25, 0.7);
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 18px;
        padding: 16px;
        box-shadow: 0 22px 45px rgba(0, 0, 0, 0.28);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }

      .editor-video-panel app-video-review {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-height: 0;
        flex: 1 1 auto;
      }

      :host ::ng-deep app-video-review .video-stage {
        width: 100%;
        height: auto;
        flex: 1 1 auto;
        min-height: 0;
        max-height: none;
        background: #000;
      }

      :host ::ng-deep app-video-review .side-panels {
        flex: 0 0 auto;
        max-height: 180px;
        overflow: auto;
      }

      :host ::ng-deep app-video-review .video-wrapper {
        flex: 1 1 auto;
        min-height: 0;
        height: 100%;
      }

      :host ::ng-deep app-video-review .video-wrapper video {
        width: 100%;
        height: 100%;
        object-fit: contain;
        object-position: center;
      }

      :host ::ng-deep app-video-review .controls-bar {
        flex: 0 0 auto;
      }

      .editor-ruler-wrapper {
        position: relative;
        width: 100%;
        overflow: visible;
      }

      .editor-ruler-section {
        position: relative;
        width: 100%;
        background: rgba(15, 19, 25, 0.7);
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 12px;
        padding: 18px 14px 16px;
        box-sizing: border-box;
        min-height: 146px;
        cursor: pointer;
        overflow-x: auto;
        overflow-y: hidden;
      }

      .editor-ruler-section:focus-visible {
        outline: 2px solid var(--accent-primary, #dc2626);
        outline-offset: 2px;
      }

      .timeline-scroll-surface {
        position: relative;
        height: 100px;
        min-width: 100%;
        background: linear-gradient(180deg, rgba(12, 16, 21, 0.98), rgba(8, 11, 17, 0.94));
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 10px;
        overflow: visible;
        display: flex;
        flex-direction: column;
      }

      /* Ruler Row (26px height) with subtle bottom border separating it from track */
      .timeline-ruler-row {
        position: relative;
        height: 26px;
        flex: 0 0 26px;
        width: 100%;
        background: rgba(18, 22, 30, 0.92);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        border-top-left-radius: 9px;
        border-top-right-radius: 9px;
        overflow: visible;
        user-select: none;
      }

      .ruler-mark {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 0;
        pointer-events: none;
      }

      .ruler-mark-tick {
        position: absolute;
        bottom: 0;
        left: 0;
        width: 1px;
      }

      .ruler-mark--minor .ruler-mark-tick {
        height: 5px;
        background: rgba(255, 255, 255, 0.18);
      }

      .ruler-mark--major .ruler-mark-tick {
        height: 9px;
        background: rgba(255, 255, 255, 0.45);
      }

      .ruler-mark-label {
        position: absolute;
        top: 2px;
        left: 0;
        transform: translateX(-50%);
        font-family: var(--font-mono, monospace);
        font-size: 0.64rem;
        font-weight: 600;
        color: rgba(240, 244, 248, 0.72);
        letter-spacing: 0.02em;
        white-space: nowrap;
        line-height: 1;
      }

      /* Timeline Track Area below ruler */
      .timeline-track-area {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        width: 100%;
        background: rgba(8, 11, 16, 0.7);
        border-bottom-left-radius: 9px;
        border-bottom-right-radius: 9px;
        overflow: hidden;
      }

      .timeline-filmstrip {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: stretch;
        width: 100%;
        height: 100%;
        user-select: none;
        pointer-events: none;
        z-index: 1;
      }

      .filmstrip-tile {
        flex: 1 1 0;
        min-width: 0;
        height: 100%;
        position: relative;
        overflow: hidden;
        border-right: 1px solid rgba(0, 0, 0, 0.4);
        box-sizing: border-box;
      }

      .filmstrip-tile:last-child {
        border-right: none;
      }

      .filmstrip-img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
        pointer-events: none;
        user-select: none;
        opacity: 0.92;
        filter: brightness(0.95);
      }

      .track-grid-line {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 0;
        pointer-events: none;
        z-index: 2;
      }

      .track-grid-line--major {
        border-left: 1px solid rgba(255, 255, 255, 0.15);
      }

      .timeline-playhead {
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 0;
        pointer-events: none;
        z-index: 4;
      }

      .timeline-playhead-line {
        position: absolute;
        left: -1px;
        top: 13px; /* Starts from the center of the playhead handle on the ruler row */
        bottom: 0;
        width: 2px;
        background: linear-gradient(180deg, var(--accent-primary, #dc2626), var(--accent-bright, #ef4444));
        box-shadow: 0 0 6px rgba(220, 38, 38, 0.65);
      }

      .timeline-handle {
        position: absolute;
        top: 4px; /* Centered vertically on 26px ruler row (4px top + 18px height + 4px bottom) */
        left: 0;
        width: 18px;
        height: 18px;
        transform: translateX(-50%);
        border-radius: 50%;
        background: #ffffff;
        border: 2.5px solid var(--accent-primary, #dc2626);
        box-shadow: 0 0 0 2px rgba(8, 11, 17, 0.9), 0 2px 8px rgba(220, 38, 38, 0.5);
        z-index: 6;
        pointer-events: none;
      }

      .timeline-scrub-tooltip {
        position: absolute;
        top: -12px; /* Positioned just above the playhead circle */
        transform: translateX(-50%);
        background: rgba(18, 20, 26, 0.96);
        border: 1px solid var(--accent-primary, #dc2626);
        border-radius: 999px;
        padding: 4px 8px;
        font-family: var(--font-mono, monospace);
        font-size: 0.68rem;
        font-weight: 700;
        color: #fef2f2;
        white-space: nowrap;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.6), 0 0 8px rgba(220, 38, 38, 0.35);
        z-index: 20;
        pointer-events: none;
      }

      .timeline-zoom-controls {
        /* Sits outside the scrollable section, anchored to editor-ruler-wrapper */
        position: absolute;
        right: 14px;
        bottom: 12px;
        display: flex;
        align-items: center;
        gap: 6px;
        z-index: 20;
        /* Prevent any pointer event from leaking into the ruler section below */
        pointer-events: all;
      }

      .timeline-zoom-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 28px;
        height: 28px;
        padding: 0 10px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(15, 23, 42, 0.7);
        color: #edf2ff;
        font-size: 0.9rem;
        font-weight: 700;
        cursor: pointer;
        transition: border-color 0.15s ease, color 0.15s ease;
      }

      .timeline-zoom-btn:hover {
        border-color: var(--accent-primary, #dc2626);
        color: var(--accent-bright, #ef4444);
      }

      .timeline-fit-btn {
        min-width: auto;
        padding: 0 10px;
        font-size: 0.7rem;
        letter-spacing: 0.02em;
        text-transform: none;
      }

      .timeline-track {
        display: grid;
        grid-template-columns: 80px minmax(0, 1fr);
        align-items: center;
        gap: 14px;
        margin-bottom: 18px;
      }

      .track-label {
        font-size: 0.8rem;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: rgba(223, 228, 234, 0.72);
      }

      .track-bar {
        position: relative;
        height: 38px;
        border: 1px solid rgba(255, 255, 255, 0.08);
        border-radius: 12px;
        background: rgba(8, 11, 17, 0.9);
        overflow: hidden;
      }

      .markers-track {
        background: linear-gradient(180deg, rgba(13, 16, 21, 0.92), rgba(8, 11, 17, 0.88));
      }

      .marker-pill {
        position: absolute;
        top: 50%;
        transform: translate(-50%, -50%);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        border: 0;
        border-radius: 50%;
        color: #fff;
        cursor: pointer;
        box-shadow: 0 0 0 2px rgba(8, 11, 17, 0.9);
        transition: transform 0.15s ease;
      }

      .marker-pill:hover,
      .marker-pill:focus-visible {
        transform: translate(-50%, -50%) scale(1.08);
      }

      .marker-pill--flag { background: #f59e0b; }
      .marker-pill--note { background: #ef4444; }
      .marker-pill--explanation { background: #22d3ee; }
      .marker-pill--photo { background: #10b981; }

      .timeline-markers-layer {
        position: absolute;
        inset: 0;
        z-index: 3;
        pointer-events: none;
      }

      .timeline-markers-layer .marker-pill {
        pointer-events: auto;
      }

      .marker-graphic {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 0.7rem;
        font-weight: 800;
      }

      .marker-delete {
        position: absolute;
        top: -6px;
        right: -6px;
        display: none;
        align-items: center;
        justify-content: center;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: #fff;
        color: #1b1f28;
        font-size: 0.68rem;
        font-weight: 800;
        box-shadow: 0 0 0 2px rgba(8, 11, 17, 0.9);
      }

      .marker-pill:hover .marker-delete,
      .marker-pill:focus-visible .marker-delete {
        display: inline-flex;
      }

      .marker-pill--selected {
        box-shadow: 0 0 0 2px #fff;
      }

      .session-bar {
        cursor: crosshair;
        background:
          linear-gradient(90deg, rgba(255, 255, 255, 0.02) 0%, rgba(255, 255, 255, 0.02) 1px, transparent 1px, transparent 100%);
        background-size: 9% 100%;
      }

      .skip-range {
        position: absolute;
        top: 7px;
        bottom: 7px;
        border-radius: 8px;
        background: repeating-linear-gradient(
          -45deg,
          rgba(148, 163, 184, 0.38),
          rgba(148, 163, 184, 0.38) 5px,
          rgba(100, 116, 139, 0.52) 5px,
          rgba(100, 116, 139, 0.52) 10px
        );
        border: 1px solid rgba(148, 163, 184, 0.8);
        box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06);
      }

      .skip-range-delete {
        position: absolute;
        top: -12px;
        right: -7px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 18px;
        border: 0;
        border-radius: 50%;
        background: #f8fafc;
        color: #111827;
        cursor: pointer;
        font-size: 0.7rem;
        font-weight: 900;
      }

      .selection-highlight {
        position: absolute;
        top: 7px;
        bottom: 7px;
        border-radius: 8px;
        background: rgba(220, 38, 38, 0.28);
        border: 1px solid rgba(239, 68, 68, 0.8);
      }

      .session-actions {
        display: flex;
        justify-content: flex-end;
        margin-top: 10px;
      }

      .editor-actions {
        display: flex;
        justify-content: flex-end;
        flex-wrap: wrap;
        gap: 12px;
        margin-top: 18px;
      }

      .timeline-split-marker {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 0;
        pointer-events: none;
        z-index: 5;
      }

      .split-marker-line {
        position: absolute;
        left: -1px;
        top: 0;
        bottom: 0;
        width: 2px;
        background: #f59e0b;
        box-shadow: 0 0 6px rgba(245, 158, 11, 0.5);
      }

      .split-marker-diamond {
        position: absolute;
        top: -5px;
        left: -5px;
        width: 10px;
        height: 10px;
        background: #f59e0b;
        border: 2px solid rgba(8, 11, 17, 0.9);
        transform: rotate(45deg);
        box-shadow: 0 0 4px rgba(245, 158, 11, 0.6);
      }

      .split-marker-diamond-bottom {
        position: absolute;
        bottom: -5px;
        left: -5px;
        width: 10px;
        height: 10px;
        background: #f59e0b;
        border: 2px solid rgba(8, 11, 17, 0.9);
        transform: rotate(45deg);
        box-shadow: 0 0 4px rgba(245, 158, 11, 0.6);
      }

      /* Selectable video section overlays */
      .timeline-section-overlay {
        position: absolute;
        top: 0;
        bottom: 0;
        cursor: pointer;
        z-index: 3;
        box-sizing: border-box;
        border-left: 1px dashed rgba(255, 255, 255, 0.12);
        border-right: 1px dashed rgba(255, 255, 255, 0.12);
        transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        align-items: center;
        padding: 4px;
        overflow: hidden;
      }

      .timeline-section-overlay:hover {
        background: rgba(255, 255, 255, 0.05);
      }

      .timeline-section-overlay.selected {
        background: rgba(239, 68, 68, 0.18);
        border: 2px solid #ef4444;
        box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.8), 0 0 16px rgba(239, 68, 68, 0.35);
        z-index: 5;
      }

      .section-tag {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 2px 7px;
        border-radius: 4px;
        background: rgba(15, 20, 28, 0.75);
        border: 1px solid rgba(255, 255, 255, 0.1);
        font-family: var(--font-mono, monospace);
        font-size: 0.65rem;
        font-weight: 700;
        color: rgba(240, 244, 248, 0.85);
        pointer-events: none;
        user-select: none;
      }

      .timeline-section-overlay.selected .section-tag {
        background: rgba(220, 38, 38, 0.85);
        border-color: #ef4444;
        color: #ffffff;
      }

      .section-delete-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        border-radius: 999px;
        background: #dc2626;
        color: #ffffff;
        font-family: var(--font-heading, sans-serif);
        font-size: 0.72rem;
        font-weight: 700;
        border: 1px solid rgba(255, 255, 255, 0.3);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.6), 0 0 8px rgba(220, 38, 38, 0.5);
        cursor: pointer;
        transition: transform 0.15s ease, background 0.15s ease;
        margin-bottom: 6px;
        z-index: 6;
      }

      .section-delete-pill:hover {
        background: #ef4444;
        transform: scale(1.05);
      }

      /* Confirmation Warning Modal */
      .confirm-modal-overlay {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.72);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 1000;
        padding: 16px;
      }

      .confirm-modal-card {
        background: #11151e;
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 14px;
        padding: 24px;
        width: 100%;
        max-width: 420px;
        box-shadow: 0 20px 48px rgba(0, 0, 0, 0.6);
        text-align: center;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 12px;
      }

      .confirm-modal-icon {
        width: 48px;
        height: 48px;
        border-radius: 50%;
        background: rgba(239, 68, 68, 0.12);
        display: flex;
        align-items: center;
        justify-content: center;
        margin-bottom: 4px;
      }

      .confirm-modal-title {
        margin: 0;
        font-size: 1.25rem;
        font-weight: 700;
        color: #f1f5f9;
      }

      .confirm-modal-message {
        margin: 0;
        font-size: 0.92rem;
        line-height: 1.5;
        color: #94a3b8;
      }

      .confirm-modal-actions {
        display: flex;
        align-items: center;
        gap: 12px;
        width: 100%;
        justify-content: center;
        margin-top: 8px;
      }

      .btn-secondary,
      .btn-cancel,
      .btn-end {
        appearance: none;
        border: 1px solid transparent;
        border-radius: 10px;
        padding: 0.72rem 1.2rem;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
        transition: opacity 0.2s ease, transform 0.2s ease;
      }

      .btn-secondary,
      .btn-cancel {
        background: rgba(255, 255, 255, 0.06);
        color: #eef2f7;
        border-color: rgba(255, 255, 255, 0.08);
      }

      .btn-end {
        background: linear-gradient(135deg, #b31317, #d7252a);
        color: #fff;
        border-color: rgba(255, 255, 255, 0.08);
      }

      .btn-secondary:disabled,
      .btn-cancel:disabled,
      .btn-end:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }

      /* ---- Inserted Media Clips ---- */

      .inserted-media-clip {
        background: rgba(16, 185, 129, 0.10);
        border-left: 2px solid #10b981;
        border-right: 2px solid #10b981;
        border-top: none;
        border-bottom: none;
        transition: background 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
      }

      .inserted-media-clip:hover {
        background: rgba(16, 185, 129, 0.17);
      }

      .inserted-media-clip.selected {
        background: rgba(16, 185, 129, 0.28);
        border: 2px solid #10b981;
        box-shadow: inset 0 0 0 1px rgba(16, 185, 129, 0.8), 0 0 16px rgba(16, 185, 129, 0.35);
        z-index: 5;
      }

      .inserted-media-clip--image {
        background: rgba(99, 102, 241, 0.10);
        border-left-color: #818cf8;
        border-right-color: #818cf8;
      }

      .inserted-media-clip--image:hover {
        background: rgba(99, 102, 241, 0.17);
      }

      .inserted-media-clip--image.selected {
        background: rgba(99, 102, 241, 0.28);
        border-color: #818cf8;
        box-shadow: inset 0 0 0 1px rgba(129, 140, 248, 0.8), 0 0 16px rgba(129, 140, 248, 0.35);
      }

      .inserted-media-tag {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 2px 7px;
        border-radius: 4px;
        background: rgba(15, 20, 28, 0.82);
        border: 1px solid rgba(255, 255, 255, 0.12);
        font-family: var(--font-mono, monospace);
        font-size: 0.62rem;
        font-weight: 700;
        color: rgba(240, 244, 248, 0.92);
        max-width: calc(100% - 8px);
        overflow: hidden;
        pointer-events: none;
        user-select: none;
      }

      .inserted-media-clip.selected .inserted-media-tag {
        background: rgba(10, 14, 20, 0.9);
        border-color: rgba(255, 255, 255, 0.25);
      }

      .inserted-media-icon {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 0.75rem;
        line-height: 1;
        color: #10b981;
      }

      .inserted-media-clip--image .inserted-media-icon {
        color: #818cf8;
      }

      .inserted-media-name {
        flex: 1 1 auto;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        max-width: 120px;
      }

      .inserted-media-dur {
        flex: 0 0 auto;
        color: rgba(200, 210, 220, 0.7);
        font-size: 0.58rem;
      }

      .section-delete-pill--media {
        background: linear-gradient(135deg, #065f46, #059669);
      }

      .section-delete-pill--media:hover {
        background: #10b981;
      }

      .inserted-media-clip--image .section-delete-pill--media {
        background: linear-gradient(135deg, #3730a3, #4f46e5);
      }

      .inserted-media-clip--image .section-delete-pill--media:hover {
        background: #6366f1;
      }

      .media-resize-handle {
        position: absolute;
        top: 0;
        bottom: 0;
        width: 14px;
        z-index: 12;
        cursor: ew-resize;
        display: flex;
        align-items: center;
        justify-content: center;
        touch-action: none;
        user-select: none;
      }

      .media-resize-handle--left {
        left: 0;
      }

      .media-resize-handle--right {
        right: 0;
      }

      .resize-handle-bar {
        display: block;
        width: 4px;
        height: 22px;
        border-radius: 2px;
        background: rgba(255, 255, 255, 0.45);
        transition: background 0.15s ease, height 0.15s ease;
      }

      .timeline-section-overlay.selected .resize-handle-bar,
      .media-resize-handle:hover .resize-handle-bar {
        background: #ffffff;
        height: 32px;
      }

      .inserted-media-clip--video .timeline-section-overlay.selected .resize-handle-bar,
      .inserted-media-clip--video .media-resize-handle:hover .resize-handle-bar {
        background: #34d399;
      }

      .inserted-media-clip--image .timeline-section-overlay.selected .resize-handle-bar,
      .inserted-media-clip--image .media-resize-handle:hover .resize-handle-bar {
        background: #a5b4fc;
      }
    `,
  ],
})
export class SessionEditorPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly sessions = inject(SessionsService);
  private readonly sessionNotes = inject(SessionNotesService);
  private readonly explanationsService = inject(ExplanationsService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly cdr = inject(ChangeDetectorRef);

  @ViewChild('sessionBar') private readonly sessionBarRef?: ElementRef<HTMLDivElement>;
  @ViewChild('videoReview') private readonly videoReview?: VideoReviewComponent;
  @ViewChild('editorRulerSection') private readonly editorRulerSectionRef?: ElementRef<HTMLElement>;
  @ViewChild('timelineScrollSurface') private readonly timelineScrollSurfaceRef?: ElementRef<HTMLDivElement>;
  @ViewChild('mediaFileInput') private readonly mediaFileInputRef?: ElementRef<HTMLInputElement>;

  readonly sessionId = this.route.snapshot.paramMap.get('sessionId');
  public isDraggingTimeline = false;
  readonly videoUrl = signal<SafeResourceUrl | null>(null);
  readonly youtubeVideoId = signal<string | null>(null);
  private savedReview: SoloReviewState | null = null;
  private reviewRestored = false;
  private markersLoaded = false;
  private sourceReady = false;
  readonly editorNotice = signal<string | null>(null);
  private videoRawUrl: string | null = null;
  /** Finite media duration in ms, after WebM Infinity/NaN is resolved. */
  private sourceDurationMs: number | null = null;
  private narrationDurationSeconds: number | null = null;
  private resolvingDuration = false;
  private sourceLoadToken = 0;
  private filmstripSourceUrl: string | null = null;
  private readonly recordingUnavailableMessage = 'This session has no recording ready to edit.';
  readonly filmstripThumbnails = signal<FilmstripThumbnail[]>([]);
  private filmstripGenerating = false;
  private filmstripGenerationId = 0;
  private isDestroyed = false;
  readonly editDraft = signal<SessionEditDraft>({ skip_ranges: [], text_overlays: [], photo_overlays: [] });
  readonly canUndo = signal(false);
  readonly canRedo = signal(false);
  readonly selectedRange = signal<SessionRangeSelection | null>(null);
  readonly splitPoints = signal<number[]>([]);
  readonly clips = signal<TimelineClip[]>([]);
  readonly selectedSectionIndex = signal<number | null>(null);
  readonly currentTimelineSeconds = signal<number>(0);

  pendingDeleteSection: VideoSection | null = null;
  pendingAnnotationCount = 0;

  get videoSections(): VideoSection[] {
    const clips = this.clips();
    const sections: VideoSection[] = [];
    let accumulatedMs = 0;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      // For inserted media clips use their declared duration; for source clips use sourceEnd-sourceStart
      const durationMs = clip.insertedMedia
        ? clip.insertedMedia.durationMs
        : Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
      sections.push({
        index: i,
        clipId: clip.id,
        startMs: accumulatedMs,
        endMs: accumulatedMs + durationMs,
        durationMs,
        isInsertedMedia: !!clip.insertedMedia,
        insertedMedia: clip.insertedMedia,
      });
      accumulatedMs += durationMs;
    }
    return sections;
  }

  get splitPointsFromClips(): number[] {
    const sections = this.videoSections;
    if (sections.length <= 1) return [];
    return sections.slice(0, -1).map((s) => s.endMs);
  }

  get activeClip(): TimelineClip | null {
    return this.resolveClipAt(this.currentTimelineSeconds() * 1000)?.clip ?? null;
  }

  get activeInsertedMedia(): InsertedMediaClip | null {
    return this.activeClip?.insertedMedia ?? null;
  }

  get activeInsertedMediaTimeSeconds(): number {
    const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
    const media = resolved?.clip.insertedMedia;
    if (!resolved || !media) return 0;
    return ((media.trimStartMs ?? 0) + resolved.offsetMs) / 1000;
  }

  resizingClip: {
    sectionIndex: number;
    clipId: string;
    edge: 'left' | 'right';
    initialClientX: number;
    initialDurationMs: number;
    initialTrimStartMs: number;
    originalDurationMs: number;
    type: 'image' | 'video';
  } | null = null;

  /** User wants the edited timeline to keep playing across clip boundaries. */
  private timelinePlaying = false;
  private pendingPlay = false;
  /** Ignore the pause event fired when an inserted video reaches its end. */
  private handoffPlay = false;
  /** A clip switch is queued; media timeupdates must not move the playhead until it lands. */
  private clipSyncPending = false;
  private applyingClipSync = false;
  private clipSyncTimer: number | null = null;
  private playbackRaf = 0;
  private imageClock: { clipId: string; lastTick: number; offsetMs: number } | null = null;
  private insertedRetryAt = 0;

  private noteRows: SessionNoteRow[] = [];
  private flagRows: SessionNoteRow[] = [];
  private explanationRows: ExplanationRow[] = [];
  private undoStack: EditorHistoryState[] = [];
  private redoStack: EditorHistoryState[] = [];
  private rangeDragStartMs: number | null = null;
  private rangeDragging = false;
  private pixelsPerSecond = 120;
  private autoScrollTimer: number | null = null;

  get timelineRenderWidthPx(): number {
    const totalSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
    return Math.max(this.editorRulerSectionRef?.nativeElement.clientWidth ?? 0, totalSeconds * this.pixelsPerSecond);
  }

  get playheadLeftPx(): number {
    const currentSeconds = this.currentTimelineSeconds();
    return Math.max(0, Math.min(this.timelineRenderWidthPx, this.secondsToPixels(currentSeconds)));
  }

  get tooltipLeftPx(): number {
    const ruler = this.editorRulerSectionRef?.nativeElement;
    const scrollLeft = ruler?.scrollLeft ?? 0;
    const surface = this.timelineScrollSurfaceRef?.nativeElement;
    const offset = (ruler?.clientLeft ?? 1) + (surface?.offsetLeft ?? 14);
    return offset + this.playheadLeftPx - scrollLeft;
  }

  get playheadPercent(): number {
    const totalMs = this.getSessionDurationMs();
    if (totalMs <= 0) return 0;
    const currentSeconds = this.currentTimelineSeconds();
    return Math.max(0, Math.min(100, (currentSeconds / (totalMs / 1000)) * 100));
  }

  get timelineMarks(): Array<{ seconds: number; leftPx: number; showLabel: boolean }> {
    const totalSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
    if (totalSeconds <= 0) {
      return [{ seconds: 0, leftPx: 0, showLabel: true }];
    }

    const { gridStep, labelStep } = this.getAdaptiveSteps();
    const marks: Array<{ seconds: number; leftPx: number; showLabel: boolean }> = [];
    const maxSeconds = Math.ceil(totalSeconds / gridStep) * gridStep;
    let previousSecondValue = Number.NEGATIVE_INFINITY;

    for (let seconds = 0; seconds <= maxSeconds + 0.0001; seconds += gridStep) {
      const clamped = Math.min(seconds, totalSeconds);
      const isMajor =
        Math.abs(clamped % labelStep) < 1e-4 ||
        Math.abs((clamped % labelStep) - labelStep) < 1e-4;
      const secondsValue = Number(clamped.toFixed(3));

      if (Math.abs(secondsValue - previousSecondValue) < 1e-6) {
        continue;
      }

      previousSecondValue = secondsValue;
      marks.push({
        seconds: clamped,
        leftPx: this.secondsToPixels(clamped),
        showLabel: isMajor,
      });
    }

    return marks;
  }

  get timelineTicks(): number[] {
    const count = 11;
    return Array.from({ length: count }, (_, index) => index / (count - 1));
  }

  get timelineMarkers(): TimelineMarker[] {
    const photoOverlays = this.editDraft().photo_overlays ?? [];
    const markers: TimelineMarker[] = [
      ...this.flagRows.map((row) => ({
        id: row.id,
        kind: 'flag' as const,
        timestampMs: (Number(row.video_timestamp) || 0) * 1000,
        label: row.category ?? 'Flag',
        category: row.category ?? 'mistake',
        row,
      })),
      ...this.noteRows.map((row) => ({
        id: row.id,
        kind: 'note' as const,
        timestampMs: (Number(row.video_timestamp) || 0) * 1000,
        label: row.text?.trim() || row.category || 'Note',
        category: row.category ?? 'mistake',
        row,
      })),
      ...this.explanationRows.map((row) => ({
        id: row.id,
        kind: 'explanation' as const,
        timestampMs: (Number(row.video_timestamp) || 0) * 1000,
        label: row.title?.trim() || 'Explanation',
        category: 'explanation',
        row,
      })),
      ...photoOverlays.map((photo) => ({
        id: photo.id,
        kind: 'photo' as const,
        timestampMs: photo.start_ms,
        label: 'Photo Overlay',
        category: 'photo',
        row: photo,
      })),
    ];

    return markers.sort((a, b) => a.timestampMs - b.timestampMs);
  }

  ngOnInit(): void {
    void this.loadSession();
  }

  ngAfterViewInit(): void {
    this.startPlayheadAutoScroll();
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    this.stopPlayheadAutoScroll();
    this.stopInsertedMediaPlayback();
  }

  private startPlayheadAutoScroll(): void {
    this.stopPlayheadAutoScroll();
    this.autoScrollTimer = window.setInterval(() => {
      if (this.videoReview?.isPlaying) {
        this.ensurePlayheadVisible();
      }
    }, 150);
  }

  private stopPlayheadAutoScroll(): void {
    if (this.autoScrollTimer !== null) {
      clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
  }

  zoomIn(): void {
    this.pixelsPerSecond = this.pixelsPerSecond * 1.35 + 30;
    this.ensurePlayheadVisible();
  }

  zoomOut(): void {
    const minimum = this.getFitPixelsPerSecond();
    this.pixelsPerSecond = Math.max(minimum, this.pixelsPerSecond * 0.75 - 15);
    this.ensurePlayheadVisible();
  }

  resetZoom(): void {
    this.pixelsPerSecond = this.getFitPixelsPerSecond();
    this.ensurePlayheadVisible();
  }

  private getFitPixelsPerSecond(): number {
    const durationSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
    const sectionWidth = this.editorRulerSectionRef?.nativeElement.clientWidth ?? 900;
    if (durationSeconds <= 0) return 120;
    return Math.max(80, sectionWidth / durationSeconds);
  }

  private getAdaptiveSteps(): { gridStep: number; labelStep: number } {
    if (this.pixelsPerSecond >= 360) {
      return { gridStep: 0.25, labelStep: 1 };
    }
    if (this.pixelsPerSecond >= 180) {
      return { gridStep: 0.5, labelStep: 1 };
    }
    if (this.pixelsPerSecond >= 80) {
      return { gridStep: 1, labelStep: 5 };
    }
    if (this.pixelsPerSecond >= 30) {
      return { gridStep: 2, labelStep: 10 };
    }
    if (this.pixelsPerSecond >= 12) {
      return { gridStep: 5, labelStep: 30 };
    }
    return { gridStep: 10, labelStep: 60 };
  }

  private getGridStepSeconds(): number {
    return this.getAdaptiveSteps().gridStep;
  }

  secondsToPixels(seconds: number): number {
    return seconds * this.pixelsPerSecond;
  }

  private ensurePlayheadVisible(): void {
    const section = this.editorRulerSectionRef?.nativeElement;
    if (!section) return;

    const left = this.playheadLeftPx;
    const scrollLeft = section.scrollLeft;
    const viewportRight = section.scrollLeft + section.clientWidth;
    const padding = 40;

    if (left < scrollLeft + padding) {
      section.scrollLeft = Math.max(0, left - padding);
    } else if (left > viewportRight - padding) {
      section.scrollLeft = left - section.clientWidth + padding;
    }
  }

  /** Gameplay file, or null when the solo session source is YouTube or missing. */
  private gameplayVideoUrl(session: ReviewSession | null): string | null {
    if (!session || session.session_type !== 'solo_recording') return null;
    return session.video_url?.trim() || null;
  }

  private async loadSession(): Promise<void> {
    if (!this.sessionId) {
      this.editorNotice.set(this.recordingUnavailableMessage);
      this.videoUrl.set(null);
      return;
    }

    try {
      const session = await this.sessions.getSession(this.sessionId);
      const narrationSeconds = this.finiteDuration(Number(session?.narration_duration_seconds));
      this.narrationDurationSeconds = narrationSeconds;
      this.savedReview = session?.review_state ?? null;
      this.reviewRestored = false;
      this.sourceReady = false;
      const url = this.gameplayVideoUrl(session);
      const youtubeId = !url && session?.session_type === 'solo_recording'
        ? session.youtube_video_id?.trim() || null
        : null;

      if (!url && !youtubeId) {
        this.editorNotice.set(this.recordingUnavailableMessage);
        this.videoRawUrl = null;
        this.videoUrl.set(null);
        this.youtubeVideoId.set(null);
        this.sourceDurationMs = null;
        return;
      }

      this.editorNotice.set(null);
      this.youtubeVideoId.set(youtubeId);
      if (this.videoRawUrl !== url) {
        this.filmstripGenerationId++;
        this.filmstripThumbnails.set([]);
        this.filmstripSourceUrl = null;
        this.sourceDurationMs = null;
      }
      this.videoRawUrl = url;
      this.videoUrl.set(url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null);

      const draft = session?.edit_draft ?? { skip_ranges: [], text_overlays: [], photo_overlays: [] };
      this.editDraft.set({
        skip_ranges: this.normalizeSkipRanges(draft.skip_ranges),
        text_overlays: draft.text_overlays ?? [],
        photo_overlays: draft.photo_overlays ?? [],
        clips: draft.clips ?? [],
      });
      if (draft.split_points && draft.split_points.length > 0) {
        this.splitPoints.set([...draft.split_points]);
      }
      if ((draft.clips?.length ?? 0) > 0) {
        this.initClips(0);
      }

      await this.loadTimelineMarkers();
      this.cdr.markForCheck();
    } catch (error) {
      console.error('[session-editor] failed to load session', error);
      this.videoRawUrl = null;
      this.videoUrl.set(null);
      this.youtubeVideoId.set(null);
      this.sourceDurationMs = null;
      this.editorNotice.set(this.errorMessage(error));
      this.cdr.markForCheck();
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === 'string' && message.trim()) return message;
    }
    return String(error);
  }

  private finiteDuration(value: number | null | undefined): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    return value;
  }

  private async loadTimelineMarkers(): Promise<void> {
    if (!this.sessionId) return;

    try {
      const [noteRows, explanationRows] = await Promise.all([
        this.sessionNotes.listForSession(this.sessionId),
        this.explanationsService.listForSession(this.sessionId),
      ]);
      this.noteRows = noteRows.filter((row) => !!(row.text ?? '').trim());
      this.flagRows = noteRows.filter((row) => !(row.text ?? '').trim());
      this.explanationRows = explanationRows;
    } catch (error) {
      console.error('[session-editor] failed to load timeline markers', error);
      this.noteRows = [];
      this.flagRows = [];
      this.explanationRows = [];
    }
    this.markersLoaded = true;
    this.restoreSavedReview();
    this.cdr.markForCheck();
  }

  onTimelinePointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    this.isDraggingTimeline = true;
    this.seekTimelineFromPointer(event);
  }

  onTimelinePointerMove(event: PointerEvent): void {
    if (!this.isDraggingTimeline) return;
    this.seekTimelineFromPointer(event);
  }

  onTimelinePointerUp(): void {
    this.isDraggingTimeline = false;
  }

  onTimelineScroll(): void {
    this.cdr.markForCheck();
  }

  private seekTimelineFromPointer(event: PointerEvent): void {
    const ruler = this.editorRulerSectionRef?.nativeElement;
    if (!ruler) return;
    const rect = ruler.getBoundingClientRect();
    const totalSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
    const x = Math.min(Math.max(event.clientX - rect.left + ruler.scrollLeft, 0), this.timelineRenderWidthPx);
    const seconds = (x / Math.max(this.timelineRenderWidthPx, 1)) * totalSeconds;
    this.seekTimelineTo(seconds);
  }

  markerGlyph(kind: TimelineMarker['kind']): string {
    if (kind === 'flag') return 'F';
    if (kind === 'note') return 'N';
    if (kind === 'explanation') return 'D';
    return 'P';
  }

  seekToMarker(marker: TimelineMarker): void {
    if (marker.kind === 'explanation') this.videoReview?.selectExplanation(marker.id);
    const seconds = Math.max(0, marker.timestampMs / 1000);
    this.seekTimelineTo(seconds);
  }

  onEditorSessionNotes(rows: SessionNoteRow[]): void {
    this.noteRows = rows.filter((row) => !!(row.text ?? '').trim());
    this.flagRows = rows.filter((row) => !(row.text ?? '').trim());
    this.cdr.markForCheck();
  }

  onEditorExplanations(rows: ExplanationRow[]): void {
    const incoming = new Map(rows.map((row) => [row.id, row]));
    const seen = new Set(this.explanationRows.map((row) => row.id));
    this.explanationRows = [
      ...this.explanationRows.map((row) => {
        const next = incoming.get(row.id);
        return next ? { ...row, draw_events: next.draw_events, title: next.title } : row;
      }),
      ...rows.filter((row) => !seen.has(row.id)),
    ];
    this.cdr.markForCheck();
  }

  async deleteMarker(marker: TimelineMarker, event?: Event): Promise<void> {
    event?.preventDefault();
    event?.stopPropagation();

    if (!this.sessionId) return;

    this.pushHistorySnapshot();

    try {
      if (marker.kind === 'flag' || marker.kind === 'note') {
        await this.sessionNotes.deleteNote(marker.id, this.sessionId ?? undefined);
        if (marker.kind === 'flag') {
          this.flagRows = this.flagRows.filter((row) => row.id !== marker.id);
        } else {
          this.noteRows = this.noteRows.filter((row) => row.id !== marker.id);
        }
        this.videoReview?.dropAnnotation(marker.id);
      } else if (marker.kind === 'explanation') {
        await this.explanationsService.deleteExplanation(marker.id, this.sessionId ?? undefined);
        this.explanationRows = this.explanationRows.filter((row) => row.id !== marker.id);
        this.videoReview?.dropExplanation(marker.id);
      } else if (marker.kind === 'photo') {
        const draft = this.editDraft();
        const nextPhotos = (draft.photo_overlays ?? []).filter((p) => p.id !== marker.id);
        this.editDraft.set({ ...draft, photo_overlays: nextPhotos });
        void this.persistDraft();
      }
      this.cdr.markForCheck();
    } catch (error) {
      console.error('[session-editor] failed to delete marker', error);
      this.undo();
    }
  }

  startSessionRangeDrag(event: PointerEvent): void {
    if (event.button !== 0) return;
    const bar = this.sessionBarRef?.nativeElement;
    if (!bar) return;

    const expectedMs = this.pointerClientXToMs(event.clientX, bar.getBoundingClientRect());
    this.rangeDragStartMs = expectedMs;
    this.rangeDragging = true;
    this.selectedRange.set({ startMs: expectedMs, endMs: expectedMs });
    this.cdr.markForCheck();
  }

  @HostListener('document:pointermove', ['$event'])
  onPointerMove(event: PointerEvent): void {
    if (this.resizingClip) {
      this.onClipResizePointerMove(event);
      return;
    }
    if (!this.rangeDragging || !this.sessionBarRef) return;
    const bar = this.sessionBarRef.nativeElement;
    const dragMs = this.pointerClientXToMs(event.clientX, bar.getBoundingClientRect());
    const start = this.rangeDragStartMs ?? dragMs;
    const nextStart = Math.min(start, dragMs);
    const nextEnd = Math.max(start, dragMs);
    this.selectedRange.set({ startMs: nextStart, endMs: nextEnd });
    this.cdr.markForCheck();
  }

  @HostListener('document:pointerup', ['$event'])
  onPointerUp(event?: PointerEvent): void {
    if (this.resizingClip) {
      this.onClipResizePointerUp(event);
    }
    if (this.isDraggingTimeline) {
      this.isDraggingTimeline = false;
      this.cdr.markForCheck();
    }
    if (!this.rangeDragging) return;
    this.rangeDragging = false;
    this.rangeDragStartMs = null;
    this.cdr.markForCheck();
  }

  canMarkSkip(): boolean {
    const selection = this.selectedRange();
    return !!selection && selection.endMs > selection.startMs;
  }

  addSelectedSkipRange(): void {
    const selection = this.selectedRange();
    if (!selection || !this.canMarkSkip()) return;

    this.pushHistorySnapshot();
    const start = Math.min(selection.startMs, selection.endMs);
    const end = Math.max(selection.startMs, selection.endMs);
    const nextRanges: Array<[number, number]> = [...this.editDraft().skip_ranges, [start, end] as [number, number]];
    const sortedRanges = nextRanges.sort((a, b) => a[0] - b[0]);

    this.editDraft.set({
      ...this.editDraft(),
      skip_ranges: sortedRanges,
    });

    void this.persistDraft();
    this.selectedRange.set(null);
    this.cdr.markForCheck();
  }

  removeSkipRange(index: number, event?: Event): void {
    event?.preventDefault();
    event?.stopPropagation();

    if (index < 0 || index >= this.editDraft().skip_ranges.length) return;
    this.pushHistorySnapshot();

    const nextRanges: Array<[number, number]> = this.editDraft().skip_ranges.filter(
      (_, currentIndex) => currentIndex !== index
    ) as Array<[number, number]>;
    this.editDraft.set({
      ...this.editDraft(),
      skip_ranges: nextRanges,
    });

    void this.persistDraft();
    this.cdr.markForCheck();
  }

  undo(): void {
    if (!this.undoStack.length) return;
    const current = this.snapshotState();
    this.redoStack.push(current);
    const previous = this.undoStack.pop()!;
    this.applySnapshot(previous);
    this.syncHistoryState();
  }

  redo(): void {
    if (!this.redoStack.length) return;
    const current = this.snapshotState();
    this.undoStack.push(current);
    const next = this.redoStack.pop()!;
    this.applySnapshot(next);
    this.syncHistoryState();
  }

  private pushHistorySnapshot(): void {
    const snapshot = this.snapshotState();
    const last = this.undoStack[this.undoStack.length - 1];
    if (last && JSON.stringify(last) === JSON.stringify(snapshot)) return;
    this.undoStack.push(snapshot);
    this.redoStack = [];
    this.syncHistoryState();
  }

  onTextOverlaysChange(overlays: SessionTextOverlay[]): void {
    this.pushHistorySnapshot();
    this.editDraft.set({
      ...this.editDraft(),
      text_overlays: overlays,
    });
    void this.persistDraft();
  }

  onPhotoOverlaysChange(overlays: SessionPhotoOverlay[]): void {
    this.pushHistorySnapshot();
    this.editDraft.set({
      ...this.editDraft(),
      photo_overlays: overlays,
    });
    void this.persistDraft();
  }

  onSplitPointsChange(points: number[]): void {
    const clips = this.clips();
    if (!clips.length) return;

    const existing = new Set(this.splitPointsFromClips);
    const addedPoint = points.find((p) => !existing.has(p));

    if (addedPoint != null) {
      this.splitClipAtTimelineMs(addedPoint);
    } else {
      this.splitPoints.set(points);
    }
    this.cdr.markForCheck();
  }

  splitClipAtTimelineMs(timelineMs: number): void {
    const clips = this.clips();
    let accumulatedMs = 0;
    const nextClips: TimelineClip[] = [];
    let splitOccurred = false;

    for (const clip of clips) {
      // Inserted media clips cannot be split — they are atomic
      const clipDuration = clip.insertedMedia
        ? clip.insertedMedia.durationMs
        : Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
      const clipStart = accumulatedMs;
      const clipEnd = accumulatedMs + clipDuration;

      if (!splitOccurred && timelineMs > clipStart + 50 && timelineMs < clipEnd - 50) {
        const offsetMs = timelineMs - clipStart;
        if (clip.insertedMedia) {
          const media = clip.insertedMedia;
          const currentTrim = media.trimStartMs ?? 0;
          nextClips.push({
            id: `clip-${Date.now()}-1`,
            sourceStartMs: clip.sourceStartMs,
            sourceEndMs: clip.sourceStartMs,
            insertedMedia: {
              ...media,
              trimStartMs: currentTrim,
              durationMs: offsetMs,
            },
          });
          nextClips.push({
            id: `clip-${Date.now()}-2`,
            sourceStartMs: clip.sourceStartMs,
            sourceEndMs: clip.sourceStartMs,
            insertedMedia: {
              ...media,
              trimStartMs: currentTrim + offsetMs,
              durationMs: clipDuration - offsetMs,
            },
          });
        } else {
          const splitSourceMs = clip.sourceStartMs + offsetMs;
          nextClips.push({
            id: `clip-${Date.now()}-1`,
            sourceStartMs: clip.sourceStartMs,
            sourceEndMs: splitSourceMs,
          });
          nextClips.push({
            id: `clip-${Date.now()}-2`,
            sourceStartMs: splitSourceMs,
            sourceEndMs: clip.sourceEndMs,
          });
        }
        splitOccurred = true;
      } else {
        nextClips.push(clip);
      }
      accumulatedMs += clipDuration;
    }

    if (splitOccurred) {
      this.pushHistorySnapshot();
      this.clips.set(nextClips);
      this.splitPoints.set(this.splitPointsFromClips);
      this.selectedSectionIndex.set(null);
      this.updateSkipRangesFromClips();
      this.cdr.markForCheck();
    }
  }

  // ---- Add Media to Timeline ----

  /** Triggered by the Add Media button in video-review editor mode. */
  onAddMediaRequest(): void {
    this.mediaFileInputRef?.nativeElement.click();
  }

  /** Handles the file selected from the hidden media file input. */
  onMediaFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!input) return;
    // Reset so same file can be picked again
    input.value = '';
    if (!file) return;

    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');
    if (!isImage && !isVideo) return;

    const objectUrl = URL.createObjectURL(file);

    if (isImage) {
      // Images get a fixed default duration of 5 seconds
      this.insertMediaAtPlayhead({
        name: file.name,
        url: objectUrl,
        durationMs: 5000,
        originalDurationMs: 5000,
        trimStartMs: 0,
        type: 'image',
      });
    } else {
      // Videos: probe the actual duration before inserting
      const probe = document.createElement('video');
      probe.preload = 'metadata';
      probe.muted = true;
      probe.src = objectUrl;
      probe.addEventListener('loadedmetadata', () => {
        const dur = Number.isFinite(probe.duration) && probe.duration > 0
          ? Math.round(probe.duration * 1000)
          : 5000;
        probe.src = '';
        this.insertMediaAtPlayhead({
          name: file.name,
          url: objectUrl,
          durationMs: dur,
          originalDurationMs: dur,
          trimStartMs: 0,
          type: 'video',
        });
      }, { once: true });
      probe.addEventListener('error', () => {
        // Fallback: insert with 5s duration if metadata fails
        probe.src = '';
        this.insertMediaAtPlayhead({
          name: file.name,
          url: objectUrl,
          durationMs: 5000,
          originalDurationMs: 5000,
          trimStartMs: 0,
          type: 'video',
        });
      }, { once: true });
      probe.load();
    }
  }

  /**
   * Inserts an external media clip at the current playhead position.
   *
   * Algorithm:
   * 1. Find which clip the playhead currently falls inside.
   * 2. If it's a source clip, split it at the exact playhead point.
   * 3. Insert the new media clip between the two halves.
   * 4. If playhead is exactly at a boundary, insert at that boundary.
   */
  insertMediaAtPlayhead(media: InsertedMediaClip): void {
    const clips = this.clips();
    const insertAtTimelineMs = Math.round(this.currentTimelineSeconds() * 1000);

    this.pushHistorySnapshot();

    let accumulatedMs = 0;
    const nextClips: TimelineClip[] = [];
    let inserted = false;
    const newClipId = `media-${Date.now()}`;

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const clipDuration = clip.insertedMedia
        ? clip.insertedMedia.durationMs
        : Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
      const clipStart = accumulatedMs;
      const clipEnd = accumulatedMs + clipDuration;

      if (!inserted && insertAtTimelineMs >= clipStart && insertAtTimelineMs <= clipEnd) {
        if (clip.insertedMedia) {
          // Playhead is inside an inserted media clip — insert before it
          nextClips.push({
            id: newClipId,
            sourceStartMs: clip.sourceStartMs,
            sourceEndMs: clip.sourceStartMs,
            insertedMedia: media,
          });
          nextClips.push(clip);
        } else {
          // Source clip: split at playhead and insert media between halves
          const offsetMs = insertAtTimelineMs - clipStart;
          const splitSourceMs = clip.sourceStartMs + offsetMs;

          // Left half (may be zero-duration if inserting at start)
          if (splitSourceMs > clip.sourceStartMs) {
            nextClips.push({
              id: `clip-${Date.now()}-L`,
              sourceStartMs: clip.sourceStartMs,
              sourceEndMs: splitSourceMs,
            });
          }

          // Inserted media clip
          nextClips.push({
            id: newClipId,
            sourceStartMs: splitSourceMs,
            sourceEndMs: splitSourceMs,
            insertedMedia: media,
          });

          // Right half (may be zero-duration if inserting at end)
          if (splitSourceMs < clip.sourceEndMs) {
            nextClips.push({
              id: `clip-${Date.now()}-R`,
              sourceStartMs: splitSourceMs,
              sourceEndMs: clip.sourceEndMs,
            });
          }
        }
        inserted = true;
      } else {
        nextClips.push(clip);
      }

      accumulatedMs += clipDuration;
    }

    // If not inserted yet (playhead at or past the end), append at the end
    if (!inserted) {
      const last = clips[clips.length - 1];
      const insertSourceMs = last ? (last.insertedMedia ? last.sourceStartMs : last.sourceEndMs) : 0;
      nextClips.push({
        id: newClipId,
        sourceStartMs: insertSourceMs,
        sourceEndMs: insertSourceMs,
        insertedMedia: media,
      });
    }

    // Filter out zero-duration source clips (degenerate splits)
    const filteredClips = nextClips.filter(
      (c) => c.insertedMedia || (c.sourceEndMs - c.sourceStartMs) > 0
    );

    this.clips.set(filteredClips);
    this.splitPoints.set(this.splitPointsFromClips);
    this.selectedSectionIndex.set(null);
    this.updateSkipRangesFromClips();

    // Advance playhead to just after the inserted clip
    const newTimelineMs = insertAtTimelineMs + media.durationMs;
    this.currentTimelineSeconds.set(newTimelineMs / 1000);
    this.ensurePlayheadVisible();
    this.cdr.markForCheck();
  }


  onSectionClick(sec: VideoSection, event: MouseEvent): void {
    event.stopPropagation();
    this.selectedSectionIndex.set(sec.index);

    const ruler = this.editorRulerSectionRef?.nativeElement;
    if (ruler) {
      const rect = ruler.getBoundingClientRect();
      const totalSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
      const x = Math.min(Math.max(event.clientX - rect.left + ruler.scrollLeft, 0), this.timelineRenderWidthPx);
      const seconds = (x / Math.max(this.timelineRenderWidthPx, 1)) * totalSeconds;
      this.seekTimelineTo(seconds);
    }
  }

  startClipResize(sec: VideoSection, edge: 'left' | 'right', event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();

    const clips = this.clips();
    const clip = clips[sec.index];
    if (!clip || !clip.insertedMedia) return;

    this.pushHistorySnapshot();

    const media = clip.insertedMedia;
    const origDur = media.originalDurationMs ?? (media.type === 'video' ? media.durationMs : Infinity);
    const trimStart = media.trimStartMs ?? 0;

    this.resizingClip = {
      sectionIndex: sec.index,
      clipId: clip.id,
      edge,
      initialClientX: event.clientX,
      initialDurationMs: media.durationMs,
      initialTrimStartMs: trimStart,
      originalDurationMs: origDur,
      type: media.type,
    };
    this.selectedSectionIndex.set(sec.index);
    this.cdr.markForCheck();
  }

  onClipResizePointerMove(event: PointerEvent): void {
    if (!this.resizingClip) return;
    const { sectionIndex, edge, initialClientX, initialDurationMs, initialTrimStartMs, originalDurationMs, type } = this.resizingClip;
    const deltaPx = event.clientX - initialClientX;
    const deltaMs = Math.round((deltaPx / this.pixelsPerSecond) * 1000);
    const minDurMs = 500; // minimum 0.5s duration

    const clips = [...this.clips()];
    const clip = clips[sectionIndex];
    if (!clip || !clip.insertedMedia) return;

    let newDurationMs = initialDurationMs;
    let newTrimStartMs = initialTrimStartMs;

    if (edge === 'right') {
      if (type === 'video') {
        const maxDur = Math.max(minDurMs, originalDurationMs - initialTrimStartMs);
        newDurationMs = Math.max(minDurMs, Math.min(maxDur, initialDurationMs + deltaMs));
      } else {
        newDurationMs = Math.max(minDurMs, initialDurationMs + deltaMs);
      }
    } else {
      if (type === 'video') {
        const minDelta = -initialTrimStartMs;
        const maxDelta = initialDurationMs - minDurMs;
        const clampedDelta = Math.max(minDelta, Math.min(maxDelta, deltaMs));
        newTrimStartMs = initialTrimStartMs + clampedDelta;
        newDurationMs = initialDurationMs - clampedDelta;
      } else {
        newDurationMs = Math.max(minDurMs, initialDurationMs - deltaMs);
      }
    }

    clips[sectionIndex] = {
      ...clip,
      insertedMedia: {
        ...clip.insertedMedia,
        durationMs: newDurationMs,
        trimStartMs: newTrimStartMs,
      },
    };

    this.clips.set(clips);
    this.splitPoints.set(this.splitPointsFromClips);
    this.updateSkipRangesFromClips();
    this.cdr.markForCheck();
  }

  onClipResizePointerUp(event?: PointerEvent): void {
    if (!this.resizingClip) return;
    this.resizingClip = null;
    this.splitPoints.set(this.splitPointsFromClips);
    this.updateSkipRangesFromClips();
    const maxTimelineSec = this.getSessionDurationMs() / 1000;
    if (this.currentTimelineSeconds() > maxTimelineSec) {
      this.currentTimelineSeconds.set(maxTimelineSec);
    }
    this.cdr.markForCheck();
  }

  deleteSelectedSection(event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();

    const selectedIndex = this.selectedSectionIndex();
    if (selectedIndex === null) return;
    const sections = this.videoSections;
    if (selectedIndex < 0 || selectedIndex >= sections.length) return;

    const sec = sections[selectedIndex];
    const annotationsInSec = this.getAnnotationsCountInSection(sec);

    if (annotationsInSec > 0) {
      this.pendingDeleteSection = sec;
      this.pendingAnnotationCount = annotationsInSec;
      this.cdr.markForCheck();
      return;
    }

    this.executeSectionDeletion(sec);
  }

  confirmDeleteSection(): void {
    if (!this.pendingDeleteSection) return;
    const sec = this.pendingDeleteSection;
    this.pendingDeleteSection = null;
    this.executeSectionDeletion(sec);
  }

  cancelDeleteSection(): void {
    this.pendingDeleteSection = null;
    this.cdr.markForCheck();
  }

  executeSectionDeletion(sec: VideoSection): void {
    this.stopInsertedMediaPlayback();
    const clips = this.clips();
    if (sec.index < 0 || sec.index >= clips.length) return;

    this.pushHistorySnapshot();

    const secDurationMs = sec.durationMs;
    const secStartMs = sec.startMs;
    const secEndMs = sec.endMs;

    // 1. Remove and shift annotations
    this.removeAndShiftAnnotations(secStartMs, secEndMs, secDurationMs);

    // 2. Remove the clip from timeline clips
    const nextClips = clips.filter((_, idx) => idx !== sec.index);
    this.clips.set(nextClips);
    this.splitPoints.set(this.splitPointsFromClips);
    this.selectedSectionIndex.set(null);

    // 3. Update skip_ranges and persist draft
    this.updateSkipRangesFromClips();

    // 4. Update playhead position
    const currentTimelineMs = this.currentTimelineSeconds() * 1000;
    let newTimelineMs = currentTimelineMs;
    if (currentTimelineMs >= secStartMs && currentTimelineMs <= secEndMs) {
      newTimelineMs = secStartMs;
    } else if (currentTimelineMs > secEndMs) {
      newTimelineMs = currentTimelineMs - secDurationMs;
    }
    const maxTimelineMs = this.getSessionDurationMs();
    newTimelineMs = Math.max(0, Math.min(maxTimelineMs, newTimelineMs));
    this.currentTimelineSeconds.set(newTimelineMs / 1000);

    // 5. Seek video to new timeline position
    const targetMediaMs = this.timelineToMediaMs(newTimelineMs, nextClips);
    this.videoReview?.seekTo(targetMediaMs / 1000);

    // 6. Refresh filmstrip
    void this.initFilmstrip(true);

    this.cdr.markForCheck();
  }

  getAnnotationsCountInSection(sec: VideoSection): number {
    const startMs = sec.startMs;
    const endMs = sec.endMs;

    const draft = this.editDraft();
    const textCount = (draft.text_overlays ?? []).filter(
      (t) => !(t.end_ms <= startMs || t.start_ms >= endMs)
    ).length;

    const photoCount = (draft.photo_overlays ?? []).filter(
      (p) => !(p.end_ms <= startMs || p.start_ms >= endMs)
    ).length;

    const notesCount = this.noteRows.filter(
      (n) => n.video_timestamp * 1000 >= startMs && n.video_timestamp * 1000 <= endMs
    ).length;

    const flagsCount = this.flagRows.filter(
      (f) => f.video_timestamp * 1000 >= startMs && f.video_timestamp * 1000 <= endMs
    ).length;

    const explanationsCount = this.explanationRows.filter(
      (e) => e.video_timestamp * 1000 >= startMs && e.video_timestamp * 1000 <= endMs
    ).length;

    const hasDrawings =
      this.videoReview &&
      this.videoReview.strokes.length > 0 &&
      this.currentTimelineSeconds() * 1000 >= startMs &&
      this.currentTimelineSeconds() * 1000 <= endMs;

    return textCount + photoCount + notesCount + flagsCount + explanationsCount + (hasDrawings ? 1 : 0);
  }

  private removeAndShiftAnnotations(startMs: number, endMs: number, deltaMs: number): void {
    const draft = this.editDraft();

    // 1. Text overlays: remove overlapping, shift later
    const nextTextOverlays: SessionTextOverlay[] = (draft.text_overlays ?? [])
      .filter((t) => (t.end_ms <= startMs || t.start_ms >= endMs))
      .map((t) => {
        if (t.start_ms >= endMs) {
          return { ...t, start_ms: t.start_ms - deltaMs, end_ms: t.end_ms - deltaMs };
        }
        return t;
      });

    // 2. Photo overlays: remove overlapping, shift later
    const nextPhotoOverlays: SessionPhotoOverlay[] = (draft.photo_overlays ?? [])
      .filter((p) => (p.end_ms <= startMs || p.start_ms >= endMs))
      .map((p) => {
        if (p.start_ms >= endMs) {
          return { ...p, start_ms: p.start_ms - deltaMs, end_ms: p.end_ms - deltaMs };
        }
        return p;
      });

    this.editDraft.set({
      ...draft,
      text_overlays: nextTextOverlays,
      photo_overlays: nextPhotoOverlays,
    });

    // 3. Notes
    const notesToDelete = this.noteRows.filter(
      (n) => n.video_timestamp * 1000 >= startMs && n.video_timestamp * 1000 <= endMs
    );
    for (const note of notesToDelete) {
      void this.sessionNotes.deleteNote(note.id, this.sessionId ?? undefined).catch((err) => console.error('Failed to delete note', err));
      this.videoReview?.dropAnnotation(note.id);
    }
    this.noteRows = this.noteRows
      .filter((n) => !(n.video_timestamp * 1000 >= startMs && n.video_timestamp * 1000 <= endMs))
      .map((n) => {
        if (n.video_timestamp * 1000 > endMs) {
          return { ...n, video_timestamp: Math.max(0, (n.video_timestamp * 1000 - deltaMs) / 1000) };
        }
        return n;
      });
    this.persistShiftedNotes(this.noteRows);

    // 4. Flags
    const flagsToDelete = this.flagRows.filter(
      (f) => f.video_timestamp * 1000 >= startMs && f.video_timestamp * 1000 <= endMs
    );
    for (const flag of flagsToDelete) {
      void this.sessionNotes.deleteNote(flag.id, this.sessionId ?? undefined).catch((err) => console.error('Failed to delete flag', err));
      this.videoReview?.dropAnnotation(flag.id);
    }
    this.flagRows = this.flagRows
      .filter((f) => !(f.video_timestamp * 1000 >= startMs && f.video_timestamp * 1000 <= endMs))
      .map((f) => {
        if (f.video_timestamp * 1000 > endMs) {
          return { ...f, video_timestamp: Math.max(0, (f.video_timestamp * 1000 - deltaMs) / 1000) };
        }
        return f;
      });
    this.persistShiftedNotes(this.flagRows);

    // 5. Explanations
    const explanationsToDelete = this.explanationRows.filter(
      (e) => e.video_timestamp * 1000 >= startMs && e.video_timestamp * 1000 <= endMs
    );
    for (const exp of explanationsToDelete) {
      void this.explanationsService.deleteExplanation(exp.id, this.sessionId ?? undefined).catch((err) => console.error('Failed to delete explanation', err));
      this.videoReview?.dropExplanation(exp.id);
    }
    this.explanationRows = this.explanationRows
      .filter((e) => !(e.video_timestamp * 1000 >= startMs && e.video_timestamp * 1000 <= endMs))
      .map((e) => {
        if (e.video_timestamp * 1000 > endMs) {
          return { ...e, video_timestamp: Math.max(0, (e.video_timestamp * 1000 - deltaMs) / 1000) };
        }
        return e;
      });
    if (this.sessionId) {
      for (const exp of this.explanationRows) {
        void this.explanationsService.updateExplanation({
          id: exp.id,
          sessionId: this.sessionId,
          videoTimestamp: exp.video_timestamp,
        }).catch((err) => console.error('Failed to move explanation', err));
        this.videoReview?.setExplanationTimestamp(exp.id, exp.video_timestamp);
      }
    }
  }

  private persistShiftedNotes(rows: SessionNoteRow[]): void {
    if (!this.sessionId) return;
    for (const row of rows) {
      void this.sessionNotes.updateNote({
        id: row.id,
        sessionId: this.sessionId,
        videoTimestamp: row.video_timestamp,
      }).catch((err) => console.error('Failed to move note', err));
      this.videoReview?.setAnnotationTimestamp(row.id, row.video_timestamp);
    }
  }

  /**
   * Map a global timeline position to the clip that owns it and the offset inside that clip.
   * Clip ends are exclusive so a boundary belongs to the following clip.
   */
  private resolveClipAt(timelineMs: number): ResolvedTimelineClip | null {
    const sections = this.videoSections;
    const clips = this.clips();
    if (!sections.length || !clips.length) return null;
    const clamped = Math.max(0, timelineMs);
    for (let i = 0; i < sections.length; i++) {
      const sec = sections[i];
      const isLast = i === sections.length - 1;
      const inClip = clamped < sec.endMs || (isLast && clamped >= sec.startMs);
      if (!inClip) continue;
      const clip = clips[i];
      if (!clip) return null;
      const offsetMs = Math.max(0, Math.min(sec.durationMs, clamped - sec.startMs));
      return {
        clip,
        index: i,
        timelineStartMs: sec.startMs,
        timelineEndMs: sec.endMs,
        offsetMs,
        atEnd: isLast && sec.durationMs > 0 && clamped >= sec.endMs - 0.01,
      };
    }
    return null;
  }

  seekTimelineTo(timelineSeconds: number): void {
    const totalSeconds = Math.max(0, this.getSessionDurationMs() / 1000);
    const clampedTimelineSeconds = Math.max(0, Math.min(totalSeconds, timelineSeconds));
    this.imageClock = null;
    this.currentTimelineSeconds.set(clampedTimelineSeconds);
    const playing = this.timelinePlaying || !!this.videoReview?.isPlaying;
    this.scheduleClipSync(playing);
    this.ensurePlayheadVisible();
    this.cdr.markForCheck();
  }

  onPlaybackStateChange(playing: boolean): void {
    // The inserted element pauses itself when it reaches the end. That is a handoff, not a stop.
    if (!playing && this.handoffPlay) return;
    this.timelinePlaying = playing;
    this.pendingPlay = playing;
    if (playing) {
      this.ensurePlaybackMonitor();
    } else {
      this.imageClock = null;
      this.stopPlaybackMonitor();
    }
  }

  /**
   * Inserted video timeupdate → global playhead. Crossing the clip's trimmed range
   * hands playback to the next clip in the sequence.
   */
  onInsertedMediaTimeUpdate(videoCurrentTimeSec: number): void {
    if (this.clipSyncPending || this.applyingClipSync || this.isDraggingTimeline || this.isDestroyed) return;
    const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
    const media = resolved?.clip.insertedMedia;
    if (!resolved || media?.type !== 'video') return;

    const trimSec = (media.trimStartMs ?? 0) / 1000;
    const durationSec = media.durationMs / 1000;
    const offsetSec = videoCurrentTimeSec - trimSec;
    if (offsetSec < -0.08) return;

    if ((this.timelinePlaying || !!this.videoReview?.isPlaying) && offsetSec >= durationSec - 0.04) {
      this.advancePlayback(resolved);
      return;
    }

    const clampedOffsetSec = Math.max(0, Math.min(durationSec, offsetSec));
    this.currentTimelineSeconds.set((resolved.timelineStartMs + clampedOffsetSec * 1000) / 1000);
    this.cdr.markForCheck();
  }

  /** Inserted video reached the end of its file. Continue on the next clip. */
  onInsertedMediaEnded(): void {
    if (this.clipSyncPending || this.applyingClipSync || this.isDestroyed) return;
    const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
    if (!resolved?.clip.insertedMedia || resolved.clip.insertedMedia.type !== 'video') return;
    this.handoffPlay = true;
    this.timelinePlaying = true;
    this.advancePlayback(resolved);
  }

  private scheduleClipSync(play: boolean): void {
    this.pendingPlay = play;
    if (play) this.timelinePlaying = true;
    this.clipSyncPending = true;
    if (this.clipSyncTimer !== null) {
      clearTimeout(this.clipSyncTimer);
    }
    this.clipSyncTimer = window.setTimeout(() => {
      this.clipSyncTimer = null;
      if (this.isDestroyed) return;
      this.applyClipSync();
    }, 0);
  }

  /**
   * After the view has the active clip's media mounted, seek that source to the
   * local timestamp and continue playback when requested.
   */
  private applyClipSync(): void {
    this.applyingClipSync = true;
    try {
      if (this.isDestroyed) return;
      const play = this.pendingPlay && this.timelinePlaying;
      this.handoffPlay = false;
      const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
      if (!resolved || resolved.atEnd) {
        this.imageClock = null;
        this.timelinePlaying = false;
        this.pendingPlay = false;
        this.stopPlaybackMonitor();
        this.videoReview?.pause();
        this.cdr.markForCheck();
        return;
      }

      this.cdr.detectChanges();
      this.insertedRetryAt = performance.now();
      const clip = resolved.clip;
      if (clip.insertedMedia?.type === 'video') {
        this.imageClock = null;
        const sourceSec = ((clip.insertedMedia.trimStartMs ?? 0) + resolved.offsetMs) / 1000;
        this.videoReview?.showInsertedClip(sourceSec, play);
      } else if (clip.insertedMedia?.type === 'image') {
        this.videoReview?.showInsertedImage(play);
      } else {
        this.imageClock = null;
        const sourceSec = (clip.sourceStartMs + resolved.offsetMs) / 1000;
        this.videoReview?.showSourceClip(sourceSec, play);
      }

      if (play) this.ensurePlaybackMonitor();
      else this.stopPlaybackMonitor();
      this.cdr.markForCheck();
    } finally {
      this.applyingClipSync = false;
      this.clipSyncPending = false;
    }
  }

  /** Move the playhead to the start of the next clip and keep playing. */
  private advancePlayback(resolved: ResolvedTimelineClip): void {
    if (this.clipSyncPending || this.applyingClipSync) return;
    this.clipSyncPending = true;

    const clips = this.clips();
    const nextIndex = resolved.index + 1;
    if (nextIndex >= clips.length) {
      this.currentTimelineSeconds.set(resolved.timelineEndMs / 1000);
      this.clipSyncPending = false;
      this.timelinePlaying = false;
      this.pendingPlay = false;
      this.handoffPlay = false;
      this.imageClock = null;
      this.stopPlaybackMonitor();
      this.videoReview?.pause();
      this.cdr.markForCheck();
      return;
    }

    let nextMs = resolved.timelineEndMs;
    this.currentTimelineSeconds.set(nextMs / 1000);
    const landed = this.resolveClipAt(nextMs);
    if (!landed || landed.index !== nextIndex) {
      nextMs += 1;
      this.currentTimelineSeconds.set(nextMs / 1000);
    }
    this.videoReview?.holdOutgoingMedia();
    this.scheduleClipSync(true);
  }

  private ensurePlaybackMonitor(): void {
    if (this.playbackRaf) return;
    const tick = () => {
      this.playbackRaf = 0;
      if (!this.timelinePlaying || this.isDestroyed) return;
      this.checkClipBoundary();
      if (!this.timelinePlaying || this.isDestroyed) return;
      this.playbackRaf = requestAnimationFrame(tick);
    };
    this.playbackRaf = requestAnimationFrame(tick);
  }

  private stopPlaybackMonitor(): void {
    if (this.playbackRaf) {
      cancelAnimationFrame(this.playbackRaf);
      this.playbackRaf = 0;
    }
  }

  /** While playing, switch clips as soon as the active source reaches its timeline end. */
  private checkClipBoundary(): void {
    if (this.resolvingDuration || !this.timelinePlaying || this.clipSyncPending || this.applyingClipSync || this.isDraggingTimeline) return;
    const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
    if (!resolved || resolved.atEnd) {
      if (resolved?.atEnd) this.advancePlayback(resolved);
      return;
    }

    const clip = resolved.clip;
    if (clip.insertedMedia?.type === 'image') {
      this.tickImageClip(resolved);
      return;
    }
    if (clip.insertedMedia?.type === 'video') {
      const current = this.videoReview?.getInsertedCurrentTime();
      const trimSec = (clip.insertedMedia.trimStartMs ?? 0) / 1000;
      const durationSec = clip.insertedMedia.durationMs / 1000;
      const endSec = trimSec + durationSec;
      const expectedSec = trimSec + resolved.offsetMs / 1000;
      const toleranceSec = this.clipEndToleranceMs(clip.insertedMedia.durationMs) / 1000;
      // A reused <video> can still report the previous clip's timestamp until the new
      // source seeks. Don't treat that as the end of the clip we just entered.
      const stale = current != null && current > expectedSec + 0.75;
      if (current != null && !stale && current >= endSec - toleranceSec && current + 0.05 >= trimSec) {
        this.advancePlayback(resolved);
        return;
      }
      if (this.videoReview?.isInsertedVideoPaused() || stale) {
        const now = performance.now();
        if (now - this.insertedRetryAt > 200) {
          this.insertedRetryAt = now;
          this.videoReview?.showInsertedClip(expectedSec, true);
        }
      }
      return;
    }

    const mediaSec = this.videoReview?.getSourceCurrentTime() ?? 0;
    const startSec = clip.sourceStartMs / 1000;
    const endSec = clip.sourceEndMs / 1000;
    const toleranceSec = this.clipEndToleranceMs(clip.sourceEndMs - clip.sourceStartMs) / 1000;
    if (mediaSec < startSec - 0.08) return;
    // Media still sitting far past this clip means the seek onto it has not landed.
    if (mediaSec > endSec + 0.25 && resolved.offsetMs < 150) return;
    if (mediaSec >= endSec - toleranceSec) this.advancePlayback(resolved);
  }

  /** How early to hand off, scaled down for very short clips so they are not skipped. */
  private clipEndToleranceMs(durationMs: number): number {
    const dur = Math.max(0, durationMs);
    return Math.min(40, Math.max(8, dur * 0.2));
  }

  /** Images have no media clock. Hold the frame, then step to the next clip. */
  private tickImageClip(resolved: ResolvedTimelineClip): void {
    const now = performance.now();
    const rate = this.videoReview?.playbackRate || 1;
    if (!this.imageClock || this.imageClock.clipId !== resolved.clip.id) {
      this.imageClock = { clipId: resolved.clip.id, lastTick: now, offsetMs: resolved.offsetMs };
    }
    const delta = Math.max(0, now - this.imageClock.lastTick);
    this.imageClock.lastTick = now;
    this.imageClock.offsetMs += delta * rate;
    const dur = Math.max(0, resolved.timelineEndMs - resolved.timelineStartMs);
    if (this.imageClock.offsetMs >= dur - 16) {
      this.imageClock = null;
      this.advancePlayback(resolved);
      return;
    }
    this.currentTimelineSeconds.set((resolved.timelineStartMs + this.imageClock.offsetMs) / 1000);
    this.cdr.markForCheck();
  }

  private stopInsertedMediaPlayback(): void {
    this.imageClock = null;
    this.stopPlaybackMonitor();
    if (this.clipSyncTimer !== null) {
      clearTimeout(this.clipSyncTimer);
      this.clipSyncTimer = null;
    }
    this.clipSyncPending = false;
    this.applyingClipSync = false;
  }

  timelineToMediaMs(timelineMs: number, clips: TimelineClip[]): number {
    if (clips.length === 0) return 0;
    let accumulated = 0;
    for (const clip of clips) {
      // Inserted media clips use their own declared duration but map to the
      // source position where they were inserted (we freeze the source video there).
      const clipDuration = clip.insertedMedia
        ? clip.insertedMedia.durationMs
        : Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
      if (timelineMs <= accumulated + clipDuration) {
        // For inserted clips: always return the insertion point (sourceStartMs)
        if (clip.insertedMedia) return clip.sourceStartMs;
        const offset = Math.max(0, timelineMs - accumulated);
        return clip.sourceStartMs + offset;
      }
      accumulated += clipDuration;
    }
    const last = clips[clips.length - 1];
    return last.insertedMedia ? last.sourceStartMs : last.sourceEndMs;
  }

  mediaToTimelineMs(mediaMs: number, clips: TimelineClip[]): number {
    if (clips.length === 0) return 0;
    let accumulated = 0;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const clipDuration = clip.insertedMedia
        ? clip.insertedMedia.durationMs
        : Math.max(0, clip.sourceEndMs - clip.sourceStartMs);
      // For inserted clips: source video doesn't advance, so just add clip duration
      if (clip.insertedMedia) {
        accumulated += clipDuration;
        continue;
      }
      if (mediaMs < clip.sourceStartMs) {
        return accumulated;
      }
      if (mediaMs <= clip.sourceEndMs) {
        return accumulated + (mediaMs - clip.sourceStartMs);
      }
      accumulated += clipDuration;
    }
    return accumulated;
  }

  getNextKeptMediaMs(mediaMs: number, clips: TimelineClip[]): number | null {
    for (const clip of clips) {
      // Inserted media clips occupy their source position; skip them for source-video navigation
      if (clip.insertedMedia) continue;
      if (mediaMs < clip.sourceStartMs) {
        return clip.sourceStartMs;
      }
      if (mediaMs <= clip.sourceEndMs) {
        return mediaMs;
      }
    }
    return null;
  }

  clipsToSkipRanges(clips: TimelineClip[], mediaDurationMs: number): Array<[number, number]> {
    const skipRanges: Array<[number, number]> = [];
    let currentPos = 0;
    for (const clip of clips) {
      // Inserted media clips have zero source extent — skip them entirely
      if (clip.insertedMedia) continue;
      if (clip.sourceStartMs > currentPos) {
        skipRanges.push([currentPos, clip.sourceStartMs]);
      }
      currentPos = clip.sourceEndMs;
    }
    if (currentPos < mediaDurationMs) {
      skipRanges.push([currentPos, mediaDurationMs]);
    }
    return skipRanges;
  }

  skipRangesToClips(skipRanges: Array<[number, number]>, mediaDurationMs: number): TimelineClip[] {
    if (mediaDurationMs <= 0) return [];
    const normalized = [...skipRanges].sort((a, b) => a[0] - b[0]);
    const clips: TimelineClip[] = [];
    let currentPos = 0;
    let clipIdCounter = 1;
    for (const [skipStart, skipEnd] of normalized) {
      const s = Math.max(0, Math.min(mediaDurationMs, skipStart));
      const e = Math.max(s, Math.min(mediaDurationMs, skipEnd));
      if (s > currentPos) {
        clips.push({
          id: `clip-${clipIdCounter++}`,
          sourceStartMs: currentPos,
          sourceEndMs: s,
        });
      }
      currentPos = Math.max(currentPos, e);
    }
    if (currentPos < mediaDurationMs) {
      clips.push({
        id: `clip-${clipIdCounter++}`,
        sourceStartMs: currentPos,
        sourceEndMs: mediaDurationMs,
      });
    }
    return clips;
  }

  onVideoTimeUpdate(mediaSeconds: number): void {
    if (this.resolvingDuration || this.clipSyncPending || this.applyingClipSync || this.isDraggingTimeline || this.isDestroyed) return;
    const clips = this.clips();
    if (!clips.length) return;

    const resolved = this.resolveClipAt(this.currentTimelineSeconds() * 1000);
    if (!resolved || resolved.clip.insertedMedia) return;

    const mediaMs = mediaSeconds * 1000;
    const clip = resolved.clip;
    const playing = this.timelinePlaying || !!this.videoReview?.isPlaying;
    const toleranceMs = this.clipEndToleranceMs(clip.sourceEndMs - clip.sourceStartMs);

    // Reached or passed this source segment. The next timeline clip may be
    // inserted media or a later source range (a cut). Do not keep playing through it.
    if (playing && mediaMs >= clip.sourceEndMs - toleranceMs) {
      this.advancePlayback(resolved);
      return;
    }

    if (mediaMs < clip.sourceStartMs - 40 || mediaMs > clip.sourceEndMs + 40) return;

    const offset = Math.max(0, Math.min(clip.sourceEndMs - clip.sourceStartMs, mediaMs - clip.sourceStartMs));
    this.currentTimelineSeconds.set((resolved.timelineStartMs + offset) / 1000);
    this.cdr.markForCheck();
  }

  onVideoLoadedMetadata(durationSec: number): void {
    if (this.resolvingDuration) return;
    void this.applyLoadedSourceDuration(durationSec);
  }

  /**
   * MediaRecorder WebM often reports duration as Infinity or NaN. Seek to the end
   * so the browser reveals a finite duration, then return the playhead to 0.
   */
  private async applyLoadedSourceDuration(reportedSec: number): Promise<void> {
    const token = ++this.sourceLoadToken;
    let video = this.videoReview?.videoElRef?.nativeElement ?? null;
    if (!video && this.finiteDuration(reportedSec) == null) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (token !== this.sourceLoadToken || this.isDestroyed) return;
      video = this.videoReview?.videoElRef?.nativeElement ?? null;
    }
    let seconds = this.finiteDuration(reportedSec) ?? (video ? this.finiteDuration(video.duration) : null);

    if (seconds == null && video) {
      this.resolvingDuration = true;
      try {
        seconds = await this.probeMediaDuration(video);
      } finally {
        this.resolvingDuration = false;
        try {
          video.currentTime = 0;
        } catch {
          // The element may already have been detached.
        }
      }
    }

    if (token !== this.sourceLoadToken || this.isDestroyed) return;

    if (seconds == null) seconds = this.narrationDurationSeconds;
    if (seconds != null) {
      const durationMs = seconds * 1000;
      const sourceChanged = this.filmstripSourceUrl !== this.videoRawUrl;
      this.sourceDurationMs = durationMs;
      if (this.videoReview) this.videoReview.duration = seconds;
      if (this.clips().length === 0) {
        this.initClips(durationMs);
      }
      this.resetZoom();
      void this.initFilmstrip(sourceChanged);
    }
    this.sourceReady = true;
    this.restoreSavedReview();
    this.cdr.markForCheck();
  }

  /** Puts the saved solo review onto the existing editor once the source and markers are ready. */
  private restoreSavedReview(): void {
    if (this.reviewRestored || !this.sourceReady || !this.markersLoaded || !this.videoReview) return;
    if (this.videoRawUrl && this.sourceDurationMs == null) return;
    this.reviewRestored = true;

    const state = this.savedReview;
    this.videoReview.restoreSavedView({
      zoom: state?.zoom ?? null,
      loop: state?.loop ?? null,
      strokes: this.strokesFromSavedDrawings(),
    });
    if (!state) return;

    const time = Math.max(0, Number(state.currentTime) || 0);
    const rate = Number(state.playbackRate);
    if (Number.isFinite(rate) && rate > 0) this.videoReview.setPlaybackRate(rate);
    const play = !!state.playing && !state.sessionPaused;
    this.timelinePlaying = play;
    if (this.clips().length > 0) {
      this.seekTimelineTo(time);
      return;
    }
    this.currentTimelineSeconds.set(time);
    this.videoReview.seekTo(time);
    if (play) void this.videoReview.play();
    else this.videoReview.pause();
  }

  private strokesFromSavedDrawings(): Stroke[] {
    const all: Stroke[] = [];
    for (const row of this.explanationRows) {
      const strokes: Stroke[] = [];
      const redo: Stroke[] = [];
      const timestamp = Number(row.video_timestamp) || 0;
      for (const event of row.draw_events ?? []) {
        if (event.type === 'draw') {
          strokes.push({
            tool: event.tool,
            color: event.color,
            points: (event.points ?? []).map((point) => ({ x: point.x, y: point.y })),
            timestamp,
            explanationId: row.id,
          });
          redo.length = 0;
        } else if (event.type === 'draw_undo') {
          const last = strokes.pop();
          if (last) redo.push(last);
        } else if (event.type === 'draw_redo') {
          const item = redo.pop();
          if (item) strokes.push(item);
        } else if (event.type === 'draw_clear') {
          strokes.length = 0;
          redo.length = 0;
        }
      }
      all.push(...strokes);
    }
    return all;
  }

  private probeMediaDuration(video: HTMLVideoElement): Promise<number | null> {
    return new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      const finish = (value: number | null) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        video.removeEventListener('durationchange', onTick);
        video.removeEventListener('timeupdate', onTick);
        resolve(value);
      };
      const onTick = () => {
        const duration = this.finiteDuration(video.duration);
        if (duration != null) finish(duration);
      };
      timer = window.setTimeout(() => finish(null), 5000);
      video.addEventListener('durationchange', onTick);
      video.addEventListener('timeupdate', onTick);
      try {
        video.currentTime = 1e101;
      } catch {
        finish(null);
      }
    });
  }

  private initClips(durationMs: number): void {
    const draft = this.editDraft();

    // If we have saved clips (with inserted media), restore them directly
    if (draft.clips && draft.clips.length > 0) {
      this.clips.set(structuredClone(draft.clips));
      this.splitPoints.set(this.splitPointsFromClips);
      this.cdr.markForCheck();
      return;
    }

    let initialClips: TimelineClip[] = [];

    if (draft.skip_ranges && draft.skip_ranges.length > 0) {
      initialClips = this.skipRangesToClips(draft.skip_ranges, durationMs);
    } else {
      initialClips = [{ id: 'clip-1', sourceStartMs: 0, sourceEndMs: durationMs }];
    }

    this.clips.set(initialClips);

    const sps = this.splitPoints();
    if (sps.length > 0) {
      for (const sp of sps) {
        this.splitClipAtTimelineMs(sp);
      }
    } else {
      this.splitPoints.set(this.splitPointsFromClips);
    }
    this.cdr.markForCheck();
  }

  private updateSkipRangesFromClips(): void {
    const clips = this.clips();
    const mediaDurationMs = this.getMediaDurationMs();
    const skipRanges = this.clipsToSkipRanges(clips, mediaDurationMs);
    this.editDraft.set({
      ...this.editDraft(),
      skip_ranges: skipRanges,
    });
    void this.persistDraft();
  }

  private getMediaDurationMs(): number {
    if (this.sourceDurationMs != null && Number.isFinite(this.sourceDurationMs) && this.sourceDurationMs > 0) {
      return this.sourceDurationMs;
    }
    const d = this.videoReview?.duration;
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) return d * 1000;
    return 0;
  }

  trackBySectionIndex(index: number, sec: VideoSection): number {
    return sec.index;
  }

  @HostListener('document:keydown', ['$event'])
  onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && this.selectedSectionIndex() !== null) {
      event.preventDefault();
      this.deleteSelectedSection();
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === 'z' || event.key === 'Z')) {
      if (event.shiftKey) {
        event.preventDefault();
        this.redo();
      } else {
        event.preventDefault();
        this.undo();
      }
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === 'y' || event.key === 'Y')) {
      event.preventDefault();
      this.redo();
    }
  }

  private snapshotState(): EditorHistoryState {
    return {
      clips: structuredClone(this.clips()),
      skipRanges: this.cloneRanges(this.editDraft().skip_ranges),
      textOverlays: structuredClone(this.editDraft().text_overlays ?? []),
      photoOverlays: structuredClone(this.editDraft().photo_overlays ?? []),
      splitPoints: [...this.splitPoints()],
      noteRows: structuredClone(this.noteRows),
      flagRows: structuredClone(this.flagRows),
      explanationRows: structuredClone(this.explanationRows),
      strokes: this.videoReview?.strokes ? structuredClone(this.videoReview.strokes) : [],
      currentTimelineSeconds: this.currentTimelineSeconds(),
    };
  }

  private applySnapshot(snapshot: EditorHistoryState): void {
    // 1. Restore clips and split points
    if (snapshot.clips && snapshot.clips.length > 0) {
      this.clips.set(structuredClone(snapshot.clips));
    }
    const restoredSplitPoints = snapshot.splitPoints ? [...snapshot.splitPoints] : this.splitPointsFromClips;
    this.splitPoints.set(restoredSplitPoints);
    this.selectedSectionIndex.set(null);

    // 2. Restore edit draft
    this.editDraft.set({
      skip_ranges: this.cloneRanges(snapshot.skipRanges),
      text_overlays: structuredClone(snapshot.textOverlays ?? []),
      photo_overlays: structuredClone(snapshot.photoOverlays ?? []),
    });

    // 3. Restore notes, flags, explanations
    if (this.sessionId) {
      const currentNoteIds = new Set(this.noteRows.map((n) => n.id));
      for (const note of snapshot.noteRows) {
        if (!currentNoteIds.has(note.id)) {
          void this.sessionNotes.insertNote({
            id: note.id,
            sessionId: this.sessionId,
            videoTimestamp: note.video_timestamp,
            category: note.category,
            text: note.text,
            playerId: note.player_id,
            teamWide: note.team_wide,
          }).catch((err) => console.error('Failed to re-insert note on undo', err));
        }
      }
      const currentFlagIds = new Set(this.flagRows.map((f) => f.id));
      for (const flag of snapshot.flagRows) {
        if (!currentFlagIds.has(flag.id)) {
          void this.sessionNotes.insertNote({
            id: flag.id,
            sessionId: this.sessionId,
            videoTimestamp: flag.video_timestamp,
            category: flag.category,
            text: flag.text,
            playerId: flag.player_id,
            teamWide: flag.team_wide,
          }).catch((err) => console.error('Failed to re-insert flag on undo', err));
        }
      }
    }
    this.noteRows = structuredClone(snapshot.noteRows);
    this.flagRows = structuredClone(snapshot.flagRows);
    this.explanationRows = structuredClone(snapshot.explanationRows);
    this.selectedRange.set(null);

    // 4. Restore drawings
    if (this.videoReview) {
      if (snapshot.strokes && snapshot.strokes.length > 0) {
        this.videoReview.setStrokes(snapshot.strokes);
      } else {
        this.videoReview.clearDrawing();
      }
    }

    // 5. Restore playhead / video position
    if (typeof snapshot.currentTimelineSeconds === 'number') {
      const maxSec = this.getSessionDurationMs() / 1000;
      const targetSec = Math.max(0, Math.min(maxSec, snapshot.currentTimelineSeconds));
      this.currentTimelineSeconds.set(targetSec);
      const mediaMs = this.timelineToMediaMs(targetSec * 1000, this.clips());
      this.videoReview?.seekTo(mediaMs / 1000);
    }

    // 6. Refresh filmstrip
    void this.initFilmstrip(true);

    // 7. Persist restored draft to backend
    void this.persistDraft();

    this.cdr.markForCheck();
  }

  private syncHistoryState(): void {
    this.canUndo.set(this.undoStack.length > 0);
    this.canRedo.set(this.redoStack.length > 0);
  }

  private async persistDraft(): Promise<void> {
    if (!this.sessionId) return;
    const draft = this.editDraft();
    const clipsForSave: TimelineClip[] = this.clips().map((c) => {
      if (!c.insertedMedia) return c;
      // Persist clips but strip blob URLs since they won't survive reload;
      // we mark them with a placeholder so the user can re-attach if needed.
      return {
        ...c,
        insertedMedia: {
          ...c.insertedMedia,
          url: c.insertedMedia.url.startsWith('blob:') ? '' : c.insertedMedia.url,
        },
      };
    });
    const normalized: SessionEditDraft = {
      skip_ranges: this.normalizeSkipRanges(draft.skip_ranges),
      text_overlays: draft.text_overlays ?? [],
      photo_overlays: draft.photo_overlays ?? [],
      split_points: this.splitPoints(),
      clips: clipsForSave,
    };
    try {
      await this.sessions.updateSessionEditDraft(this.sessionId, normalized);
    } catch (error) {
      console.error('[session-editor] failed to persist draft', error);
    }
  }

  private normalizeSkipRanges(raw: unknown): Array<[number, number]> {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((entry): entry is [number, number] => Array.isArray(entry) && entry.length >= 2)
      .map(([start, end]) => {
        const startMs = Math.max(0, Number(start) || 0);
        const endMs = Math.max(startMs, Number(end) || startMs);
        return [startMs, endMs] as [number, number];
      });
  }

  private cloneRanges(ranges: Array<[number, number]>): Array<[number, number]> {
    return ranges.map(([start, end]) => [start, end] as [number, number]);
  }

  rangeLeftPct(range: [number, number]): number {
    const duration = this.getSessionDurationMs();
    if (duration <= 0) return 0;
    const start = Math.min(range[0], range[1]);
    return Math.max(0, Math.min(100, (start / duration) * 100));
  }

  rangeWidthPct(range: [number, number]): number {
    const duration = this.getSessionDurationMs();
    if (duration <= 0) return 0;
    const start = Math.min(range[0], range[1]);
    const end = Math.max(range[0], range[1]);
    const width = ((end - start) / duration) * 100;
    return Math.max(0, Math.min(100, width));
  }

  timelinePosition(timestampMs: number): number {
    const duration = this.getSessionDurationMs();
    if (duration <= 0) return 0;
    return Math.max(0, Math.min(100, (timestampMs / duration) * 100));
  }

  markerGraphic(marker: TimelineMarker): string {
    if (marker.kind === 'flag') return marker.category === 'good_play' ? '✓' : marker.category === 'question' ? '?' : '!';
    if (marker.kind === 'note') return 'N';
    if (marker.kind === 'photo') return '🖼';
    return 'E';
  }

  formatTimelineTick(value: number): string {
    const durationMs = this.getSessionDurationMs();
    const totalMs = Math.max(0, durationMs * value);
    return this.formatTime(totalMs);
  }

  formatTimelineMark(seconds: number): string {
    const totalMs = Math.max(0, Math.round(seconds * 1000));
    const minutes = Math.floor(totalMs / 60000);
    const secondsRemainder = Math.floor((totalMs % 60000) / 1000);
    return `${minutes}:${secondsRemainder.toString().padStart(2, '0')}`;
  }

  formatTime(timestampMs: number): string {
    const totalSeconds = Math.max(0, Math.floor(timestampMs / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  formatDragTooltipSeconds(seconds: number): string {
    const totalMs = Math.max(0, Math.round(seconds * 1000));
    const minutes = Math.floor(totalMs / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const hundredths = Math.floor((totalMs % 1000) / 10);
    return `${minutes}:${secs.toString().padStart(2, '0')}.${hundredths.toString().padStart(2, '0')}`;
  }

  getSessionDurationMs(): number {
    const clips = this.clips();
    if (clips.length > 0) {
      // For inserted media clips use their declared duration; for source clips use source range
      const clipsDuration = clips.reduce((acc, c) => {
        const dur = c.insertedMedia
          ? c.insertedMedia.durationMs
          : Math.max(0, c.sourceEndMs - c.sourceStartMs);
        return acc + dur;
      }, 0);
      if (clipsDuration > 0) {
        return clipsDuration;
      }
    }

    const videoDurationMs = typeof this.videoReview?.duration === 'number' && Number.isFinite(this.videoReview.duration)
      ? this.videoReview.duration * 1000
      : 0;

    if (videoDurationMs > 0) {
      return videoDurationMs;
    }

    if (this.sourceDurationMs != null && Number.isFinite(this.sourceDurationMs) && this.sourceDurationMs > 0) {
      return this.sourceDurationMs;
    }

    const currentRanges = this.editDraft().skip_ranges;
    const maxRange = currentRanges.reduce((acc, [start, end]) => Math.max(acc, end), 0);
    if (Number.isFinite(maxRange) && maxRange > 0) {
      return maxRange;
    }

    return 0;
  }

  private async initFilmstrip(force = false): Promise<void> {
    const sourceUrl = this.videoRawUrl;
    if (!sourceUrl) return;
    const duration = this.getSessionDurationMs() / 1000;
    if (!Number.isFinite(duration) || duration <= 0) return;
    const sameSource = this.filmstripSourceUrl === sourceUrl;
    if (!force && sameSource && (this.filmstripGenerating || this.filmstripThumbnails().length > 0)) return;
    if (this.isDestroyed) return;
    this.filmstripGenerating = true;
    const currentGenId = ++this.filmstripGenerationId;
    if (force || !sameSource) {
      this.filmstripThumbnails.set([]);
    }

    try {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.crossOrigin = 'anonymous';
      video.preload = 'auto';
      video.src = sourceUrl;

      if (video.readyState < 1) {
        await new Promise<void>((resolve, reject) => {
          const onLoaded = () => {
            cleanup();
            resolve();
          };
          const onError = (e: Event) => {
            cleanup();
            reject(e);
          };
          const cleanup = () => {
            video.removeEventListener('loadedmetadata', onLoaded);
            video.removeEventListener('error', onError);
          };
          video.addEventListener('loadedmetadata', onLoaded, { once: true });
          video.addEventListener('error', onError, { once: true });
          video.load();
        });
      }

      if (this.isDestroyed || currentGenId !== this.filmstripGenerationId) return;

      if (!Number.isFinite(duration) || duration <= 0) return;

      const intervalSec = duration <= 15 ? 0.5 : 1.0;
      const rawCount = Math.round(duration / intervalSec);
      const count = Math.max(6, Math.min(rawCount, 30));

      const canvas = document.createElement('canvas');
      const vWidth = video.videoWidth || 160;
      const vHeight = video.videoHeight || 90;
      const aspect = vHeight / vWidth;
      canvas.width = 160;
      canvas.height = Math.round(160 * (aspect || 9 / 16));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const thumbnails: FilmstripThumbnail[] = [];
      const currentClips = this.clips();

      for (let i = 0; i < count; i++) {
        if (this.isDestroyed || currentGenId !== this.filmstripGenerationId) break;

        const timelineTargetTime = Math.min(
          Math.max(0.01, ((i + 0.5) / count) * duration),
          Math.max(0.01, duration - 0.05)
        );
        const mediaTargetMs = currentClips.length > 0
          ? this.timelineToMediaMs(timelineTargetTime * 1000, currentClips)
          : timelineTargetTime * 1000;
        const mediaTargetSec = mediaTargetMs / 1000;

        await new Promise<void>((resolve) => {
          let resolved = false;
          const finish = () => {
            if (!resolved) {
              resolved = true;
              resolve();
            }
          };
          const timer = setTimeout(finish, 800);
          const onSeeked = () => {
            clearTimeout(timer);
            finish();
          };
          video.addEventListener('seeked', onSeeked, { once: true });
          video.currentTime = mediaTargetSec;
        });

        if (this.isDestroyed || currentGenId !== this.filmstripGenerationId) break;

        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const url = canvas.toDataURL('image/jpeg', 0.75);
        thumbnails.push({ timestamp: timelineTargetTime, url });
      }

      if (!this.isDestroyed && currentGenId === this.filmstripGenerationId && thumbnails.length > 0) {
        this.filmstripSourceUrl = sourceUrl;
        this.filmstripThumbnails.set(thumbnails);
        this.cdr.markForCheck();
      }
    } catch (err) {
      console.warn('[session-editor] filmstrip generation error:', err);
    } finally {
      if (currentGenId === this.filmstripGenerationId) {
        this.filmstripGenerating = false;
      }
    }
  }

  private pointerClientXToMs(clientX: number, rect: DOMRect): number {
    const x = Math.min(Math.max(clientX - rect.left, 0), rect.width);
    const durationMs = this.getSessionDurationMs();
    return Math.round((x / Math.max(rect.width, 1)) * durationMs);
  }

  goBack(): void {
    if (!this.sessionId) {
      void this.router.navigate(['/host']);
      return;
    }
    void this.router.navigate(['/session', this.sessionId, 'host-live']);
  }
}
