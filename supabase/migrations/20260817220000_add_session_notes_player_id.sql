-- Add nullable player attribution on session notes (Team Review).
-- Safe to re-run. 1:1 sessions leave player_id null.

alter table public.session_notes
  add column if not exists player_id uuid references public.profiles(id);

create index if not exists session_notes_player_id_idx
  on public.session_notes (player_id)
  where player_id is not null;

drop policy if exists "session_notes_select_involved" on public.session_notes;
create policy "session_notes_select_involved"
  on public.session_notes for select
  to authenticated
  using (
    session_notes.player_id = auth.uid()
    or exists (
      select 1 from public.sessions s
      where s.id = session_notes.session_id
        and (s.coach_id = auth.uid() or s.player_id = auth.uid())
    )
    or public.is_team_review_participant(session_notes.session_id, auth.uid())
  );

notify pgrst, 'reload schema';
