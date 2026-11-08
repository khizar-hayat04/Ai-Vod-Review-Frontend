create or replace function public.resume_solo_record_session(p_session_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  saved_state jsonb;
begin
  update public.sessions
  set review_state = coalesce(review_state, '{}'::jsonb) || jsonb_build_object(
    'sessionPaused', false
  )
  where id = p_session_id
    and coach_id = (select auth.uid())
    and session_type = 'solo_recording'
    and status = 'live'
    and review_state ->> 'pauseUsed' = 'true'
    and review_state ->> 'sessionPaused' = 'true'
    and nullif(review_state ->> 'pauseExpiresAt', '')::timestamptz > clock_timestamp()
    and review_state ->> 'endedAt' is null
  returning review_state into saved_state;

  if saved_state is null then
    raise exception 'Record session cannot be resumed';
  end if;

  return saved_state;
end;
$$;

revoke all on function public.resume_solo_record_session(uuid) from public;
grant execute on function public.resume_solo_record_session(uuid) to authenticated;

notify pgrst, 'reload schema';
