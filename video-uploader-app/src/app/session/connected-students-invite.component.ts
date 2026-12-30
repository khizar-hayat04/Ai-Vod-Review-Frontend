import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, Input, inject, signal } from '@angular/core';
import {
  ConnectedSessionInviteType,
  ConnectedStudentInviteOption,
  SessionInvitesService,
} from '../sessions/session-invites.service';
import { errorMessage } from '../supabase/supabase-error';

@Component({
  selector: 'app-connected-students-invite',
  standalone: true,
  imports: [CommonModule],
  template: `
    <button type="button" class="open-button" (click)="open()">
      Connected Students
    </button>

    @if (isOpen()) {
      <div class="backdrop" role="presentation" (click)="close()">
        <section
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connected-students-title"
          (click)="$event.stopPropagation()"
        >
          <header class="dialog-header">
            <div>
              <p class="eyebrow">One student per session</p>
              <h2 id="connected-students-title">Connected Students</h2>
            </div>
            <button type="button" class="close-button" aria-label="Close" (click)="close()">×</button>
          </header>

          @if (loading()) {
            <p class="message">Loading connected students…</p>
          } @else if (error()) {
            <p class="message error" role="alert">{{ error() }}</p>
            <button type="button" class="secondary-button" (click)="load()">Retry</button>
          } @else if (students().length === 0) {
            <p class="message">No connected students yet.</p>
          } @else {
            <div class="student-list">
              @for (student of students(); track student.student_id) {
                <article class="student-row" [class.muted]="isLocked(student)">
                  @if (student.avatar_url) {
                    <img class="avatar" [src]="student.avatar_url" alt="" />
                  } @else {
                    <span class="avatar fallback" aria-hidden="true">{{ initial(student.display_name) }}</span>
                  }
                  <div class="student-copy">
                    <strong>{{ student.display_name }}</strong>
                    @if (student.username) {
                      <span>@{{ student.username }}</span>
                    }
                  </div>
                  @if (student.invite_status === 'pending') {
                    <span class="badge invited">Invited</span>
                    <button
                      type="button"
                      class="row-button cancel-button"
                      [disabled]="busyStudentId() !== null"
                      (click)="cancel(student)"
                    >
                      {{ busyStudentId() === student.student_id ? 'Canceling…' : 'Cancel Invite' }}
                    </button>
                  } @else if (student.invite_status === 'accepted') {
                    <span class="badge joined">Joined</span>
                  } @else {
                    <button
                      type="button"
                      class="row-button"
                      [disabled]="isLocked(student) || busyStudentId() !== null"
                      (click)="invite(student)"
                    >
                      {{ busyStudentId() === student.student_id ? 'Inviting…' : 'Invite' }}
                    </button>
                  }
                </article>
              }
            </div>
          }
          @if (actionError()) {
            <p class="message error" role="alert">{{ actionError() }}</p>
          }
        </section>
      </div>
    }
  `,
  styles: [`
    :host { display: block; margin-top: 10px; }
    .open-button, .row-button, .secondary-button {
      border: 1px solid var(--border-subtle, #4a5669);
      border-radius: 6px;
      padding: 9px 13px;
      background: var(--bg-surface, #202938);
      color: var(--text-primary, #f3f5f8);
      font: inherit;
      cursor: pointer;
    }
    .open-button { font-weight: 650; }
    button:disabled { opacity: .48; cursor: not-allowed; }
    .backdrop {
      position: fixed;
      z-index: 1200;
      inset: 0;
      display: grid;
      place-items: center;
      padding: 18px;
      background: rgba(5, 9, 15, .76);
    }
    .dialog {
      width: min(100%, 560px);
      max-height: min(82vh, 700px);
      overflow: auto;
      padding: 22px;
      border: 1px solid var(--border-subtle, #4a5669);
      border-radius: 12px;
      background: var(--bg-surface, #151d29);
      color: var(--text-primary, #f3f5f8);
      box-shadow: 0 20px 70px rgba(0, 0, 0, .45);
    }
    .dialog-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .eyebrow { margin: 0 0 4px; color: var(--text-secondary, #aeb8c7); font-size: .78rem; text-transform: uppercase; letter-spacing: .08em; }
    h2 { margin: 0; font-size: 1.25rem; }
    .close-button { border: 0; background: transparent; color: inherit; font-size: 1.7rem; cursor: pointer; }
    .message { margin: 18px 0 0; color: var(--text-secondary, #aeb8c7); }
    .error { color: #ff9a9a; }
    .student-list { display: grid; gap: 8px; margin-top: 18px; }
    .student-row { display: flex; align-items: center; gap: 11px; padding: 10px; border: 1px solid var(--border-subtle, #4a5669); border-radius: 8px; }
    .student-row.muted { opacity: .48; }
    .avatar { width: 40px; height: 40px; flex: 0 0 40px; border-radius: 50%; object-fit: cover; }
    .fallback { display: grid; place-items: center; background: #34445a; font-weight: 700; }
    .student-copy { display: grid; flex: 1; min-width: 0; }
    .student-copy strong, .student-copy span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .student-copy span { color: var(--text-secondary, #aeb8c7); font-size: .84rem; }
    .badge { flex: 0 0 auto; padding: 3px 8px; border-radius: 99px; font-size: .78rem; font-weight: 700; }
    .invited { background: #3a2f17; color: #ffd87d; }
    .joined { background: #183c2b; color: #7de1a9; }
    .row-button { flex: 0 0 auto; padding: 7px 10px; }
    .cancel-button { border-color: #865151; }
    @media (max-width: 480px) {
      .dialog { padding: 16px; }
      .student-row { flex-wrap: wrap; }
      .student-copy { min-width: calc(100% - 60px); }
      .badge, .row-button { margin-left: 51px; }
    }
  `],
})
export class ConnectedStudentsInviteComponent {
  @Input({ required: true }) sessionId!: string;
  @Input({ required: true }) sessionType!: ConnectedSessionInviteType;

