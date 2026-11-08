-- Stream Review RLS (run in Supabase SQL Editor). Mirror of BE supabase/stream_review.sql.
-- Safe to re-run.

alter table public.sessions drop constraint if exists sessions_session_type_check;
alter table public.sessions add constraint sessions_session_type_check
  check (session_type in ('live', 'solo_recording', 'stream_review', 'team_review', 'live_watch'));

drop policy if exists "sessions_select_unclaimed_stream_review" on public.sessions;
create policy "sessions_select_unclaimed_stream_review"
  on public.sessions
  for select
  to authenticated
  using (
    session_type = 'stream_review'
    and status = 'live'
    and player_id is null
  );

drop policy if exists "sessions_update_claim_stream_review" on public.sessions;
create policy "sessions_update_claim_stream_review"
  on public.sessions
  for update
  to authenticated
  using (
    session_type = 'stream_review'
    and status = 'live'
    and player_id is null
  )
  with check (
    session_type = 'stream_review'
    and status = 'live'
    and auth.uid() = player_id
  );
