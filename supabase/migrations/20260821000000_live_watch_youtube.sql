alter table public.sessions
  add column if not exists youtube_video_id text;

notify pgrst, 'reload schema';