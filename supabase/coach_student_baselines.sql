-- Run once in the Supabase SQL Editor.
-- Fixed Valorant baseline per coach–player pair (never overwritten).

create table if not exists public.coach_student_baselines (
  coach_id uuid not null references public.profiles(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  rank_tier integer,
  rr integer,
  kd numeric,
  win_rate numeric,
  headshot_pct numeric,
  captured_at timestamptz not null default now(),
  primary key (coach_id, player_id)
);

alter table public.coach_student_baselines enable row level security;

drop policy if exists "coach_student_baselines_select_involved" on public.coach_student_baselines;
create policy "coach_student_baselines_select_involved"
  on public.coach_student_baselines for select
  to authenticated
  using (auth.uid() = coach_id or auth.uid() = player_id);

drop policy if exists "coach_student_baselines_insert_system" on public.coach_student_baselines;
create policy "coach_student_baselines_insert_system"
  on public.coach_student_baselines for insert
  to authenticated
  with check (
    exists (
      select 1 from public.sessions s
      where s.coach_id = coach_student_baselines.coach_id
        and s.player_id = coach_student_baselines.player_id
    )
  );