  private readonly invitesApi = inject(SessionInvitesService);
  readonly isOpen = signal(false);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly actionError = signal<string | null>(null);
  readonly students = signal<ConnectedStudentInviteOption[]>([]);
  readonly busyStudentId = signal<string | null>(null);

  async open(): Promise<void> {
    this.isOpen.set(true);
    await this.load();
  }

  close(): void {
    this.isOpen.set(false);
    this.actionError.set(null);
  }

  async load(): Promise<void> {
    if (!this.sessionId) {
      this.error.set('This session is not available for inviting students.');
      return;
    }
    this.loading.set(true);
    this.error.set(null);
    try {
      this.students.set(await this.invitesApi.listConnectedStudents(this.sessionId, this.sessionType));
    } catch (err) {
      this.error.set(this.requestError(err, 'Could not load connected students.'));
    } finally {
      this.loading.set(false);
    }
  }

  isLocked(student: ConnectedStudentInviteOption): boolean {
    const active = this.students().find((item) => item.invite_status !== 'none');
    return !!active && active.student_id !== student.student_id;
  }

  initial(name: string): string {
    return name.trim().charAt(0).toUpperCase() || '?';
  }

  async invite(student: ConnectedStudentInviteOption): Promise<void> {
    if (this.isLocked(student) || this.busyStudentId()) return;
    this.busyStudentId.set(student.student_id);
    this.actionError.set(null);
    try {
      await this.invitesApi.inviteStudent(this.sessionId, this.sessionType, student.student_id);
      await this.load();
    } catch (err) {
      this.actionError.set(this.requestError(err, 'Could not invite this student.'));
      await this.load();
    } finally {
      this.busyStudentId.set(null);
    }
  }

  async cancel(student: ConnectedStudentInviteOption): Promise<void> {
    if (student.invite_status !== 'pending' || !student.invite_id || this.busyStudentId()) return;
    this.busyStudentId.set(student.student_id);
    this.actionError.set(null);
    try {
      await this.invitesApi.cancelInvite(this.sessionId, student.invite_id);
      await this.load();
    } catch (err) {
      this.actionError.set(this.requestError(err, 'Could not cancel this invite.'));
    } finally {
      this.busyStudentId.set(null);
    }
  }

  private requestError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse && typeof err.error?.error === 'string') {
      return err.error.error;
    }
    return errorMessage(err, fallback);
  }
}
