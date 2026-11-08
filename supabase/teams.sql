-- Team registration + invites (run in Supabase SQL Editor).
-- Safe to re-run.
-- Cross-table checks use SECURITY DEFINER helpers to avoid RLS recursion
-- (teams ↔ team_members).

create table if not exists public.teams (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles(id) on delete cascade,
  team_name text not null,
  created_at timestamptz not null default now()
);

alter table public.teams add column if not exists logo_url text;

alter table public.teams enable row level security;

create table if not exists public.team_members (
  team_id uuid not null references public.teams(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'invited' check (status in ('invited', 'accepted', 'declined')),
  invited_at timestamptz not null default now(),
  responded_at timestamptz,
  primary key (team_id, player_id)
);

alter table public.team_members enable row level security;

create or replace function public.is_team_coach(p_team_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.teams t
    where t.id = p_team_id
      and t.coach_id = p_user_id
  );
$$;

create or replace function public.is_team_member(p_team_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.team_members tm
    where tm.team_id = p_team_id
      and tm.player_id = p_user_id
  );
$$;

create or replace function public.team_member_count(p_team_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
  from public.team_members tm
  where tm.team_id = p_team_id;
$$;

-- Autocomplete: search player profiles by display_name (coaches inviting).
create or replace function public.search_players(query text)
returns table (id uuid, display_name text)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, coalesce(nullif(trim(p.display_name), ''), p.email)::text as display_name
  from public.profiles p
  where p.role = 'player'
    and (
      length(trim(query)) = 0
      or p.display_name ilike '%' || trim(query) || '%'
      or p.email ilike '%' || trim(query) || '%'
    )
  order by p.display_name nulls last
  limit 12;
$$;

create or replace function public.is_accepted_team_member(p_team_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.team_members tm
    where tm.team_id = p_team_id
      and tm.player_id = p_user_id
      and tm.status = 'accepted'
  );
$$;

revoke all on function public.is_team_coach(uuid, uuid) from public;
revoke all on function public.is_team_member(uuid, uuid) from public;
revoke all on function public.is_accepted_team_member(uuid, uuid) from public;
revoke all on function public.team_member_count(uuid) from public;
revoke all on function public.search_players(text) from public;
grant execute on function public.is_team_coach(uuid, uuid) to authenticated;
grant execute on function public.is_team_member(uuid, uuid) to authenticated;
grant execute on function public.is_accepted_team_member(uuid, uuid) to authenticated;
grant execute on function public.team_member_count(uuid) to authenticated;
grant execute on function public.search_players(text) to authenticated;

drop policy if exists "teams_select_involved" on public.teams;
create policy "teams_select_involved"
  on public.teams for select
  to authenticated
  using (
    auth.uid() = coach_id
    or public.is_team_member(id, auth.uid())
  );

drop policy if exists "teams_insert_own" on public.teams;
create policy "teams_insert_own"
  on public.teams for insert
  to authenticated
  with check (auth.uid() = coach_id);

drop policy if exists "teams_delete_own" on public.teams;
create policy "teams_delete_own"
  on public.teams for delete
  to authenticated
  using (auth.uid() = coach_id);

drop policy if exists "team_members_select_involved" on public.team_members;
create policy "team_members_select_involved"
  on public.team_members for select
  to authenticated
  using (
    auth.uid() = player_id
    or public.is_team_coach(team_id, auth.uid())
    or (
      status = 'accepted'
      and public.is_accepted_team_member(team_id, auth.uid())
    )
  );

drop policy if exists "team_members_insert_coach" on public.team_members;
create policy "team_members_insert_coach"
  on public.team_members for insert
  to authenticated
  with check (
    public.is_team_coach(team_id, auth.uid())
    and public.team_member_count(team_id) < 5
  );

drop policy if exists "team_members_update_own_response" on public.team_members;
create policy "team_members_update_own_response"
  on public.team_members for update
  to authenticated
  using (auth.uid() = player_id)
  with check (
    auth.uid() = player_id
    and status in ('accepted', 'declined')
  );

-- Coach can remove members / clear declined|invited slots for replacement invites.
drop policy if exists "team_members_delete_coach" on public.team_members;
create policy "team_members_delete_coach"
  on public.team_members for delete
  to authenticated
  using (public.is_team_coach(team_id, auth.uid()));

-- So coach/player UIs can resolve display names on member rows.
drop policy if exists "profiles_select_players_publicish" on public.profiles;
create policy "profiles_select_players_publicish"
  on public.profiles for select
  to authenticated
  using (role = 'player' or role = 'coach' or auth.uid() = id);

-- Realtime so coach workspace membership counts refresh live.
do $$
begin
  begin
    alter publication supabase_realtime add table public.teams;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.team_members;
  exception when duplicate_object then null;
  end;
end $$;

notify pgrst, 'reload schema';
