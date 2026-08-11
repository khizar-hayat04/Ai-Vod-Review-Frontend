-- Watch Later bookmarks for players.
-- Safe to re-run in Supabase SQL Editor.

create table if not exists public.watch_later (
  player_id uuid not null references public.profiles(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (player_id, session_id)
);

create index if not exists watch_later_player_added_idx
  on public.watch_later (player_id, added_at desc);

alter table public.watch_later enable row level security;

drop policy if exists "watch_later_all_own" on public.watch_later;
create policy "watch_later_all_own"
  on public.watch_later for all
  to authenticated
  using (auth.uid() = player_id)
  with check (auth.uid() = player_id);
