-- Notifications: solo, team, and gameplay submission alerts + realtime.
-- Safe to re-run in Supabase SQL Editor.

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  type text not null,
  payload jsonb not null default '{}'::jsonb,
  read_at timestamptz,
  dismissed_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.notifications
  add column if not exists dismissed_at timestamptz;

-- Expand / refresh allowed types.
do $$
declare
  c_name text;
begin
  select con.conname into c_name
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace nsp on nsp.oid = rel.relnamespace
  where nsp.nspname = 'public'
    and rel.relname = 'notifications'
    and con.contype = 'c'
    and pg_get_constraintdef(con.oid) ilike '%type%';

  if c_name is not null then
    execute format('alter table public.notifications drop constraint %I', c_name);
  end if;
end $$;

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

create index if not exists notifications_user_created_idx
  on public.notifications (user_id, created_at desc);

create unique index if not exists notifications_solo_upload_ready_once_idx
  on public.notifications ((payload->>'session_id'))
  where type = 'solo_upload_ready';

create unique index if not exists notifications_gameplay_submission_once_idx
  on public.notifications ((payload->>'submission_id'))
  where type = 'gameplay_submission_received';

drop index if exists notifications_user_unread_idx;
create index if not exists notifications_user_unread_idx
  on public.notifications (user_id)
  where read_at is null and dismissed_at is null;

alter table public.notifications enable row level security;

drop policy if exists "notifications_all_own" on public.notifications;
create policy "notifications_all_own"
  on public.notifications for all
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Coach may insert Team Review start alerts for accepted members of their teams.
drop policy if exists "notifications_insert_coach_for_team_members" on public.notifications;
create policy "notifications_insert_coach_for_team_members"
  on public.notifications for insert
  to authenticated
  with check (
    type = 'team_review_started'
    and exists (
      select 1
      from public.team_members tm
      join public.teams t on t.id = tm.team_id
      where tm.player_id = notifications.user_id
        and t.coach_id = auth.uid()
        and tm.status = 'accepted'
    )
  );

-- Cross-user insert via SECURITY DEFINER RPC (preferred path from the app).
create or replace function public.create_notification(
  p_user_id uuid,
  p_type text,
  p_payload jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_team_id uuid;
  v_session_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  if p_type = 'team_invite' then
    v_team_id := nullif(p_payload->>'team_id', '')::uuid;
    if v_team_id is null or not exists (
      select 1 from public.teams t
      where t.id = v_team_id and t.coach_id = auth.uid()
    ) then
      raise exception 'Not allowed to create team_invite';
    end if;

  elsif p_type = 'team_response' then
    v_team_id := nullif(p_payload->>'team_id', '')::uuid;
    if v_team_id is null or not exists (
      select 1 from public.team_members tm
      where tm.team_id = v_team_id and tm.player_id = auth.uid()
    ) then
      raise exception 'Not allowed to create team_response';
    end if;

  elsif p_type = 'solo_review_ready' then
    v_session_id := nullif(p_payload->>'session_id', '')::uuid;
    if v_session_id is null or not exists (
      select 1 from public.sessions s
      where s.id = v_session_id
        and s.coach_id = auth.uid()
        and s.player_id = p_user_id
        and s.session_type = 'solo_recording'
    ) then
      raise exception 'Not allowed to create solo_review_ready';
    end if;

  elsif p_type = 'team_review_started' then
    v_session_id := nullif(p_payload->>'session_id', '')::uuid;
    v_team_id := nullif(p_payload->>'team_id', '')::uuid;
    if v_session_id is null or v_team_id is null or not exists (
      select 1
      from public.sessions s
      join public.team_members tm
        on tm.team_id = s.team_id
       and tm.player_id = p_user_id
       and tm.status = 'accepted'
      where s.id = v_session_id
        and s.coach_id = auth.uid()
        and s.session_type = 'team_review'
        and s.team_id = v_team_id
    ) then
      raise exception 'Not allowed to create team_review_started';
    end if;

  else
    raise exception 'Unknown notification type: %', p_type;
  end if;

  insert into public.notifications (user_id, type, payload)
  values (p_user_id, p_type, coalesce(p_payload, '{}'::jsonb))
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.create_notification(uuid, text, jsonb) from public;
grant execute on function public.create_notification(uuid, text, jsonb) to authenticated;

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
    or new.student_upload_requested is distinct from true
    or new.status is distinct from 'live'
    or new.coach_id is null
    or new.player_id is null
    or nullif(btrim(new.video_url), '') is null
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

-- Live badge updates on the player's other browser / tab.
do $$
begin
  alter publication supabase_realtime add table public.notifications;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;

notify pgrst, 'reload schema';
