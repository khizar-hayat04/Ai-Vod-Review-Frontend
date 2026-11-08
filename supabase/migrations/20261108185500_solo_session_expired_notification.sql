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
    'solo_session_expired'
  ));
