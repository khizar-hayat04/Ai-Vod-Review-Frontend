alter table public.session_notes
  add column if not exists team_wide boolean not null default false;