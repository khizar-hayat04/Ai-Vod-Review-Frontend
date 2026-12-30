create table if not exists public.r2_video_uploads (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  owner_id uuid not null references public.profiles(id) on delete cascade,
  storage_provider text not null default 'cloudflare_r2'
    check (storage_provider = 'cloudflare_r2'),
  bucket_name text not null,
  object_key text not null unique,
  r2_upload_id text not null,
  original_filename text not null,
  file_size bigint not null check (file_size > 0),
  content_type text not null check (content_type = 'video/mp4'),
  status text not null default 'uploading'
    check (status in ('uploading', 'ready', 'aborted', 'failed')),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists r2_video_uploads_owner_idx
  on public.r2_video_uploads (owner_id, created_at desc);

create unique index if not exists r2_video_uploads_one_active_per_session_idx
  on public.r2_video_uploads (session_id)
  where status in ('uploading', 'ready');

alter table public.r2_video_uploads enable row level security;
revoke all on table public.r2_video_uploads from public, anon, authenticated;
grant all on table public.r2_video_uploads to service_role;
