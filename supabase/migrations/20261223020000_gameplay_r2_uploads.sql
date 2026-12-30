-- Private direct-to-R2 uploads for local-folder gameplay submissions.
-- Apply after 20261223010000_r2_video_uploads.sql.
create table if not exists public.gameplay_r2_uploads (
  id uuid primary key,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  bucket_name text not null,
  object_key text not null unique,
  r2_upload_id text not null,
  original_filename text not null,
  file_size bigint not null check (file_size > 0),
  content_type text not null,
  gameplay_id text not null,
  coach_ids jsonb not null check (jsonb_typeof(coach_ids) = 'array'),
  duration_seconds double precision,
  status text not null check (status in ('uploading', 'object_ready', 'finalizing', 'finalized', 'aborted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists gameplay_r2_uploads_cleanup_idx
  on public.gameplay_r2_uploads (status, created_at);

alter table public.gameplay_submissions
  add column if not exists storage_provider text not null default 'supabase',
  add column if not exists bucket_name text,
  add column if not exists object_key text,
  add column if not exists upload_state text not null default 'ready';

alter table public.sessions add column if not exists source_submission_id uuid;
create unique index if not exists sessions_source_submission_id_key
  on public.sessions (source_submission_id)
  where source_submission_id is not null;

create index if not exists gameplay_submissions_object_key_idx
  on public.gameplay_submissions (bucket_name, object_key)
  where storage_provider = 'r2';

alter table public.gameplay_r2_uploads enable row level security;
-- Backend access uses the service role. Students and coaches must go through
-- authenticated Flask endpoints for signing, finalization, cancellation and playback.
