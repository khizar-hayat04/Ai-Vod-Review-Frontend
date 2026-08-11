-- Run in the Supabase SQL Editor once (after profiles exist).
-- Private per-student notes owned by a coach — never readable by players.
-- Live table name in this project: coach_student_notes (column: notes).

create table if not exists public.coach_student_notes (
  coach_id uuid not null references public.profiles (id) on delete cascade,
  player_id uuid not null references public.profiles (id) on delete cascade,
  notes text,
  updated_at timestamptz not null default now(),
  primary key (coach_id, player_id)
);

create index if not exists coach_student_notes_coach_id_idx
  on public.coach_student_notes (coach_id);

create index if not exists coach_student_notes_player_id_idx
  on public.coach_student_notes (player_id);

alter table public.coach_student_notes enable row level security;

drop policy if exists "coach_student_notes_select_own" on public.coach_student_notes;
create policy "coach_student_notes_select_own"
  on public.coach_student_notes
  for select
  to authenticated
  using (auth.uid() = coach_id);

drop policy if exists "coach_student_notes_insert_own" on public.coach_student_notes;
create policy "coach_student_notes_insert_own"
  on public.coach_student_notes
  for insert
  to authenticated
  with check (auth.uid() = coach_id);

drop policy if exists "coach_student_notes_update_own" on public.coach_student_notes;
create policy "coach_student_notes_update_own"
  on public.coach_student_notes
  for update
  to authenticated
  using (auth.uid() = coach_id)
  with check (auth.uid() = coach_id);

drop policy if exists "coach_student_notes_delete_own" on public.coach_student_notes;
create policy "coach_student_notes_delete_own"
  on public.coach_student_notes
  for delete
  to authenticated
  using (auth.uid() = coach_id);
