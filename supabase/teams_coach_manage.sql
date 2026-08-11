-- Additive: coach team management (remove / replace invites).
-- Safe if you already ran teams.sql earlier — re-run this snippet alone.

drop policy if exists "team_members_delete_coach" on public.team_members;
create policy "team_members_delete_coach"
  on public.team_members for delete
  to authenticated
  using (public.is_team_coach(team_id, auth.uid()));

notify pgrst, 'reload schema';
