create table if not exists public.session_invites (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  player_id uuid not null references public.profiles(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  coach_id uuid not null references public.profiles(id) on delete cascade,
  session_type text not null,
  status text not null default 'pending',
  invited_at timestamptz not null default now(),
  responded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.session_invites add column if not exists id uuid;
alter table public.session_invites add column if not exists student_id uuid references public.profiles(id) on delete cascade;
alter table public.session_invites add column if not exists coach_id uuid references public.profiles(id) on delete cascade;
alter table public.session_invites add column if not exists session_type text;
alter table public.session_invites add column if not exists created_at timestamptz;
alter table public.session_invites add column if not exists updated_at timestamptz;

update public.session_invites si
   set id = coalesce(si.id, gen_random_uuid()),
       student_id = coalesce(si.student_id, si.player_id),
       coach_id = coalesce(si.coach_id, s.coach_id),
       session_type = coalesce(
         si.session_type,
         case when s.session_type = 'solo_recording' then 'recorded' else s.session_type end
       ),
       created_at = coalesce(si.created_at, si.invited_at, now()),
       updated_at = coalesce(si.updated_at, si.responded_at, si.invited_at, now())
  from public.sessions s
 where s.id = si.session_id;

alter table public.session_invites alter column id set default gen_random_uuid();
alter table public.session_invites alter column id set not null;
alter table public.session_invites alter column student_id set not null;
alter table public.session_invites alter column coach_id set not null;
alter table public.session_invites alter column session_type set not null;
alter table public.session_invites alter column created_at set default now();
alter table public.session_invites alter column created_at set not null;
alter table public.session_invites alter column updated_at set default now();
alter table public.session_invites alter column updated_at set not null;

alter table public.session_invites drop constraint if exists session_invites_pkey;
alter table public.session_invites add constraint session_invites_pkey primary key (id);
create unique index if not exists session_invites_session_player_uidx
  on public.session_invites (session_id, player_id);

alter table public.session_invites drop constraint if exists session_invites_status_check;
alter table public.session_invites add constraint session_invites_status_check
  check (status in ('pending', 'accepted', 'declined', 'revoked', 'joined', 'dismissed'));

alter table public.session_invites drop constraint if exists session_invites_session_type_check;
alter table public.session_invites add constraint session_invites_session_type_check
  check (session_type in ('live', 'recorded', 'stream_review', 'team_review'));

create unique index if not exists session_invites_one_connected_student_per_session_uidx
  on public.session_invites (session_id)
  where session_type in ('live', 'recorded', 'stream_review')
    and status in ('pending', 'accepted');

create index if not exists session_invites_student_pending_idx
  on public.session_invites (student_id, created_at desc)
  where status = 'pending';

grant all on table public.session_invites to service_role;

create or replace function public.populate_session_invite_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_session public.sessions%rowtype;
  v_session_type text;
begin
  if new.player_id is not null
     and new.student_id is not null
     and new.player_id <> new.student_id then
    raise exception 'player_id and student_id must match';
  end if;
  if new.student_id is null then
    new.student_id := new.player_id;
  end if;
  if new.player_id is null then
    new.player_id := new.student_id;
  end if;

  select *
    into v_session
    from public.sessions
   where id = new.session_id;
  if not found then
    raise exception 'session does not exist';
  end if;
  v_session_type := case
    when v_session.session_type = 'solo_recording' then 'recorded'
    else v_session.session_type
  end;
  if new.coach_id is not null and new.coach_id <> v_session.coach_id then
    raise exception 'invite coach_id must match session owner';
  end if;
  if new.session_type is not null and new.session_type <> v_session_type then
    raise exception 'invite session_type must match session';
  end if;
  new.coach_id := v_session.coach_id;
  new.session_type := v_session_type;

  new.created_at := coalesce(new.created_at, new.invited_at, now());
  new.updated_at := coalesce(new.updated_at, new.created_at, now());
  return new;
end;
$$;

drop trigger if exists session_invites_populate_fields on public.session_invites;
create trigger session_invites_populate_fields
  before insert or update on public.session_invites
  for each row execute function public.populate_session_invite_fields();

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

revoke all on function public.respond_connected_session_invite(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.respond_connected_session_invite(uuid, uuid, text)
  to service_role;

notify pgrst, 'reload schema';
