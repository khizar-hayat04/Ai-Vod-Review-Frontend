import { Component, Input, OnChanges, SimpleChanges, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { errorMessage } from '../supabase/supabase-error';
import { CoachReminder } from './workspace.model';
import { WorkspaceService } from './workspace.service';

interface CalendarCell {
  dateKey: string;
  day: number;
  inMonth: boolean;
  isToday: boolean;
  sessionCount: number;
  reminderCount: number;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

@Component({
  selector: 'app-workspace-calendar',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './workspace-calendar.component.html',
  styleUrl: './workspace-calendar.component.css',
})
export class WorkspaceCalendarComponent implements OnChanges {
  @Input({ required: true }) coachId!: string;

  private readonly workspace = inject(WorkspaceService);

  readonly weekdays = WEEKDAYS;
  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly localFallback = signal(false);

  readonly viewYear = signal(new Date().getFullYear());
  readonly viewMonth = signal(new Date().getMonth()); // 0-indexed
  readonly selectedDate = signal<string | null>(null);

  readonly sessionCounts = signal<Record<string, number>>({});
  readonly reminders = signal<CoachReminder[]>([]);

  readonly draftTime = signal('');
  readonly draftNote = signal('');
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);

  readonly monthLabel = computed(() => {
    const d = new Date(this.viewYear(), this.viewMonth(), 1);
    return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  });

  readonly cells = computed<CalendarCell[]>(() => {
    const year = this.viewYear();
    const month = this.viewMonth();
    const first = new Date(year, month, 1);
    // Monday-first offset: Sun=0 → 6, Mon=1 → 0, ...
    const startPad = (first.getDay() + 6) % 7;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const todayKey = this.workspace.toLocalDateKey(new Date());
    const sessions = this.sessionCounts();
    const reminderByDate = this.reminderCountsByDate();

    const cells: CalendarCell[] = [];
    for (let i = 0; i < startPad; i++) {
      const d = new Date(year, month, 1 - (startPad - i));
      const key = this.workspace.toLocalDateKey(d)!;
      cells.push({
        dateKey: key,
        day: d.getDate(),
        inMonth: false,
        isToday: key === todayKey,
        sessionCount: sessions[key] ?? 0,
        reminderCount: reminderByDate[key] ?? 0,
      });
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(year, month, day);
      const key = this.workspace.toLocalDateKey(d)!;
      cells.push({
        dateKey: key,
        day,
        inMonth: true,
        isToday: key === todayKey,
        sessionCount: sessions[key] ?? 0,
        reminderCount: reminderByDate[key] ?? 0,
      });
    }
    while (cells.length % 7 !== 0) {
      const last = cells[cells.length - 1];
      const d = new Date(last.dateKey + 'T12:00:00');
      d.setDate(d.getDate() + 1);
      const key = this.workspace.toLocalDateKey(d)!;
      cells.push({
        dateKey: key,
        day: d.getDate(),
        inMonth: false,
        isToday: key === todayKey,
        sessionCount: sessions[key] ?? 0,
        reminderCount: reminderByDate[key] ?? 0,
      });
    }
    return cells;
  });

  readonly selectedReminders = computed(() => {
    const key = this.selectedDate();
    if (!key) return [];
    return this.reminders()
      .filter((r) => r.reminderDate === key)
      .sort((a, b) => (a.reminderTime || '').localeCompare(b.reminderTime || ''));
  });

  readonly selectedSessionCount = computed(() => {
    const key = this.selectedDate();
    if (!key) return 0;
    return this.sessionCounts()[key] ?? 0;
  });

  readonly selectedLabel = computed(() => {
    const key = this.selectedDate();
    if (!key) return '';
    const d = new Date(key + 'T12:00:00');
    return d.toLocaleDateString(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  });

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['coachId'] && this.coachId) {
      const today = this.workspace.toLocalDateKey(new Date());
      if (today && !this.selectedDate()) this.selectedDate.set(today);
      void this.load();
    }
  }

  async load(): Promise<void> {
    if (!this.coachId) return;
    this.loading.set(true);
    this.error.set(null);
    try {
      const [counts, reminders, local] = await Promise.all([
        this.workspace.countSessionsByDate(this.coachId),
        this.workspace.listReminders(this.coachId),
        this.workspace.remindersUseLocalFallback(),
      ]);
      this.sessionCounts.set(counts);
      this.reminders.set(reminders);
      this.localFallback.set(local);
    } catch (err) {
      console.error('[workspace-calendar] load failed', err);
      this.error.set(errorMessage(err, 'Could not load calendar.'));
    } finally {
      this.loading.set(false);
    }
  }

  prevMonth(): void {
    const m = this.viewMonth();
    if (m === 0) {
      this.viewMonth.set(11);
      this.viewYear.update((y) => y - 1);
    } else {
      this.viewMonth.set(m - 1);
    }
  }

  nextMonth(): void {
    const m = this.viewMonth();
    if (m === 11) {
      this.viewMonth.set(0);
      this.viewYear.update((y) => y + 1);
    } else {
      this.viewMonth.set(m + 1);
    }
  }

  selectDay(cell: CalendarCell): void {
    this.selectedDate.set(cell.dateKey);
    this.saveError.set(null);
  }

  onDraftTime(value: string): void {
    this.draftTime.set(value);
  }

  onDraftNote(value: string): void {
    this.draftNote.set(value);
  }

  async addReminder(): Promise<void> {
    const date = this.selectedDate();
    if (!date || !this.coachId || this.saving()) return;
    const note = this.draftNote().trim();
    if (!note) {
      this.saveError.set('Add a short note for this reminder.');
      return;
    }

    this.saving.set(true);
    this.saveError.set(null);
    try {
      const time = this.draftTime().trim() || null;
      const row = await this.workspace.createReminder({
        coachId: this.coachId,
        reminderDate: date,
        reminderTime: time,
        note,
      });
      this.reminders.update((list) => [...list, row]);
      this.draftNote.set('');
      this.draftTime.set('');
    } catch (err) {
      console.error('[workspace-calendar] save reminder failed', err);
      this.saveError.set(errorMessage(err, 'Could not save reminder.'));
    } finally {
      this.saving.set(false);
    }
  }

  async removeReminder(reminder: CoachReminder): Promise<void> {
    if (!this.coachId || this.saving()) return;
    this.saving.set(true);
    this.saveError.set(null);
    try {
      await this.workspace.deleteReminder(this.coachId, reminder.id);
      this.reminders.update((list) => list.filter((r) => r.id !== reminder.id));
    } catch (err) {
      console.error('[workspace-calendar] delete reminder failed', err);
      this.saveError.set(errorMessage(err, 'Could not delete reminder.'));
    } finally {
      this.saving.set(false);
    }
  }

  private reminderCountsByDate(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.reminders()) {
      out[r.reminderDate] = (out[r.reminderDate] ?? 0) + 1;
    }
    return out;
  }
}
