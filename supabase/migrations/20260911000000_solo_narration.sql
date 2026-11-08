-- Continuous composite video capture for solo_recording reviews.
alter table public.sessions
  add column if not exists narration_video_url text null,
  add column if not exists narration_duration_seconds numeric null,
  add column if not exists narration_status text null;

alter table public.sessions drop constraint if exists sessions_narration_status_check;
alter table public.sessions add constraint sessions_narration_status_check
  check (narration_status is null or narration_status in ('recording', 'processing', 'ready', 'failed'));

-- Remove the discarded audio/timeline design if it was applied previously.
drop table if exists public.session_narration_timeline;
alter table public.sessions drop column if exists narration_audio_url;

-- Refresh PostgREST after the columns are added so the frontend sees them immediately.
notify pgrst, 'reload schema';