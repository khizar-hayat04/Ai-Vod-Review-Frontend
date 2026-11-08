-- Run in the Supabase SQL Editor once (after profiles exist).
-- Player-owned private notes — never readable by coaches.

create table if not exists public.player_personal_notes (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.profiles (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists player_personal_notes_player_id_idx
  on public.player_personal_notes (player_id, created_at desc);

alter table public.player_personal_notes enable row level security;

drop policy if exists "player_personal_notes_select_own" on public.player_personal_notes;
create policy "player_personal_notes_select_own"
  on public.player_personal_notes
  for select
  to authenticated
  using (auth.uid() = player_id);

drop policy if exists "player_personal_notes_insert_own" on public.player_personal_notes;
create policy "player_personal_notes_insert_own"
  on public.player_personal_notes
  for insert
  to authenticated
  with check (auth.uid() = player_id);

drop policy if exists "player_personal_notes_update_own" on public.player_personal_notes;
create policy "player_personal_notes_update_own"
  on public.player_personal_notes
  for update
  to authenticated
  using (auth.uid() = player_id)
  with check (auth.uid() = player_id);

drop policy if exists "player_personal_notes_delete_own" on public.player_personal_notes;
create policy "player_personal_notes_delete_own"
  on public.player_personal_notes
  for delete
  to authenticated
  using (auth.uid() = player_id);

notify pgrst, 'reload schema';
