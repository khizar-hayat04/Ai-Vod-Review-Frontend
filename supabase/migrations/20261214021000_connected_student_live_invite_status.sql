create or replace function public.respond_connected_session_invite(
  p_invite_id uuid,
  p_student_id uuid,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invite public.session_invites%rowtype;
  v_session public.sessions%rowtype;
begin
  if p_action not in ('accept', 'decline') then
    return jsonb_build_object('status', 'invalid_action');
  end if;

  select *
    into v_invite
    from public.session_invites
   where id = p_invite_id
     and student_id = p_student_id
   for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_invite.status <> 'pending' then
    return jsonb_build_object('status', 'already_responded');
  end if;
  if v_invite.session_type not in ('live', 'recorded', 'stream_review') then
    return jsonb_build_object('status', 'session_unavailable');
  end if;

  if p_action = 'decline' then
    update public.session_invites
       set status = 'declined',
           responded_at = now(),
           updated_at = now()
     where id = v_invite.id;
    return jsonb_build_object('status', 'declined');
  end if;

  select *
    into v_session
    from public.sessions
   where id = v_invite.session_id
   for update;

  if not found
     or v_session.coach_id <> v_invite.coach_id
     or (
       v_invite.session_type = 'recorded'
       and v_session.session_type <> 'solo_recording'
     )
     or (
       v_invite.session_type <> 'recorded'
       and v_session.session_type <> v_invite.session_type
     )
     or (
       v_invite.session_type = 'live'
       and v_session.status not in ('uploading', 'awaiting_coach_accept', 'live')
     )
     or (v_invite.session_type = 'recorded' and v_session.status not in ('reviewing', 'completed'))
     or (v_invite.session_type = 'stream_review' and v_session.status <> 'live') then
    return jsonb_build_object('status', 'session_unavailable');
  end if;

  if v_session.player_id is not null and v_session.player_id <> p_student_id then
    return jsonb_build_object('status', 'session_already_claimed');
  end if;

  update public.sessions
     set player_id = p_student_id
   where id = v_session.id;

  update public.session_invites
     set status = 'accepted',
         responded_at = now(),
         updated_at = now()
   where id = v_invite.id;

  return jsonb_build_object(
    'status', 'accepted',
    'session_id', v_session.id,
    'session_type', v_session.session_type,
    'session_status', v_session.status
  );
end;
$$;
