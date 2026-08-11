-- Team Review session invitations for registered teams.
-- Safe to re-run.

alter table public.sessions
  add column if not exists team_id uuid references public.teams(id) on delete set null;

create index if not exists sessions_team_id_idx on public.sessions (team_id);

create table if not exists public.session_invites (
  session_id uuid not null references public.sessions(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'joined', 'dismissed')),
  invited_at timestamptz not null default now(),
  responded_at timestamptz,
  primary key (session_id, player_id)
);

alter table public.session_invites enable row level security;

create or replace function public.is_session_owner(p_session_id uuid, p_user_id uuid)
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

create or replace function public.has_pending_session_invite(p_session_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.session_invites si
    where si.session_id = p_session_id
      and si.player_id = p_user_id
      and si.status = 'pending'
  );
$$;

revoke all on function public.is_session_owner(uuid, uuid) from public;
revoke all on function public.has_pending_session_invite(uuid, uuid) from public;
grant execute on function public.is_session_owner(uuid, uuid) to authenticated;
grant execute on function public.has_pending_session_invite(uuid, uuid) to authenticated;

drop policy if exists "session_invites_select_involved" on public.session_invites;
create policy "session_invites_select_involved"
  on public.session_invites for select
  to authenticated
  using (
    auth.uid() = player_id
    or public.is_session_owner(session_id, auth.uid())
  );

drop policy if exists "session_invites_insert_coach" on public.session_invites;
create policy "session_invites_insert_coach"
  on public.session_invites for insert
  to authenticated
  with check (public.is_session_owner(session_id, auth.uid()));

-- Allow coaches to re-invite / upsert the same player safely.
drop policy if exists "session_invites_update_coach" on public.session_invites;
create policy "session_invites_update_coach"
  on public.session_invites for update
  to authenticated
  using (public.is_session_owner(session_id, auth.uid()))
  with check (public.is_session_owner(session_id, auth.uid()));

drop policy if exists "session_invites_update_player" on public.session_invites;
create policy "session_invites_update_player"
  on public.session_invites for update
  to authenticated
  using (auth.uid() = player_id)
  with check (
    auth.uid() = player_id
    and status in ('joined', 'dismissed')
  );

-- Players with a pending invite can always open that live team_review session.
drop policy if exists "sessions_select_pending_session_invite" on public.sessions;
create policy "sessions_select_pending_session_invite"
  on public.sessions
  for select
  to authenticated
  using (
    session_type = 'team_review'
    and status = 'live'
    and public.has_pending_session_invite(id, auth.uid())
  );

notify pgrst, 'reload schema';
