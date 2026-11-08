alter table public.notifications
  drop constraint if exists notifications_type_check;

alter table public.notifications
  add constraint notifications_type_check
  check (type in (
    'team_invite',
    'team_response',
    'solo_review_ready',
    'team_review_started',
    'solo_upload_ready'
  ));

create unique index if not exists notifications_solo_upload_ready_once_idx
  on public.notifications ((payload->>'session_id'))
  where type = 'solo_upload_ready';

create or replace function public.notify_coach_solo_upload_ready()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_student_name text;
begin
  if new.session_type is distinct from 'solo_recording'
    or old.student_upload_requested is distinct from true
    or new.student_upload_requested is distinct from true
    or new.coach_id is null
    or new.player_id is null
    or new.video_uploaded_at is null then
    return new;
  end if;

  select coalesce(nullif(btrim(p.display_name), ''), 'Student')
    into v_student_name
  from public.profiles p
  where p.id = new.player_id;

  insert into public.notifications (user_id, type, payload)
  values (
    new.coach_id,
    'solo_upload_ready',
    jsonb_build_object(
      'session_id', new.id,
      'student_name', coalesce(v_student_name, 'Student')
    )
  )
  on conflict ((payload->>'session_id'))
    where type = 'solo_upload_ready'
    do nothing;

  return new;
end;
$$;

revoke all on function public.notify_coach_solo_upload_ready() from public;

drop trigger if exists sessions_notify_coach_solo_upload_ready on public.sessions;
create trigger sessions_notify_coach_solo_upload_ready
  after update of video_uploaded_at on public.sessions
  for each row
  when (old.video_uploaded_at is null and new.video_uploaded_at is not null)
  execute function public.notify_coach_solo_upload_ready();
