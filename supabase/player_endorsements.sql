-- Already applied in Supabase — kept here as the project reference.
-- Coach endorsements (curated skill tags) + written testimonials for a player.

create table if not exists public.player_endorsements (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  tag text not null,
  created_at timestamptz not null default now(),
  unique (coach_id, player_id, tag)
);

alter table public.player_endorsements enable row level security;

drop policy if exists "player_endorsements_select_all" on public.player_endorsements;
create policy "player_endorsements_select_all"
  on public.player_endorsements for select
  to authenticated
  using (true);

drop policy if exists "player_endorsements_insert_coach" on public.player_endorsements;
create policy "player_endorsements_insert_coach"
  on public.player_endorsements for insert
  to authenticated
  with check (
    auth.uid() = coach_id
    and exists (
      select 1 from public.sessions s
      where s.coach_id = auth.uid() and s.player_id = player_endorsements.player_id
    )
  );

create table if not exists public.player_testimonials (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  text text not null,
  is_featured boolean not null default false,
  created_at timestamptz not null default now()
);

alter table public.player_testimonials enable row level security;

drop policy if exists "player_testimonials_select_all" on public.player_testimonials;
create policy "player_testimonials_select_all"
  on public.player_testimonials for select
  to authenticated
  using (true);

drop policy if exists "player_testimonials_insert_coach" on public.player_testimonials;
create policy "player_testimonials_insert_coach"
  on public.player_testimonials for insert
  to authenticated
  with check (
    auth.uid() = coach_id
    and exists (
      select 1 from public.sessions s
      where s.coach_id = auth.uid() and s.player_id = player_testimonials.player_id
    )
  );

drop policy if exists "player_testimonials_update_player_feature" on public.player_testimonials;
create policy "player_testimonials_update_player_feature"
  on public.player_testimonials for update
  to authenticated
  using (auth.uid() = player_id)
  with check (auth.uid() = player_id);
