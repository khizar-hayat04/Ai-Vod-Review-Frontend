create table if not exists public.gameplay_submissions (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.profiles(id) on delete cascade,
  coach_id uuid not null references public.profiles(id) on delete cascade,
  gameplay_id text not null check (gameplay_id ~ '^[0-9a-f]{64}$'),
  upload_ref text not null unique check (upload_ref ~ '^[0-9a-f]{32}$'),
  filename text not null,
  storage_path text not null,
  content_type text not null,
  file_size bigint not null check (file_size > 0),
  duration_seconds numeric check (duration_seconds is null or duration_seconds >= 0),
  submitted_at timestamptz not null default now(),
  constraint gameplay_submissions_unique_delivery
    unique (student_id, coach_id, gameplay_id)
);

create index if not exists gameplay_submissions_coach_recent_idx
  on public.gameplay_submissions (coach_id, submitted_at desc);

create index if not exists gameplay_submissions_student_recent_idx
  on public.gameplay_submissions (student_id, submitted_at desc);

alter table public.gameplay_submissions enable row level security;
revoke all on table public.gameplay_submissions from public, anon;
grant select on table public.gameplay_submissions to authenticated;
grant all on table public.gameplay_submissions to service_role;

drop policy if exists "gameplay_submissions_participant_read"
  on public.gameplay_submissions;
create policy "gameplay_submissions_participant_read"
  on public.gameplay_submissions
  for select
  to authenticated
  using (auth.uid() = student_id or auth.uid() = coach_id);

create or replace function public.are_coach_student_connected(
  p_coach_id uuid,
  p_student_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.coach_student_connections c
     where c.coach_id = p_coach_id
       and c.student_id = p_student_id
  ) or exists (
    select 1
      from public.sessions s
     where s.coach_id = p_coach_id
       and s.player_id = p_student_id
       and s.status in ('reviewing', 'completed')
       and s.hidden_from_player = false
  ) or exists (
    select 1
      from public.sessions s
      join public.session_participants sp on sp.session_id = s.id
     where s.coach_id = p_coach_id
       and s.session_type in ('team_review', 'live_watch')
       and s.status in ('reviewing', 'completed')
       and s.hidden_from_player = false
       and sp.player_id = p_student_id
  );
$$;

revoke all on function public.are_coach_student_connected(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.are_coach_student_connected(uuid, uuid)
  to service_role;

create or replace function public.create_gameplay_submission(
  p_student_id uuid,
  p_coach_id uuid,
  p_gameplay_id text,
  p_upload_ref text,
  p_filename text,
  p_storage_path text,
  p_content_type text,
  p_file_size bigint,
  p_duration_seconds numeric
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_submission public.gameplay_submissions%rowtype;
begin
  if not public.are_coach_student_connected(p_coach_id, p_student_id) then
    return jsonb_build_object('status', 'coach_not_connected');
  end if;

  select *
    into v_submission
    from public.gameplay_submissions s
   where s.upload_ref = p_upload_ref
     and s.student_id = p_student_id
   limit 1;
  if found then
    if v_submission.coach_id <> p_coach_id
      or v_submission.gameplay_id <> p_gameplay_id then
      return jsonb_build_object('status', 'upload_ref_conflict');
    end if;
    return jsonb_build_object(
      'status', 'submitted',
      'submission_id', v_submission.id,
      'submitted_at', v_submission.submitted_at
    );
  end if;

  insert into public.gameplay_submissions (
    student_id,
    coach_id,
    gameplay_id,
    upload_ref,
    filename,
    storage_path,
    content_type,
    file_size,
    duration_seconds
  )
  values (
    p_student_id,
    p_coach_id,
    p_gameplay_id,
    p_upload_ref,
    p_filename,
    p_storage_path,
    p_content_type,
    p_file_size,
    p_duration_seconds
  )
  on conflict (student_id, coach_id, gameplay_id) do nothing
  returning * into v_submission;

  if not found then
    select *
      into v_submission
      from public.gameplay_submissions s
     where s.student_id = p_student_id
       and s.coach_id = p_coach_id
       and s.gameplay_id = p_gameplay_id;
  end if;

  return jsonb_build_object(
    'status', 'submitted',
    'submission_id', v_submission.id,
    'submitted_at', v_submission.submitted_at
  );
end;
$$;

revoke all on function public.create_gameplay_submission(
  uuid, uuid, text, text, text, text, text, bigint, numeric
) from public, anon, authenticated;
grant execute on function public.create_gameplay_submission(
  uuid, uuid, text, text, text, text, text, bigint, numeric
) to service_role;

alter table public.notifications
  drop constraint if exists notifications_type_check;

alter table public.notifications
  add constraint notifications_type_check
  check (type in (
    'team_invite',
    'team_response',
    'solo_review_ready',
    'team_review_started',
    'solo_upload_ready',
    'solo_session_expired',
    'solo_session_cancelled',
    'solo_session_expiring',
    'gameplay_submission_received'
  ));

create unique index if not exists notifications_gameplay_submission_once_idx
  on public.notifications ((payload->>'submission_id'))
  where type = 'gameplay_submission_received';

create or replace function public.notify_coach_gameplay_submission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student_name text;
begin
  select coalesce(nullif(btrim(p.display_name), ''), 'Student')
    into v_student_name
    from public.profiles p
   where p.id = new.student_id;

  insert into public.notifications (user_id, type, payload)
  values (
    new.coach_id,
    'gameplay_submission_received',
    jsonb_build_object(
      'submission_id', new.id,
      'student_id', new.student_id,
      'student_name', coalesce(v_student_name, 'Student'),
      'filename', new.filename
    )
  )
  on conflict ((payload->>'submission_id'))
    where type = 'gameplay_submission_received'
    do nothing;

  return new;
end;
$$;

revoke all on function public.notify_coach_gameplay_submission() from public, anon, authenticated;

drop trigger if exists gameplay_submissions_notify_coach
  on public.gameplay_submissions;
create trigger gameplay_submissions_notify_coach
  after insert on public.gameplay_submissions
  for each row
  execute function public.notify_coach_gameplay_submission();

do $$
begin
  alter publication supabase_realtime add table public.gameplay_submissions;
exception
  when duplicate_object then null;
end
$$;

notify pgrst, 'reload schema';
