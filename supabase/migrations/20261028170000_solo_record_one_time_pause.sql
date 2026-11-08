create or replace function public.pause_solo_record_session(p_session_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  paused_at timestamptz := clock_timestamp();
  saved_state jsonb;
begin
  update public.sessions
  set review_state = coalesce(review_state, '{}'::jsonb) || jsonb_build_object(
    'sessionPaused', true,
    'pauseUsed', true,
    'pausedAt', paused_at,
    'pauseExpiresAt', paused_at + interval '24 hours'
  )
  where id = p_session_id
    and coach_id = (select auth.uid())
    and session_type = 'solo_recording'
    and status = 'live'
    and coalesce(review_state ->> 'pauseUsed', 'false') <> 'true'
  returning review_state into saved_state;

  if saved_state is null then
    raise exception 'Record session cannot be paused';
  end if;

  return saved_state;
end;
$$;

revoke all on function public.pause_solo_record_session(uuid) from public;
grant execute on function public.pause_solo_record_session(uuid) to authenticated;

notify pgrst, 'reload schema';
