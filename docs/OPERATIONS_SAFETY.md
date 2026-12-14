# Albayan operations safety

This guide configures the protections shown in **Daily Control Center**. The
application never sends these secrets to the browser.

## 1. Encrypted daily PostgreSQL backups

Generate one permanent 32-byte encryption key on your own computer:

```powershell
.\.venv\Scripts\python.exe -c "import base64,secrets; print(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip('='))"
```

Save that value in a password manager. Losing it means encrypted backups cannot
be restored. In Jelastic, open **Application Servers > Variables** and add:

```text
ALBAYAN_BACKUP_ENABLED=true
ALBAYAN_BACKUP_KEY=<the generated key>
ALBAYAN_BACKUP_DIR=/var/lib/albayan/backups
ALBAYAN_BACKUP_INTERVAL_HOURS=24
ALBAYAN_BACKUP_RETENTION_DAYS=30
```

Keep ALBAYAN_BACKUP_DIR inside /var/lib/albayan. The image declares that
folder as a volume, so Jelastic keeps it when you press Redeploy; a folder
anywhere else is wiped with the container. In Jelastic you can see it under
the container's Volumes tab.

After applying the variables, Redeploy or Restart the application container.
The container log then prints a line starting with "[albayan] boot:" - it must
say backup_key=ok. backup_key=INVALID means the variable is set but is not a
URL-safe base64 32-byte key (make one again with the command above);
backup_key=MISSING means the variable is not set. Use **Control Center >
Create encrypted backup now** once to verify the setup (this button allows 6
runs per hour per admin).

How cleaning works: files older than ALBAYAN_BACKUP_RETENTION_DAYS are
deleted before each new backup, but the newest three files are always kept,
even if they are old. A backup more than two intervals late shows up as a
task in Control Center.

When a scheduled backup fails, the next try waits 15 minutes, then 30, 60 and
so on, never longer than ALBAYAN_BACKUP_INTERVAL_HOURS; one success resets
this. **Create encrypted backup now** never waits. A scheduled backup that
finds another backup still running is not a failure: no error, no alert, no
wait. The running backup records its own result.

## 2. Private off-site backup copy

Use a private S3-compatible bucket with versioning and object retention enabled.
Give its access key permission only to write/read that one backup bucket. Add:

```text
ALBAYAN_BACKUP_S3_BUCKET=<private bucket name>
ALBAYAN_BACKUP_S3_ENDPOINT_URL=<provider endpoint, blank only for AWS S3>
ALBAYAN_BACKUP_S3_REGION=<bucket region>
ALBAYAN_BACKUP_S3_ACCESS_KEY=<restricted access key>
ALBAYAN_BACKUP_S3_SECRET_KEY=<restricted secret>
ALBAYAN_BACKUP_S3_PREFIX=albayan-production
```

The Control Center reports whether the off-site copy succeeded. Never put these
values into chat, Git, frontend JavaScript, or screenshots.

## 3. Restore drill (does not overwrite production)

Copy one encrypted backup to a temporary maintenance machine with the same
`ALBAYAN_BACKUP_KEY`, then run:

```powershell
.\.venv\Scripts\python.exe scripts\restore-encrypted-backup.py albayan.backup.aesgcm restored.dump
```

For PostgreSQL, validate the output with `pg_restore --list restored.dump` and
restore it only into a new empty test database. The helper never touches the
live database.

## 4. Meta instant webhook

Generate a long random verify token and add it only in Jelastic:

```text
ALBAYAN_META_WEBHOOK_VERIFY_TOKEN=<your random verify token>
```

In the Meta app, set the callback URL to:

```text
https://albayanhub.com/api/meta-ads/webhook
```

Use the same verify token in Meta. Subscribe the app to the advertising-account
changes available to your app. The signed webhook is only a wake-up signal;
Albayan still reads the authoritative ad from Meta. Safe polling stays active as
a fallback.

## 5. Operations alerts

Create a private incoming webhook in the business alert channel and add:

```text
ALBAYAN_ALERT_WEBHOOK_URL=<private incoming webhook URL>
ALBAYAN_ALERT_COOLDOWN_SECONDS=1800
ALBAYAN_ALERT_MIN_REQUESTS=50
ALBAYAN_ALERT_ERROR_RATE=0.05
ALBAYAN_ALERT_P95_MS=3000
ALBAYAN_ALERT_WINDOW_SECONDS=900
```

Alerts cover failed backups, failed off-site copies, high server error rate, and
slow server responses. The cooldown prevents repeated alert spam.

The error-rate and slow-response alerts judge only the requests of the last
ALBAYAN_ALERT_WINDOW_SECONDS (15 minutes; at most the latest 1000 requests,
health checks not counted), and only when at least ALBAYAN_ALERT_MIN_REQUESTS
of them arrived. A value above 1000 counts as 1000 (the log says so once). An
incident that is over stops alerting within one window, even at night.

### Office alerts

The server also checks the office's own records and lists what needs a person
on the **Alerts** screen (`server/office_alerts.py`, routes `/api/office-alerts`).
It only reads receipts, ads and the audit log; it never changes them. No new
environment variable is needed.

