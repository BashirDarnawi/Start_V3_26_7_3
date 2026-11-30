# Deploy (Libyan Spider + PostgreSQL)

> **Which deployment is real?** Production is the Docker image
> `bashird/albayan` running on Libyan Spider Jelastic (JPaaS Docker), behind
> Cloudflare, with a separate PostgreSQL node. You publish with
> `npm run release:image:push` and then press Redeploy in Jelastic - see
> `docs/RELEASE_AND_SAFETY.md`. Variables live in Jelastic under
> Application Servers > Variables; `albayan.env.example` lists them.
> The Caddy/systemd files here are for self-hosting on a plain Linux server
> and are NOT used in production. The AWS document is historical.

This folder contains **example** deployment files for self-hosting Albayan on a plain Linux server.

Files:
- `Caddyfile.example` — HTTPS reverse proxy → `127.0.0.1:8000` (it drops a
  visitor-sent `CF-Connecting-IP`; see `ALBAYAN_TRUST_PROXY_HEADERS` in the env example)
- `albayan.env.example` — environment variables (DATABASE_URL, cookie secure, etc.)
- `albayan.service` — systemd unit (reads env file, runs uvicorn)

## Meta Ads read-only synchronization

Albayan can link one local ad to one real Meta ad and automatically read its
live status, name, campaign, ad set, budget, dates, spend, reach, impressions,
clicks, and results. It is intentionally **read-only**. It does not publish,
pause, edit, or delete anything in Meta, and it never replaces Albayan's
customer, receipt, debt, exchange rate, local status, photos, or notes.

1. Create or select a Meta app that can access your business ad accounts.
2. Create a long-lived server/system-user access token with read access to the
   required ad accounts (`ads_read`). To show an account's prepaid "available funds" in Meta Insights, Meta also
   requires the system user to have Full control (Manage ad account) on that ad account. Do not use your Facebook password.
3. In the Jelastic container environment, add:

   ```text
   ALBAYAN_META_ACCESS_TOKEN=your-token
   ALBAYAN_META_APP_SECRET=your-app-secret
   ALBAYAN_META_AD_ACCOUNT_IDS=123456789,987654321
   ALBAYAN_META_BACKGROUND_SYNC=true
   ALBAYAN_META_SYNC_INTERVAL_MINUTES=15
   ```

   The account allowlist is strongly recommended. Enter account IDs without
   the `act_` prefix. `ALBAYAN_META_APP_SECRET` enables Meta's app-secret proof
   on every request and should be configured in production.
4. Restart/redeploy the container. Sign in to Albayan as Admin, open **Ads**,
   press **Meta Sync**, and confirm the connection says **Ready**.
5. Press the small **Link** button on an Albayan ad. Choose the ad account and
   real Meta ad, or paste the real numeric Meta ad ID.

Secrets stay in the server environment. Never enter them into the Albayan web
page, Android/iOS app, GitHub source, a screenshot, or a chat. If a token is
ever exposed, revoke it in Meta immediately and create a replacement.

### Connect with Facebook (instead of pasting a key)

An admin can also give Albayan its Meta key with a button: **Ads -> Meta Sync ->
Connect with Facebook**. Facebook asks the admin to sign in and approve; Albayan
then creates a NEW key for a system user ("robot account") that already exists
in your Meta business, checks it, and stores only that key, encrypted, in the
database. The short-lived sign-in key is thrown away. Albayan never creates a
system user and never assigns ad accounts or Pages; you do that in Meta Business
Settings. A stored key wins over `ALBAYAN_META_ACCESS_TOKEN`; **Disconnect**
removes it and Albayan goes back to the hosting key (if one is set). Generating
the new key does not revoke the hosting key.

One-time setup in Meta (owner):

1. Use a **Business** type Meta app (the same app whose secret is in
   `ALBAYAN_META_APP_SECRET`).
2. Add the product **Facebook Login for Business**.
3. Under Facebook Login for Business -> **Configurations**, create a
   configuration with token type **User access token** and these permissions:
   `business_management`, `ads_read`, `ads_management`, `pages_show_list`,
   `pages_read_engagement`, `pages_manage_metadata`, `pages_manage_engagement`,
   `pages_messaging`, `pages_manage_posts`, `instagram_basic`,
   `instagram_manage_comments`, `instagram_manage_messages`,
   `instagram_content_publish`. Copy the configuration id.
4. Under Facebook Login for Business -> **Settings**, add the exact callback URL
   to **Valid OAuth Redirect URIs**:
   `<ALBAYAN_PUBLIC_BASE_URL>/api/meta-ads/connection/callback`
   (for example `https://your-domain/api/meta-ads/connection/callback`; Meta
   Sync shows the exact value with a Copy button). Keep **Strict Mode** and
   **Enforce HTTPS** on.
5. The person who presses Connect needs a role on the Meta app (admin,
   developer or tester), even when the app is live: with Standard Access, Meta
   lets only people who have a role on the app grant these permissions. They
   must also be an admin of the Meta business.
6. In Meta Business Settings, a **system user** must already exist with the ad
   accounts and Pages assigned to it. If several exist, Albayan asks which one
   to use.

Then in the Jelastic environment add (and redeploy):

```text
ALBAYAN_META_APP_ID=your-numeric-app-id
ALBAYAN_META_APP_SECRET=your-app-secret
ALBAYAN_PUBLIC_BASE_URL=https://your-domain
# optional: the configuration id can also be saved in Meta Sync
ALBAYAN_META_LOGIN_CONFIG_ID=your-configuration-id
# optional: a dedicated encryption key (URL-safe base64 of 32 random bytes)
ALBAYAN_META_CONNECTION_KEY=...
```

