-- Team Review participant permissions (locked by default).
-- Safe to re-run in Supabase SQL Editor.

alter table public.session_participants
  add column if not exists can_stream boolean not null default false;

alter table public.session_participants
  add column if not exists can_draw boolean not null default false;

-- Coach may update permission flags and remove players mid-session.
drop policy if exists "session_participants_update_coach" on public.session_participants;
create policy "session_participants_update_coach"
  on public.session_participants for update
  to authenticated
  using (public.is_session_coach(session_id, auth.uid()))
  with check (public.is_session_coach(session_id, auth.uid()));

drop policy if exists "session_participants_delete_coach" on public.session_participants;
create policy "session_participants_delete_coach"
  on public.session_participants for delete
  to authenticated
  using (public.is_session_coach(session_id, auth.uid()));

notify pgrst, 'reload schema';
