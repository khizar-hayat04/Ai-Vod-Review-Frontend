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
    'gameplay_submission_received',
    'connected_session_invite'
  ));

create or replace function public.notify_connected_session_invite()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session_created_at timestamptz;
  v_session_status text;
  v_session_name text;
  v_coach_name text;
  v_session_details text;
begin
  if new.status <> 'pending'
     or new.session_type not in ('live', 'recorded', 'stream_review') then
    return new;
  end if;

  if tg_op = 'UPDATE' then
    if old.status = 'pending'
       and old.student_id = new.student_id
       and old.session_id = new.session_id then
      return new;
    end if;
  end if;

  if not exists (
    select 1
      from public.coach_student_connections c
     where c.coach_id = new.coach_id
       and c.student_id = new.student_id
  ) then
    raise exception 'Session invite student is not connected to the coach';
  end if;

  select s.created_at, s.status
    into v_session_created_at, v_session_status
    from public.sessions s
   where s.id = new.session_id;

  select coalesce(nullif(btrim(p.display_name), ''), 'Coach')
    into v_coach_name
    from public.profiles p
   where p.id = new.coach_id;

  v_session_name := case new.session_type
    when 'live' then 'Live Session'
    when 'recorded' then 'Recorded Session'
    when 'stream_review' then 'Stream Review'
  end;
  v_session_details := format(
    'Current status: %s. No scheduled start or end time is recorded for this session.',
    coalesce(v_session_status, 'unknown')
  );

  insert into public.notifications (user_id, type, payload)
  values (
    new.student_id,
    'connected_session_invite',
    jsonb_build_object(
      'invite_id', new.id,
      'session_id', new.session_id,
      'session_type', new.session_type,
      'session_name', v_session_name,
      'coach_id', new.coach_id,
      'coach_name', coalesce(v_coach_name, 'Coach'),
      'session_created_at', v_session_created_at,
      'scheduled_start_at', null,
      'scheduled_end_at', null,
      'session_status', v_session_status,
      'session_details', v_session_details
    )
  );

  return new;
end;
$$;

revoke all on function public.notify_connected_session_invite()
  from public, anon, authenticated;

drop trigger if exists session_invites_notify_connected_student
  on public.session_invites;
create trigger session_invites_notify_connected_student
  after insert or update on public.session_invites
  for each row execute function public.notify_connected_session_invite();

insert into public.notifications (user_id, type, payload)
select
  si.student_id,
  'connected_session_invite',
  jsonb_build_object(
    'invite_id', si.id,
    'session_id', si.session_id,
    'session_type', si.session_type,
    'session_name', case si.session_type
      when 'live' then 'Live Session'
      when 'recorded' then 'Recorded Session'
      when 'stream_review' then 'Stream Review'
    end,
    'coach_id', si.coach_id,
    'coach_name', coalesce(nullif(btrim(p.display_name), ''), 'Coach'),
    'session_created_at', s.created_at,
    'scheduled_start_at', null,
    'scheduled_end_at', null,
    'session_status', s.status,
    'session_details', format(
      'Current status: %s. No scheduled start or end time is recorded for this session.',
      coalesce(s.status, 'unknown')
    )
  )
from public.session_invites si
join public.sessions s on s.id = si.session_id
left join public.profiles p on p.id = si.coach_id
where si.status = 'pending'
  and si.session_type in ('live', 'recorded', 'stream_review')
  and exists (
    select 1
      from public.coach_student_connections c
     where c.coach_id = si.coach_id
       and c.student_id = si.student_id
  )
  and not exists (
    select 1
      from public.notifications n
     where n.user_id = si.student_id
       and n.type = 'connected_session_invite'
       and n.payload->>'invite_id' = si.id::text
  );
