alter table public.sessions add column if not exists gameplay_game text not null default 'other'
  check (gameplay_game in ('other', 'league'));
alter table public.sessions add column if not exists replay_job_id uuid;
alter table public.sessions add column if not exists recorded_media_owner uuid;

create table public.replay_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id),
  session_id uuid references public.sessions(id) on delete cascade,
  gameplay_id text,
  coach_ids uuid[],
  filename text not null,
  source_size bigint not null,
  source_key text not null unique,
  source_upload text,
  video_size bigint,
  video_upload text,
  status text not null default 'uploading',
  roster jsonb,
  chosen_player integer,
  progress jsonb not null default '{}',
  error text,
  lease uuid,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  check ((session_id is not null) <> (gameplay_id is not null))
);
create unique index replay_gameplay_once on public.replay_jobs(owner_id, gameplay_id)
  where gameplay_id is not null and status <> 'cancelled';
alter table public.replay_jobs enable row level security;
revoke all on public.replay_jobs from public, anon, authenticated;
grant all on public.replay_jobs to service_role;

create function public.reserve_replay_source() returns trigger language plpgsql
set search_path = public as $$
begin
  if new.session_id is not null then
    update sessions set replay_job_id = new.id
      where id = new.session_id and gameplay_game = 'league'
        and session_type in ('live', 'solo_recording') and status = 'uploading'
        and video_url is null and replay_job_id is null and recorded_media_owner is null;
    if not found then raise exception 'Session already has a media source or cannot accept a replay'; end if;
  end if;
  return new;
end $$;
create trigger reserve_replay_source before insert on public.replay_jobs
  for each row execute function public.reserve_replay_source();

create function public.reserve_recorded_source() returns trigger language plpgsql
set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.status = 'aborted' then
    update sessions set recorded_media_owner = null where id = new.session_id
      and recorded_media_owner = new.owner_id and video_url is null;
  elsif tg_op = 'INSERT' and new.status = 'uploading' then
    update sessions set recorded_media_owner = new.owner_id where id = new.session_id
      and status = 'uploading' and video_url is null and replay_job_id is null
      and recorded_media_owner is null;
    if not found then raise exception 'Session already has a media source'; end if;
  end if;
  return new;
end $$;
create trigger reserve_recorded_source before insert or update of status on public.r2_video_uploads
  for each row execute function public.reserve_recorded_source();

create function public.claim_replay_job() returns setof public.replay_jobs language plpgsql
set search_path = public as $$
declare candidate uuid;
begin
  perform pg_advisory_xact_lock(9720311);
  if exists(select 1 from replay_jobs where lease_until > now() and status not in ('ready','failed','cancelled')) then
    return;
  end if;
  update replay_jobs set status='interrupted', lease=null, lease_until=null,
    error='The recording PC stopped responding. Retry after it is back online.'
    where lease_until <= now() and status not in ('ready','failed','cancelled');
  select id into candidate from replay_jobs where status='queued' order by created_at
    limit 1 for update skip locked;
  return query update replay_jobs set status='opening', lease=gen_random_uuid(),
    lease_until=now()+interval '90 seconds' where id=candidate returning *;
end $$;

create function public.finalize_replay_job(p_id uuid, p_lease uuid, p_bucket text, p_key text)
returns boolean language plpgsql set search_path = public as $$
declare
  j replay_jobs%rowtype;
  coach uuid;
  reference text := 'r2://' || p_bucket || '/' || p_key;
begin
  select * into j from replay_jobs where id=p_id and lease=p_lease for update;
  if not found then return false; end if;
  if j.status='ready' then return true; end if;
  if j.status <> 'video_upload' or j.lease_until <= now() then return false; end if;
  if j.session_id is not null then
    insert into r2_video_uploads(id, session_id, owner_id, bucket_name, object_key, r2_upload_id,
      original_filename, file_size, content_type, status, completed_at)
    values(j.id, j.session_id, j.owner_id, p_bucket, p_key, j.video_upload,
      j.filename || '.mp4', j.video_size, 'video/mp4', 'ready', now());
    update sessions set video_url=reference, uploaded_at=now(), video_uploaded_at=now(),
      player_id=case when coach_id=j.owner_id then player_id else j.owner_id end,
      status=case when session_type='live' then 'awaiting_coach_accept' else 'live' end
    where id=j.session_id and replay_job_id=j.id and status='uploading' and video_url is null
      and (player_id is null or coach_id=j.owner_id or player_id=j.owner_id);
    if not found then raise exception 'Session no longer accepts this replay'; end if;
  else
    if exists(select 1 from unnest(j.coach_ids) c(id)
        where not are_coach_student_connected(c.id, j.owner_id)) then
      raise exception 'A selected coach is no longer connected';
    end if;
    foreach coach in array j.coach_ids loop
      insert into gameplay_submissions(student_id, coach_id, gameplay_id, upload_ref, filename,
        storage_path, content_type, file_size, storage_provider, bucket_name, object_key, upload_state)
      values(j.owner_id, coach, j.gameplay_id, replace(gen_random_uuid()::text, '-', ''),
        j.filename || '.mp4', reference, 'video/mp4', j.video_size, 'r2', p_bucket, p_key, 'ready')
      on conflict (student_id, coach_id, gameplay_id) do nothing;
    end loop;
  end if;
  update replay_jobs set status='ready', progress='{}' where id=p_id;
  return true;
end $$;
revoke all on function public.claim_replay_job(), public.finalize_replay_job(uuid,uuid,text,text)
  from public, anon, authenticated;
grant execute on function public.claim_replay_job(), public.finalize_replay_job(uuid,uuid,text,text)
  to service_role;

-- Keep preparation state under server control even for session participants who can edit notes.
create function public.guard_replay_session_controls() returns trigger language plpgsql
set search_path = public as $
begin
  if current_user in ('authenticated', 'anon') and
     (new.gameplay_game is distinct from old.gameplay_game
      or new.replay_job_id is distinct from old.replay_job_id
      or new.recorded_media_owner is distinct from old.recorded_media_owner) then
    raise exception 'Media preparation state is managed by the server';
  end if;
  if old.video_url is null and new.video_url is not null
     and (old.replay_job_id is not null or old.recorded_media_owner is not null)
     and not exists (
       select 1 from r2_video_uploads u where u.session_id = old.id
         and new.video_url = 'r2://' || u.bucket_name || '/' || u.object_key
         and ((old.replay_job_id is not null and u.id = old.replay_job_id and u.status = 'ready')
           or (old.replay_job_id is null and u.owner_id = old.recorded_media_owner
               and u.status in ('uploading', 'ready')))
     ) then
    raise exception 'Video does not match the session media reservation';
  end if;
  if new.session_type = 'live' and new.status = 'live'
     and old.status = 'awaiting_coach_accept'
     and (new.replay_job_id is not null or new.recorded_media_owner is not null)
     and (new.player_id is null or new.video_url is null
          or (current_user = 'authenticated' and auth.uid() is distinct from new.coach_id)) then
    raise exception 'The coach can start once gameplay is ready and a student has joined';
  end if;
  return new;
end $;
create trigger guard_replay_session_controls before update on public.sessions
  for each row execute function public.guard_replay_session_controls();

notify pgrst, 'reload schema';
