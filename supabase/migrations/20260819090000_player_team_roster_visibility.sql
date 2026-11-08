-- Let an accepted player see every accepted player on the same team.
-- The policy is intentionally limited to roster membership and display names.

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

revoke all on function public.is_accepted_team_member(uuid, uuid) from public;
grant execute on function public.is_accepted_team_member(uuid, uuid) to authenticated;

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

drop policy if exists "profiles_select_players_publicish" on public.profiles;
create policy "profiles_select_players_publicish"
  on public.profiles for select
  to authenticated
  using (role in ('player', 'coach') or auth.uid() = id);

notify pgrst, 'reload schema';