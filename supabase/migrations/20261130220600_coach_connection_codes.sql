create table if not exists public.coach_connection_codes (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles(id) on delete cascade,
  code_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint coach_connection_codes_expiration_check
    check (expires_at = created_at + interval '24 hours')
);

create index if not exists coach_connection_codes_coach_created_idx
  on public.coach_connection_codes (coach_id, created_at desc);

alter table public.coach_connection_codes enable row level security;

revoke all on table public.coach_connection_codes from public, anon, authenticated;
grant select, insert, update, delete on table public.coach_connection_codes to service_role;

create table if not exists public.coach_student_connections (
  id uuid primary key default gen_random_uuid(),
  coach_id uuid not null references public.profiles(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint coach_student_connections_unique_pair unique (coach_id, student_id)
);

create index if not exists coach_student_connections_student_created_idx
  on public.coach_student_connections (student_id, created_at desc);

alter table public.coach_student_connections enable row level security;

revoke all on table public.coach_student_connections from public, anon, authenticated;
grant select on table public.coach_student_connections to authenticated;
grant all on table public.coach_student_connections to service_role;

drop policy if exists "coach_student_connections_select_involved"
  on public.coach_student_connections;
create policy "coach_student_connections_select_involved"
  on public.coach_student_connections
  for select
  to authenticated
  using (auth.uid() = coach_id or auth.uid() = student_id);

create or replace function public.redeem_coach_connection_code(
  p_code_hash text,
  p_student_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code public.coach_connection_codes%rowtype;
  v_connection_id uuid;
begin
  if not exists (
    select 1 from public.profiles
    where id = p_student_id and role = 'player'
  ) then
    return jsonb_build_object('status', 'invalid_student');
  end if;

  select *
    into v_code
    from public.coach_connection_codes
   where code_hash = p_code_hash
   for update;

  if not found then
    return jsonb_build_object('status', 'invalid_code');
  end if;
  if v_code.used_at is not null then
    return jsonb_build_object('status', 'used');
  end if;
  if v_code.expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;
  if not exists (
    select 1 from public.profiles
    where id = v_code.coach_id and role = 'coach'
  ) then
    return jsonb_build_object('status', 'coach_unavailable');
  end if;

  if exists (
    select 1
      from public.coach_student_connections c
     where c.coach_id = v_code.coach_id
       and c.student_id = p_student_id
  ) or exists (
    select 1
      from public.sessions s
     where s.coach_id = v_code.coach_id
       and s.player_id = p_student_id
  ) or exists (
    select 1
      from public.sessions s
      join public.session_participants sp on sp.session_id = s.id
     where s.coach_id = v_code.coach_id
       and s.session_type = 'team_review'
       and sp.player_id = p_student_id
  ) then
    return jsonb_build_object('status', 'already_connected');
  end if;

  insert into public.coach_student_connections (coach_id, student_id)
  values (v_code.coach_id, p_student_id)
  on conflict (coach_id, student_id) do nothing
  returning id into v_connection_id;

  if v_connection_id is null then
    return jsonb_build_object('status', 'already_connected');
  end if;

  update public.coach_connection_codes
     set used_at = now()
   where id = v_code.id;

  return jsonb_build_object('status', 'connected');
end;
$$;

revoke all on function public.redeem_coach_connection_code(text, uuid)
  from public, anon, authenticated;
grant execute on function public.redeem_coach_connection_code(text, uuid)
  to service_role;

do $$
begin
  alter publication supabase_realtime add table public.coach_student_connections;
exception
  when duplicate_object then null;
end
$$;

notify pgrst, 'reload schema';