| Alert | When | Who sees it |
|---|---|---|
| Delivery stuck | a delivery "In Progress" for more than 48 hours (the same finder as the Deliveries screen's stuck check) | Admin; staff with `deliveries.assign` |
| Ad ending | an Active ad that ends today or tomorrow (business calendar; an ad Meta still delivers with no end time is not "ending") | Admin; staff with `ads.view` |
| Old unpaid receipt | per customer, the oldest receipt that is still an unpaid debt (one the company covered in full is not) and older than 30 days | Admin; staff with `receipts.view` and `customers.viewBalance` |
| Large refund | a Full or Partial ad refund of $100 or more, made after the feature's first check | Admin only |
| Receipt turned back to unpaid | every "unsettle" in the audit log after the feature's first check | Admin only |

The Delivery role sees none of them. The numbers above are the defaults; an
Admin changes them, switches a kind off, or switches the whole check off on the
Alerts screen. The settings live in the database (record type
`officeAlertState`), not in the environment.

How it runs:

- The operations worker calls the check every 5 minutes; a check really runs
  every `checkEveryMinutes` (15 by default, 5 at the least). With two server
  processes only one runs it: the check is claimed in the database first. A
  failure prints `[albayan] Office alerts check failed: <Type>` (or names the
  one kind that failed) and the next turn tries again; the backups and the
  server alerts above do not depend on it.
- The first check on an existing database lists what is true NOW (stuck
  deliveries, ads ending, customers with an old unpaid receipt). It does not
  list history: refunds and unsettles from before the first check never alert.
- The first check of a server process reads every receipt and ad once (without
  their photos, in pages) and again once a day; the checks in between read only
  the rows that changed.
- An alert leaves the open list when someone acknowledges it, or by itself when
  it is over (the delivery finished, the ad ended or was extended, the receipt
  was paid or the company covered it in full). Alert rows hold record ids and
  numbers only, never a name, a phone number or an e-mail.

The alert channel: by default NOTHING is sent outside the app. When an Admin
switches "Send to the alert channel" on and `ALBAYAN_ALERT_WEBHOOK_URL` is set,
each check that found new alerts sends ONE short message: how many of each
kind, and up to five references (receipt numbers or record ids). It never holds
a name, a phone number or an e-mail. An alert is marked as sent only when the
webhook accepted the message; a refused message is sent again at the next
check, and an alert older than a day is never sent late.

There is no "ad nearly out of budget" alert. The only budget figure the server
stores for a Meta ad (`metaTotalRemainingBudgetMinor`) is the ad set's or
campaign's budget minus THIS ad's spend: it is exact only when the ad is the
one ad under that budget, an estimate for daily budgets, and for a lifetime
budget Meta spends it up to the end date, where "Ad ending" already alerts.
An alert built on it would stay silent for shared budgets, so it was left out.

## 6. Monthly financial close

At the start of each month, open **Daily Control Center**, select the previous
month, and click **Check month**. Fix the listed problems, then click **Close
month**. Closed receipts, ads, and dollar purchases cannot be edited or deleted.
An Admin can unlock a month only by writing a reason; the action is recorded in
the audit log. Close it again after the correction.

## 7. Lock the server to Cloudflare (origin secret)

Cloudflare sits in front of albayanhub.com. Without this step, anyone who
discovers the Jelastic load-balancer hostname can call the server directly,
skipping Cloudflare's protections and inventing visitor addresses for the
login limits.

Do the steps IN THIS ORDER. If you set the variable before the Cloudflare
rule exists, every page answers "Forbidden" until the rule is added.

1. Make one long random value on your computer and save it in a password
   manager:

   .\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_urlsafe(32))"

2. In Cloudflare: open the albayanhub.com zone > Rules > Transform Rules >
   Modify Request Header > Create rule.
   - Name: Albayan origin secret
   - When: Hostname equals albayanhub.com (add www.albayanhub.com if used)
   - Then: Set static header  X-Albayan-Origin  =  <the value from step 1>
   - Deploy the rule.

3. In Jelastic: Application Servers > Variables, add
   ALBAYAN_ORIGIN_SECRET=<the same value>
   then press Redeploy (or Restart) on the app container.

4. Check: https://albayanhub.com/api/health/ready must still open. A direct
   call to the Jelastic hostname (not through Cloudflare) must now answer 403.

Notes
- These paths stay open without the header on purpose: /api/health,
  /api/health/live, /api/health/ready, /privacy, /delete-account and the
  /.well-known app-link files (Google and Apple crawlers cannot send it).
- To change the secret without downtime: set BOTH values comma-separated
  (ALBAYAN_ORIGIN_SECRET=old,new), redeploy, switch the Cloudflare rule to the
  new value, then remove the old one and redeploy again.
- The phone apps are not affected; they also go through Cloudflare.
- After this is set, the server believes Cloudflare's visitor address only on
  requests that carry the secret, so the login limits cannot be fooled from
  the load-balancer side.

## 8. Health-check addresses

- Uptime monitors, Jelastic health checks and any "is it alive" probe must use
  https://albayanhub.com/api/health/live
  It answers without touching the database, so a busy server is not restarted
  by mistake.
- After a deploy, or when you want to know WHICH release is running, open
  https://albayanhub.com/api/health/ready
  It checks the database and shows `release`, `dialect` and metrics. Do not
  point an automatic monitor at it.
