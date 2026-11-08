-- Team Review support (run in Supabase SQL Editor).
-- Safe to re-run.
--
-- IMPORTANT: session_participants policies must NOT subquery session_participants
-- or sessions under RLS (causes 42P17 infinite recursion). All cross-table /
-- same-table checks go through SECURITY DEFINER helpers below.

alter table public.sessions drop constraint if exists sessions_session_type_check;
alter table public.sessions add constraint sessions_session_type_check
  check (session_type in ('live', 'solo_recording', 'stream_review', 'team_review', 'live_watch'));

create table if not exists public.session_participants (
  session_id uuid not null references public.sessions(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  can_stream boolean not null default false,
  can_draw boolean not null default false,
  primary key (session_id, player_id)
);

alter table public.session_participants enable row level security;

create or replace function public.is_live_team_review(p_session_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.sessions s
    where s.id = p_session_id
      and s.session_type = 'team_review'
      and s.status = 'live'
  );
$$;

create or replace function public.is_session_coach(p_session_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.sessions s
    where s.id = p_session_id
      and s.coach_id = p_user_id
  );
$$;

create or replace function public.is_team_review_participant(p_session_id uuid, p_player_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.session_participants sp
    where sp.session_id = p_session_id
      and sp.player_id = p_player_id
  );
$$;

create or replace function public.team_review_participant_count(p_session_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
  from public.session_participants sp
  where sp.session_id = p_session_id;
$$;

revoke all on function public.is_live_team_review(uuid) from public;
revoke all on function public.is_session_coach(uuid, uuid) from public;
revoke all on function public.is_team_review_participant(uuid, uuid) from public;
revoke all on function public.team_review_participant_count(uuid) from public;
grant execute on function public.is_live_team_review(uuid) to authenticated;
grant execute on function public.is_session_coach(uuid, uuid) to authenticated;
grant execute on function public.is_team_review_participant(uuid, uuid) to authenticated;
grant execute on function public.team_review_participant_count(uuid) to authenticated;

drop policy if exists "session_participants_select_involved" on public.session_participants;
create policy "session_participants_select_involved"
  on public.session_participants for select
  to authenticated
  using (
    auth.uid() = player_id
    or public.is_session_coach(session_id, auth.uid())
  );

drop policy if exists "session_participants_select_live_team_roster" on public.session_participants;
create policy "session_participants_select_live_team_roster"
  on public.session_participants for select
  to authenticated
  using (public.is_live_team_review(session_id));

drop policy if exists "session_participants_insert_self" on public.session_participants;
create policy "session_participants_insert_self"
  on public.session_participants for insert
  to authenticated
  with check (
    auth.uid() = player_id
    and public.is_live_team_review(session_id)
    and public.team_review_participant_count(session_id) < 5
  );

drop policy if exists "sessions_select_live_team_review" on public.sessions;
create policy "sessions_select_live_team_review"
  on public.sessions
  for select
  to authenticated
  using (
    session_type = 'team_review'
    and status = 'live'
  );

drop policy if exists "sessions_select_team_review_participant" on public.sessions;
create policy "sessions_select_team_review_participant"
  on public.sessions
  for select
  to authenticated
  using (
    session_type = 'team_review'
    and public.is_team_review_participant(id, auth.uid())
  );

notify pgrst, 'reload schema';
