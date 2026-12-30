# VODly Free-Tier Deployment Preparation

This guide prepares the existing Angular, Flask, Supabase, Cloudflare R2, and
Windows replay-worker setup for Cloudflare Pages Free and one Render Free Web
Service. It does not create provider resources or deploy code.

## 1. Render Free backend

1. In Render, choose **New → Web Service**, connect
   `khizar-hayat04/Ai-Vod-Review-Backend`, and select `main`. Use the backend
   repository root. Do not create a Redis instance, database, disk, background
   worker, or additional web service.
2. Use these service settings (also defined in `render.yaml`):
   - Runtime: **Python**
   - Instance type: **Free**
   - Build command: `pip install -r requirements-render.txt`
   - Start command:
     `gunicorn web_app:app --bind 0.0.0.0:$PORT --worker-class gthread --workers 1 --threads 4 --timeout 120 --access-logfile - --error-logfile -`
   - Health check path: `/api/health`
   - Automatic deploys: disabled; deploy manually after reviewing a change.
3. Configure these environment variables before the first deploy:

   **Private values/secrets** (never add these to Angular, Pages, or Git):
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `DAILY_API_KEY`
   - `REPLAY_WORKER_TOKEN` — generate a random value of at least 32 characters.
   - `CRON_SECRET` — use a different random value.
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `HENRIK_API_KEY` (optional; required only for the existing Valorant stats integration)

   **Public configuration** (still set on the backend, not frontend secrets):
   - `SUPABASE_URL` — `https://<project-ref>.supabase.co`
   - `CORS_ALLOWED_ORIGINS` — the exact Pages origin, for example
     `https://<pages-project>.pages.dev`. Set it after step 2 of section 3.
   - `R2_ENDPOINT` — `https://<account-id>.r2.cloudflarestorage.com`
   - `R2_BUCKET_NAME` — `vodly-videos`
   - `R2_REGION` — `auto`
   - `R2_MAX_UPLOAD_BYTES` — `2147483648` (2 GiB, existing limit)
   - `REPLAY_MAX_UPLOAD_BYTES` — `134217728` (128 MiB, existing limit)
   - `FLASK_DEBUG` — `0`

   Render supplies `PORT`; do not set it yourself. `.python-version` pins Python
   to `3.13.5`. `requirements-render.txt` adds Gunicorn without changing the
   gaming PC's Windows requirements.
4. Confirm the health endpoint returns `{"status":"ok"}` at
   `https://<service>.onrender.com/api/health`. It is a lightweight process
   check, not a Supabase/R2 dependency check.

## 2. Cloudflare Pages Free frontend

1. In Cloudflare, choose **Workers & Pages → Create → Pages → Connect to Git**,
   connect `khizar-hayat04/Ai-Vod-Review-Frontend`, and select `main`.
2. Set:
   - Root directory: `video-uploader-app`
   - Build command: `pnpm run build:pages`
   - Build output directory: `dist/video-uploader-app/browser`
   - `NODE_VERSION`: `24.14.0`
   - `PNPM_VERSION`: `11.10.0`
   - `VODLY_API_BASE_URL`: `https://<service>.onrender.com/api`
3. Set `VODLY_API_BASE_URL` for both Production and Preview build environments.
   It is public URL configuration, not a credential. The build script refuses
   localhost, ngrok, non-HTTPS, non-Render hosts, and URLs without the `/api`
   path. Do not add a service-role key, R2 key, Daily key, or worker token to
   Pages.
4. The Angular app is in `video-uploader-app`; do not use the unrelated
   repository-root package script. The application builder writes to
   `dist/video-uploader-app/browser`. The local `pnpm start` command continues
   to use the existing `/api` Angular proxy to `http://localhost:5000`.
   Production API configuration is emitted as a public `runtime-config.js`;
   `_headers` prevents it from being cached across a backend URL change.
   `_redirects` supplies the SPA fallback for refreshes and direct invitation,
   session, and review routes.

## 3. Connect the generated URLs

1. Create the Render service first and note its generated
   `https://<service>.onrender.com` address.
2. Create the Pages project using that address in
   `VODLY_API_BASE_URL`. Note the generated `https://<pages-project>.pages.dev`
   origin.
3. In Render, set `CORS_ALLOWED_ORIGINS` to the exact Pages origin
   (scheme and host, no trailing slash; do not use `*`). Save and manually
   deploy the backend. The local development default remains
   `http://localhost:4200` when the variable is absent; do not include localhost
   in the production value.
4. Confirm the Pages build uses the same Render URL, then manually redeploy
   Pages. A preview Pages hostname must be added explicitly to backend CORS if
   previews are to call the API; do not enable broad preview access by default.
5. In `D:\VOD-Project-BE\r2-cors.json`, replace
   `https://<pages-project>.pages.dev` with the exact Pages origin and apply
   that JSON in the R2 bucket's CORS settings (section 5). Add an exact preview
   origin only if uploads/playback from previews are intentionally enabled.

The backend is plain Flask HTTP. It does not host a WebSocket or Socket.IO
endpoint, so there is no Render WebSocket URL to configure. Live session
realtime uses Supabase Realtime, and live coaching media uses Daily; both connect
directly from the browser using their existing configuration.

## 4. Supabase settings and migrations

1. Keep the existing Supabase project. Set **Authentication → URL
   Configuration → Site URL** to `https://<pages-project>.pages.dev`.
