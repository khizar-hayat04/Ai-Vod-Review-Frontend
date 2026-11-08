-- Live Watch: coach-only in-match tagging (no video / voice).
-- Safe to re-run. Reuses sessions.team_id from Team Review.

alter table public.sessions drop constraint if exists sessions_session_type_check;
alter table public.sessions add constraint sessions_session_type_check
  check (session_type in ('live', 'solo_recording', 'stream_review', 'team_review', 'live_watch'));

alter table public.sessions add column if not exists team_id uuid references public.teams(id);

create index if not exists sessions_team_id_idx on public.sessions (team_id);

notify pgrst, 'reload schema';
