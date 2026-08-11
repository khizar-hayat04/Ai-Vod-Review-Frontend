-- Run once in the Supabase SQL Editor (after profiles exist).
-- Coach workspace calendar reminders — private to the coach.
-- Email delivery is not wired yet; this table is ready for it later
-- (remind_at / emailed_at columns reserved for the mailer job).

create table if not exists public.coach_reminders (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles (id) on delete cascade,
  reminder_date date not null,
  reminder_time time null,
  note text not null default '',
  remind_at timestamptz null,
  emailed_at timestamptz null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists coach_reminders_coach_date_idx
  on public.coach_reminders (coach_id, reminder_date);

alter table public.coach_reminders enable row level security;

drop policy if exists "coach_reminders_select_own" on public.coach_reminders;
create policy "coach_reminders_select_own"
  on public.coach_reminders
  for select
  to authenticated
  using (auth.uid() = coach_id);

drop policy if exists "coach_reminders_insert_own" on public.coach_reminders;
create policy "coach_reminders_insert_own"
  on public.coach_reminders
  for insert
  to authenticated
  with check (auth.uid() = coach_id);

drop policy if exists "coach_reminders_update_own" on public.coach_reminders;
create policy "coach_reminders_update_own"
  on public.coach_reminders
  for update
  to authenticated
  using (auth.uid() = coach_id)
  with check (auth.uid() = coach_id);

drop policy if exists "coach_reminders_delete_own" on public.coach_reminders;
create policy "coach_reminders_delete_own"
  on public.coach_reminders
  for delete
  to authenticated
  using (auth.uid() = coach_id);

grant select, insert, update, delete on public.coach_reminders to authenticated;
