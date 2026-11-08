alter table public.sessions
  add column if not exists start_offset_seconds numeric default 0;

notify pgrst, 'reload schema';