alter table public.teams add column if not exists logo_url text;

insert into storage.buckets (id, name, public)
values ('team-logos', 'team-logos', true)
on conflict (id) do update set public = excluded.public;

drop policy if exists "team_logos_public_read" on storage.objects;
create policy "team_logos_public_read"
  on storage.objects for select
  using (bucket_id = 'team-logos');

drop policy if exists "team_logos_coach_insert" on storage.objects;
create policy "team_logos_coach_insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'team-logos'
    and public.is_team_coach((storage.foldername(name))[1]::uuid, auth.uid())
  );

drop policy if exists "team_logos_coach_update" on storage.objects;
create policy "team_logos_coach_update"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'team-logos'
    and public.is_team_coach((storage.foldername(name))[1]::uuid, auth.uid())
  )
  with check (
    bucket_id = 'team-logos'
    and public.is_team_coach((storage.foldername(name))[1]::uuid, auth.uid())
  );