Without `ALBAYAN_META_CONNECTION_KEY` the encryption key is derived from the app
secret, so resetting the app secret in Meta makes the stored key unreadable:
Albayan then falls back to the hosting key and Meta Sync asks for **Reconnect**.
Albayan cannot ask Meta to cancel a key it cannot read, so after Reconnect (or
Disconnect) the result shows the manual step: remove the system user's keys in
Meta Business Settings.
While connected, the ad accounts ticked in Meta Sync replace
`ALBAYAN_META_AD_ACCOUNT_IDS` (no ticks means no account, never "all"). The
stored key rows are left out of the full backup download and cannot be read or
written through the generic API. Connect needs a normal web browser; the phone
apps show a note instead.

The worker checks linked ads in small batches. Failed requests use increasing
retry delays; a manual **Sync now** remains available. In a deployment with
multiple app containers, run the background worker in only one container by
setting `ALBAYAN_META_BACKGROUND_SYNC=false` on the other replicas.



## Database migrations

Schema changes are managed with Alembic (see `server/MIGRATIONS.md`).
After deploying code that changes the database schema, run the migration
once. On Jelastic: open the app container's Web SSH, then

```
cd /app && alembic upgrade head
```

(on a local Docker Compose stack: `docker compose exec albayan alembic upgrade head`).
New tables are created by the app itself at start; changed columns are not -
that is what the migration does. Back up the database first (Control Center
> Create encrypted backup now). The app intentionally does NOT auto-migrate.

## Safe backups and restores

Production backups are made by the app itself: encrypted, every 24 hours, on
the /var/lib/albayan volume, optionally copied off-site. Set them up with
`docs/OPERATIONS_SAFETY.md` sections 1-3 and check them in Control Center.

The command below is a second tool for a machine that has `pg_dump` and can
reach the database (for example before a migration). It writes a plain,
unencrypted dump, verifies it and deletes dumps older than the retention:

```bash
python -m server.ops_backup backup --output-dir /secure/albayan-backups --retention-days 30
```

Deleting old dumps comes last and never costs the new one. If an old dump cannot
be deleted, the new dump is kept, the printed result lists the problem under
`prune_errors`, and the command exits with 1 so the scheduler reports it. A
failed dump leaves no `.partial` file behind; `.partial` files from earlier runs
are deleted with the old dumps.

Run it every night from the Libyan Spider/Jelastic scheduler. Store the backup
directory outside the application container (mounted storage or encrypted
off-site storage), because a container replacement can erase local files.
PostgreSQL client tools (`pg_dump` and `pg_restore`) must be available where the
command runs. Verify any saved file without changing the database:

```bash
python -m server.ops_backup verify /secure/albayan-backups/albayan-YYYYMMDDTHHMMSSZ.dump
```

Do not restore over the live database while people are using the app. Restore
first into a separate database, check `/api/health/ready`, sign in, and inspect
customers, receipts, ads, delivery balances, and reconciliation. GitHub CI also
performs a real dump-and-restore drill on every change so the restore procedure
cannot silently rot.

## Publishing Docker Hub images

The normal path builds on GitHub's Intel machines (the server needs a
linux/amd64 image; an Apple Silicon Mac would have to translate every build
step and then upload the whole image):

```
npm run release:github
```

It refuses uncommitted changes, pushes the branch, then pushes a
`release-<git-sha>-<time>` tag. That tag starts the GitHub workflow **Publish
verified Docker image** (`.github/workflows/publish-image.yml`).

The tests are not run twice. Every push already runs the CI workflow (every
test suite, the browser flows on three device sizes, the PostgreSQL money
scenarios, the dependency audit, a Docker smoke test). The release workflow
waits for that run of the exact commit and refuses unless every
server-relevant job is green (`scripts/ci-status-for-sha.js`; the phone-app
builds do not count). In parallel it builds the image, starts it and checks it
reports the release name, then pushes two tags: `bashird/albayan:latest` and
the rollback tag `bashird/albayan:<release name>`. Expect a few minutes for a
commit CI already proved, or CI's time plus a few minutes when released right
after a push. A red CI run pushes nothing: fix or re-run the job on GitHub,
then release again. The workflow needs the repository secrets
`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a Docker Hub access token with
Read & Write, never the account password). The "Run workflow" button on that
page builds a branch by hand and moves `latest` only when its option is ticked.

Good to know about the proof:

- Only the branch push run of the exact commit counts. A pull-request run
  tests a merge, not the commit, so it neither proves nor blocks a release.
- Pushing more commits to the branch while a release waits cancels that
  commit's CI run (CI keeps only the newest push). Release the newest commit
  then, or open the cancelled run and click "Re-run all jobs".
- When a release run is red, its red step says what to do; the usual fix is
  the "Re-run failed jobs" button on that run once CI is green. Re-running
  never moves `latest` unless every step is green.
- The dependency audits (`npm audit`, `pip-audit` on the packages inside the
  image) run again at release time, so a commit proved weeks ago cannot be
  released with an advisory published since.

Fallback on your computer (same checks, builds and pushes locally):

```
npm run release:image:push
```

It needs Docker Desktop logged in to Docker Hub with an access token. Use one
path or the other for a release, not both. Jelastic still pulls the image in a
separate manual step either way.