2. Add these **Redirect URLs**:
   - `https://<pages-project>.pages.dev/**`
   - `http://localhost:4200/**` for local development
   Add a Pages preview pattern only if preview authentication is required.
   There is no OAuth login flow in the current frontend. If an OAuth provider
   is enabled later, its provider callback remains Supabase's
   `https://<project-ref>.supabase.co/auth/v1/callback`; add any required
   frontend return URLs to Supabase's allow-list.
3. The current sign-up flow expects Supabase to return an active session and
   then creates the profile from the browser. Do not turn on email confirmation
   without first changing that flow to handle confirmation and trusted profile
   creation; otherwise new sign-ups can fail. The existing public Supabase anon
   key in the frontend is intended to be public and must remain protected by
   Supabase RLS. Only the service-role key belongs in Render.
4. In the existing Supabase project, apply any pending migrations from the FE
   repository in timestamp order. The deployment-related migrations are:
   - `supabase/migrations/20261223010000_r2_video_uploads.sql`
   - `supabase/migrations/20261223020000_gameplay_r2_uploads.sql`
   - `supabase/migrations/20261223030000_replay_jobs.sql`
   Use the Supabase SQL Editor or `supabase db push` from the linked FE
   repository. These migrations store upload/job metadata; they do not move
   existing objects.

## 5. Private R2 bucket

1. Keep `vodly-videos` private. Do not enable public `r2.dev` access or a public
   bucket/domain.
2. In **R2 Object Storage → vodly-videos → Settings → CORS Policy**, apply
   `D:\VOD-Project-BE\r2-cors.json` after replacing the Pages placeholder.
   Keep the exact origin, `GET`, `HEAD`, and `PUT` methods, the listed range and
   `x-amz-*` headers, and exposed `ETag`/range headers. Keep localhost only for
   local development.
3. Browser uploads use signed multipart URLs directly to R2. Authorized
   playback also goes directly to R2 through expiring signed URLs. Render
   handles metadata and authorization, not large video bytes. The Live Watch
   file attachment now uses this same R2 path and preserves the existing
   supported video types.
4. Apply the `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`
   values only to Render. Existing per-file limits remain unchanged. There is
   **no aggregate storage quota or aggregate cost protection** in the current
   application; do not delete recordings automatically. R2 storage and
   operations can incur charges beyond included allowances.

## 6. Gaming PC replay worker

1. Pull the reviewed backend changes on the Windows gaming PC. From the backend
   repository root, copy the example to the ignored local config:
   `Copy-Item .\replay_worker\worker.example.json .\replay_worker\worker.local.json`
2. Edit `worker.local.json`:
   - `backend_url`: `https://<service>.onrender.com` (no `/api`)
   - `worker_token`: exactly the same secret as Render's
     `REPLAY_WORKER_TOKEN`
   - Preserve the PC's League install path and stable local `work_directory`.
   `worker.local.json`, recordings, and local logs are ignored by Git. Never
   commit the real worker token.
3. Start the existing worker using
   `replay_worker\START_REPLAY_WORKER.bat`. League launching, replay capture,
   and FFmpeg remain exclusively on that PC. The worker's production job flow
   submits champion/player choices to the website; it does not use the
   standalone camera tool's console prompt.
4. The worker retries transient backend failures a bounded number of times
   with backoff. Replay/job metadata and leases live in Supabase; the MP4 stays
   on the PC until R2 confirms upload. A completed MP4 left by a crash is
   validated and reused rather than recording the replay again. If a lease
   expires, the job is interrupted and must be retried from the website; it is
   not marked ready until the backend finalization succeeds.

## 7. Free-tier behavior and remaining blockers

- Render Free can sleep after inactivity and can restart; the first request can
  wait about a minute. The UI shows connecting/unavailable status for backend
  requests. No artificial frontend keep-alive traffic is added. The gaming
  worker's normal queue polling backs off from 5 to 60 seconds while idle. It
  is real work traffic, not a keep-alive, and can keep the service awake while
  the worker PC is online.
- Render Free provides 0.1 CPU and 512 MB RAM, 750 instance hours per workspace
  per calendar month, and an ephemeral filesystem. Render explicitly advises
  against using Free instances for production. An always-online worker can
  keep this service running for most of those hours, leaving little room for
  other services; Render may also suspend a Free service for unusually high
  outbound traffic to external APIs/storage. Exceeding included bandwidth can
  bill or suspend services depending on account/payment settings. See
  [Render Free limitations](https://render.com/docs/free) and
  [compute plans](https://render.com/docs/compute-plans). This is a material
  reliability and cost blocker for an unconditional zero-budget production
  guarantee.
- The new
  primary gameplay and replay paths keep large media in R2; Supabase retains
  session, invitation, and replay-job state. Temporary files on Render are not
  durable. The legacy `/api/sessions/<id>/upload/complete` path still assembles
  old chunked video uploads into a temporary file and reads the whole file into
  memory. The current frontend no longer uses that path for gameplay video;
  do not point an older frontend or large-video upload at it.
- Render does not run the schedule in the backend repository's `vercel.json`.
  The existing paused-session and abandoned-multipart cleanup therefore has no
  automatic scheduler on this target yet. `CRON_SECRET` is now mandatory for
  `/api/cron/expire-paused-sessions`, but a no-cost scheduler compatible with
  the existing Supabase plan must still be selected and configured. No extra
  scheduler or paid resource is created here.
- The application has no aggregate R2 storage cap. Review account usage and
  billing separately; Free hosting/storage allowances are not a guarantee of
  zero charges.
- The frontend currently uses Angular 20.3. The selected Node version is
  compatible with it, but Angular 20.3 is out of upstream support; plan an
  Angular upgrade before treating this as a maintained production deployment.
