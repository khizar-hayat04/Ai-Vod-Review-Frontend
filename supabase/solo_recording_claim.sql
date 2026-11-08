-- Solo / Recorded Review: let a logged-in player open a coach-shared watch link
-- when the coach uploaded the VOD themselves (player_id still null).
-- Safe to re-run.
--
-- Run this in the Supabase SQL Editor after deploying the matching frontend claim.

alter table public.sessions drop constraint if exists sessions_session_type_check;
alter table public.sessions add constraint sessions_session_type_check
  check (session_type in ('live', 'solo_recording', 'stream_review', 'team_review', 'live_watch'));

-- Allow authenticated users to SEE unclaimed recorded reviews ready for the player.
drop policy if exists "sessions_select_unclaimed_solo_recording" on public.sessions;
create policy "sessions_select_unclaimed_solo_recording"
  on public.sessions
  for select
  to authenticated
  using (
    session_type = 'solo_recording'
    and player_id is null
    and status in ('reviewing', 'completed')
  );

-- First player to open the link claims ownership (same shape as stream_review).
drop policy if exists "sessions_update_claim_solo_recording" on public.sessions;
create policy "sessions_update_claim_solo_recording"
  on public.sessions
  for update
  to authenticated
  using (
    session_type = 'solo_recording'
    and player_id is null
    and status in ('reviewing', 'completed')
  )
  with check (
    session_type = 'solo_recording'
    and status in ('reviewing', 'completed')
    and auth.uid() = player_id
  );

notify pgrst, 'reload schema';
