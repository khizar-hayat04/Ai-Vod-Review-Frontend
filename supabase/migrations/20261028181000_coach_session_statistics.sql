-- Coach Sessions dashboard stats and atomic removal of an unfinished paused Record session.
create or replace function public.coach_session_statistics(
  p_coach_id uuid,
  p_period text
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  period_start timestamptz;
  result jsonb;
begin
  if auth.uid() is null or auth.uid() is distinct from p_coach_id then
    raise exception 'Coach statistics are only available to the authenticated coach'
      using errcode = '42501';
  end if;

  case p_period
    when 'all_time' then period_start := null;
    when 'this_month' then period_start := date_trunc('month', now());
    when 'last_30_days' then period_start := now() - interval '30 days';
    else
      raise exception 'Unsupported statistics period: %', p_period
        using errcode = '22023';
  end case;

  with completed_sessions as (
    select
      s.id,
      s.session_type,
      coalesce(
        case
          when s.review_state ->> 'durationSeconds' ~ '^[0-9]+([.][0-9]+)?$'
            then (s.review_state ->> 'durationSeconds')::numeric
          else null
        end,
        s.duration_seconds::numeric,
        0
      ) as duration_seconds
    from public.sessions s
    where s.coach_id = p_coach_id
      and s.hidden_from_coach = false
      and s.status in ('reviewing', 'completed')
      and (period_start is null or s.created_at >= period_start)
  ),
  session_totals as (
    select
      count(*) filter (where session_type in ('live', 'live_watch')) as live_count,
      coalesce(sum(duration_seconds) filter (where session_type in ('live', 'live_watch')), 0) as live_seconds,
      count(*) filter (where session_type = 'stream_review') as stream_count,
      coalesce(sum(duration_seconds) filter (where session_type = 'stream_review'), 0) as stream_seconds,
      count(*) filter (where session_type = 'solo_recording') as record_count,
      coalesce(sum(duration_seconds) filter (where session_type = 'solo_recording'), 0) as record_seconds,
      count(*) filter (where session_type = 'team_review') as team_count,
      coalesce(sum(duration_seconds) filter (where session_type = 'team_review'), 0) as team_seconds,
      count(*) as overall_count,
      coalesce(sum(duration_seconds), 0) as overall_seconds
    from completed_sessions
  ),
  note_totals as (
    select
      count(*) filter (where nullif(btrim(n.text), '') is not null) as notes_added,
      count(*) filter (where nullif(btrim(n.text), '') is null) as flags_created
    from public.session_notes n
    join completed_sessions s on s.id = n.session_id
  )
  select jsonb_build_object(
    'live', jsonb_build_object(
      'completedSessions', st.live_count,
      'coachingSeconds', st.live_seconds
    ),
    'stream', jsonb_build_object(
      'completedSessions', st.stream_count,
      'coachingSeconds', st.stream_seconds
    ),
    'record', jsonb_build_object(
      'completedSessions', st.record_count,
      'coachingSeconds', st.record_seconds
    ),
    'team', jsonb_build_object(
      'completedSessions', st.team_count,
      'coachingSeconds', st.team_seconds
    ),
    'overall', jsonb_build_object(
      'completedSessions', st.overall_count,
      'coachingSeconds', st.overall_seconds,
      'notesAdded', nt.notes_added,
      'flagsCreated', nt.flags_created
    )
  )
  into result
  from session_totals st
  cross join note_totals nt;

  return result;
end;
$$;

revoke all on function public.coach_session_statistics(uuid, text) from public;
grant execute on function public.coach_session_statistics(uuid, text) to authenticated;

create or replace function public.discard_paused_solo_record_session(
  p_session_id uuid,
  p_coach_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  target public.sessions%rowtype;
begin
  select *
    into target
    from public.sessions
   where id = p_session_id
   for update;

  if not found
    or target.coach_id is distinct from p_coach_id
    or target.session_type is distinct from 'solo_recording'
    or target.status is distinct from 'live'
    or target.review_state ->> 'pauseUsed' is distinct from 'true'
    or target.review_state ->> 'sessionPaused' is distinct from 'true'
    or target.review_state ->> 'endedAt' is not null then
    return false;
  end if;

  delete from public.session_notes where session_id = p_session_id;
  delete from public.explanations where session_id = p_session_id;
  delete from public.sessions where id = p_session_id;

  return true;
end;
$$;

revoke all on function public.discard_paused_solo_record_session(uuid, uuid) from public;
grant execute on function public.discard_paused_solo_record_session(uuid, uuid) to service_role;

notify pgrst, 'reload schema';
