# StudyFlow — `lesson-push` Edge Function

This folder contains the Supabase Edge Function source for the Web Push lesson scheduler.

## Install in the local repository

Copy this folder into the existing Supabase project so the resulting paths are:

```text
supabase/
  functions/
    lesson-push/
      index.ts
      generate-vapid-keys.mjs
      README.md
```

Do not replace the repository's existing `supabase/config.toml`. Add this section to it if it is not already present:

```toml
[functions.lesson-push]
verify_jwt = false
```

The function uses `withSupabase({ auth: "secret" })`. The Edge Functions gateway JWT check is disabled for this function, but the wrapper validates the server-only Supabase secret key supplied in the `apikey` header. The later Cron job will read that key from Supabase Vault; it must never be embedded in `index.html`, `sw.js`, Git, or any other client-side file.

## Generate VAPID keys (one time)

The earlier Node-only `web-push` dependency has been replaced with `@negrel/webpush`, which is designed for Deno/Web Crypto and works in Supabase Edge Functions. Do not deploy the old version that imports `npm:web-push`.

From the project root, run:

```bash
node supabase/functions/lesson-push/generate-vapid-keys.mjs
```

The script prints two lines:

- `VAPID_KEYS_JSON=...` — copy the entire value after `=` into the Supabase Secret named `VAPID_KEYS_JSON`.
- `VAPID_PUBLIC_KEY=...` — copy the value after `=`. This public key will be used later in the browser-side subscription code; it is not a private key.

Keep the terminal output private because `VAPID_KEYS_JSON` contains the private signing key. Never paste it into chat, GitHub, `index.html`, or `sw.js`. Generate these keys only once for this app and keep them stable; replacing them later requires users to subscribe again.

## Required Edge Function secrets

Set these in Supabase Dashboard → Edge Functions → Secrets:

- `VAPID_KEYS_JSON` — the full JSON object printed by the helper, containing `publicKey` and `privateKey` JWK values.
- `VAPID_SUBJECT` — a real contact value, either `mailto:your-real-contact@example.com` or an HTTPS URL you control. Do not copy the example literally.

`withSupabase` supplies the admin Supabase client as `ctx.supabaseAdmin`; the function does not read a service-role key from source code.

## Behavior

- Reads `user_data.payload.ep_sched`, where `ep_sched` is the JSON string saved by the current StudyFlow app.
- Honors the existing `ep_notif` and `ep_lesson_notif` settings, so a stale subscription cannot override the user's toggles.
- Accepts the app's saved lesson format: `предмет (08.30-09.15)` (also accepts `:` and hyphen/en dash/em dash separators).
- Uses each push subscription's IANA timezone and local weekday/date.
- Checks thresholds 30, 15, 5 and 2 minutes before lesson start and lesson end.
- Allows up to 3 minutes of lateness (never sends before the requested threshold) to tolerate a delayed Cron invocation.
- Uses `push_delivery_log` unique keys and short leases to avoid concurrent duplicate sends, with up to 3 attempts during the due window.
- Deletes subscriptions whose push service returns HTTP 404 or 410.
- Supports `{ "dry_run": true }` to inspect due-event counts without sending or writing delivery-log rows.

## Important

This function does not create browser subscriptions or modify `index.html` or `sw.js`; those are separate steps. Do not deploy or configure Cron until the browser-side subscription flow and service-worker push handler are added and checked.
