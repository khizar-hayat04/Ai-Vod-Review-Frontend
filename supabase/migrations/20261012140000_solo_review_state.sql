-- Live solo-review snapshot so the session can be reopened later.
-- Notes/flags stay in session_notes. Saved drawing markers stay in explanations.
alter table public.sessions
  add column if not exists review_state jsonb null;

notify pgrst, 'reload schema';
