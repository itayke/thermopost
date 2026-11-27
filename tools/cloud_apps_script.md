# Cloud sink — Google Apps Script Web App

`components/cloud/` POSTs batches of temperature records as JSON to a Google
Apps Script Web App, which appends one row per record to a Sheet. No server to
run and no billing — just a script bound to a Sheet you own.

The device holds the deployment URL and a shared token in NVS, never in the
firmware source, so re-deploying the script does not mean re-flashing anything.

## What a fleet changes

Thermoposts are deployed in groups, one per tank, all writing to the **same
Sheet**. That has one consequence worth understanding before the script
makes sense:

**The dedupe key is `device` + `index`, not `index` alone.** Every post numbers
its own records from zero, so post A's record 41 and post B's record 41 are
different readings that would collide on the first day. And the post's *name*
cannot stand in for the device id either — it is renameable from the config form
by design, and a key that changes when someone fixes a typo is not a key. So:

| field | what it is | changes? |
|---|---|---|
| `device` | the board's MAC as lowercase hex | never |
| `name` | what a human calls this post | any time, from the form |
| `index` | the record's absolute position in *that post's* log | never reused |

`name` is written to every row so the Sheet can be filtered and sorted by tank.
A rename retags the queued backlog too, because records are labelled at upload
rather than at write — which is the behaviour you want: renaming a post should
relabel that post, not leave a seam in the middle of its history.

## Four tabs, and why

`readings` is the history: one row per record, deduped on `device` + `index`.

`posts` is the fleet's **current state**: one row per post, rewritten on every
batch, carrying its name, when it was last heard from, its pack voltage, whether
it is on external power, the longest it means to go between uploads (`gap_s`), and
what its newest record says about the band (`temp`: blank, `high`, `low` or
`fault`), the firmware it runs, the band it alarms on, and whether it was switched off
(`off`). `fw_pin`, `band_min_c` and
`band_max_c` are the columns a person edits; see **5. Firmware updates** and **6. The
alarm band**.

`config` holds the alert settings — recipients and thresholds — as key/value rows,
so they change without touching the script, along with the release and the band the
fleet should use. See **4. Alerts**.

`firmware` lists the releases, one row each, written once by `tools/release.sh`. That tab exists because the alerting question —
"which posts need a visit?" — is a scan of a handful of rows there rather than of
a hundred thousand in `readings`. A conditional-format rule or a time-driven
trigger over `posts` is a few lines; the same thing over the history is not.

It is updated even when every record in the batch was a duplicate. A retried
batch still proves the post is alive and still carries a current voltage, and a
fleet view that went stale because one response was lost would raise exactly the
wrong alarm.

**The battery fields describe the post, not the reading.** They ride in the batch
envelope rather than in each record, so every row of one batch repeats the same
value. That is deliberate on the device side — a record is fixed at 16 bytes so
absolute indices can never shift, and the pack barely moves inside one interval
anyway. Chart the voltage from `posts`, or from one row per batch; row by row it
will look like a step function, because it is one.

`batt_mv` and `batt_pct` are **blank when the post has no usable sense** — no
divider fitted, or an ADC that did not answer. Blank is not zero: a flat pack
reports `0`, and a post that cannot measure itself reports nothing. Alerting on
`batt_pct < 20` must not also fire for every post that never had a battery.

**`ext` is what stops the alert being noise.** A post at 3.6 V and charging is
recovering; a post at 3.6 V and discharging needs a visit. The voltage alone
cannot tell them apart, so a useful rule is `batt_pct < 20 AND ext = FALSE`.

## 1. Create the Sheet + script

1. New Google Sheet — this becomes the log.
2. **Extensions ▸ Apps Script** opens a bound script project.
3. Replace `Code.gs` with the contents of [`Code.gs`](Code.gs) in this folder.
4. Leave `TOKEN` at the device default if you just want it working, or —
   **recommended for real access control** — change it to a long random string
   and set the matching value on every post with `cloud token`. Under 63
   characters (the device's field width).

## 2. Deploy as a Web App

1. **Deploy ▸ New deployment ▸** type **Web app**.
2. **Execute as: Me**, so the script can write your Sheet.
3. **Who has access: Anyone** — the device sends no Google credentials, and the
   `TOKEN` check is what gates writes.
4. Copy the **`/exec` URL** (`https://script.google.com/macros/s/AKfy.../exec`).

Re-deploying after a code change can mint a new `/exec` URL. That is exactly why
the URL lives in NVS rather than in firmware.

## 3. Point a post at it

The config form takes the `/exec` URL and the token: from the setup AP on a fresh
post, or at `http://<name>.local/` once it is on the LAN. The serial console
(`idf.py monitor`, prompt `post>`) does the same:

```
cloud wifi "Brewery 2G" hunter2
cloud url https://script.google.com/macros/s/AKfy.../exec
cloud token PUT-A-LONG-RANDOM-STRING-HERE
cloud status      # link, clock, device id, queue depth; the token is never echoed
cloud sync        # try an upload now instead of waiting for the next record
cloud resync      # re-offer every record still on disk (see below)
```

`cloud status` prints the `device` value this post will write, which is how you
match a row in the Sheet back to a box on a wall.

If you clear or recreate the Sheet, a post will not re-send its history on its
own: it tracks a high-water mark in NVS and only uploads above it. `cloud resync`
rewinds that mark, and the `device`+`index` dedupe means any rows that survived
will not be duplicated.

## 4. Alerts

The script emails the fleet manager when a post needs attention. Two paths feed it:

- **Every upload** checks that post at once: its newest record's place in the band,
  and its battery. A flagged record is uploaded urgently by the post, so an
  excursion reaches the inbox within one upload of happening.
- **A timed check** every few minutes walks the `posts` tab. It is the only way to
  notice a post that has stopped talking — a silent post never calls `doPost` — and
  it is what sends reminders for anything still open.

| alert | opens when | clears when |
|---|---|---|
| above its maximum / below its minimum / sensor fault | the newest record is flagged | the newest record is back in band |
| left its band and came back | an upload holds flagged records but ends in band | — one message, nothing to clear |
| battery low | `batt_pct` below `batt_low_pct` and not on external power | at or above `batt_clear_pct`, or on external power |
| silent | nothing heard for `silent_gaps` × the post's `gap_s`, plus `silent_grace_min`, from a post that is not off | the next upload |
| switched off | an upload says the post is going off | the next upload — never reminded |

**One email when an alert opens, one when it clears**, and a reminder every
`remind_hours` while it stays open. While a post is silent only the silence is
repeated, and while it is off nothing is: its last reading is stale, so its other
alerts stay open but quiet, and its first upload back either reminds or clears them. A post going from above its maximum to below
its minimum is a new alert, not a reminder. The open/closed state lives in the
script's properties rather than the Sheet, so nobody edits it by accident.

**Silence is measured against each post's own cadence.** Every batch carries
`gap_s`, the longest the post means to go between uploads — the longer of its two
upload cadences, or its record interval when both are 0. A fixed threshold would
fire all day on a post set to upload hourly. Posts on firmware too old to send it
fall back to `silent_default_min`.

**A post switched off says so.** On its way down, **Turn Off** sends one last upload
marked `off`. The script ticks the post's `off` cell, emails "switched off" once,
and calls it neither silent nor reminds of anything until it uploads again, which
clears the cell and emails "switched back on". A post with no link at that moment
goes off without saying so, and is called silent as before: nobody can tell off from
dead from out of range. Firmware too old to send `off` is always treated that way.

**Battery alerts ignore posts that cannot measure themselves.** A blank `batt_pct`
is no sense at all, not a flat pack.

To turn alerts on:

1. Paste the current [`Code.gs`](Code.gs) over the old one and **Deploy ▸ Manage deployments ▸
   edit ▸ Version: New version**. Editing the existing deployment keeps the `/exec`
   URL; **New deployment** would mint another, and every post would need it set.
2. In the editor, pick **`installAlerts`** and **Run**. It asks for permission to send
   mail as you, creates the `config` tab, installs the timed check, and sends a test
   email — so delivery is proved now rather than during the first real alarm.
3. Edit `config` to taste. A blank `alert_to` sends to the Sheet's owner.

Run `installAlerts` again after changing `CHECK_EVERY_MIN`; it replaces the old
trigger rather than adding a second.

**Email quota.** A consumer Google account sends about 100 emails a day, a Workspace
account about 1,500. One email per change of state keeps a fleet far under that;
`remind_hours` is the setting that spends it.

## 5. Firmware updates

Every upload says what firmware the post runs (`fw`), and the reply names the release
it should run when that differs. The post decides when it is safe to take it; see the
README's **Releases, and updating a fleet over the air**.

| where | what | who edits it |
|---|---|---|
| `firmware` tab | `version`, `url`, `sha256`, `notes`, one row per release | pasted from `tools/release.sh`, then left alone |
| `config` ▸ `fw_target` | the version every post should run; blank updates nothing | you, to roll out or roll back |
| `posts` ▸ `fw_pin` | this post's version instead of the target; blank follows it | you, for a canary or to hold a post back |
| `posts` ▸ `firmware` | what the post runs now | the post |
| `posts` ▸ `fw_rejected` | a release it rolled back because it never uploaded | the post |

The tab and the `fw_target` row appear by themselves after the new script's first
upload. A post on a dev build (`-dev`), or on firmware too old to say what it runs, is
never sent an offer. A target missing from the `firmware` tab is logged in the
script's executions and offers nothing.

**Use three-part versions** such as `0.2.0`. Sheets keeps those as text, while a
version like `1.10` typed into `fw_target` or `fw_pin` can turn into the number `1.1`.

A typical rollout: pin one post, watch its `firmware` cell change and its uploads keep
arriving, then set `fw_target` and clear the pin. Setting `fw_target` back stops a bad
release; posts that already took it return to the old one the same way.

## 6. The alarm band

The band each post alarms on can be set from the Sheet, for the whole fleet or for
one post. Every reply carries it, and the post applies it through the same setters the
touchscreen uses.

| where | what | who edits it |
|---|---|---|
| `config` ▸ `band_min_c`, `band_max_c` | the band every post alarms on, in °C | you |
| `posts` ▸ `band_min_c`, `band_max_c` | this post's band instead of config's | you, for a post on a different material |
| `posts` ▸ `band` | the band the post alarms on now, wherever it was set | the post |

**Each bound is resolved on its own**: the post's cell if it has one, else config's.
A post with only `band_max_c` set takes its maximum from its row and its minimum from
`config`.

**Blank hands a bound back to the post.** While the Sheet sets a bound, the post's
Temperature page shows it with muted discs that do not respond, and the footer says
the Sheet set it. Clear the cell in both places and the next reply unlocks it, keeping
the value it last had.

**What the post refuses.** A band that is inverted, or narrower than a whole degree,
is refused whole and logged, and the post keeps the band it had. A bound outside the
sensor's range (−40 to 125 °C) is clamped to it. A cell that is not a number changes
nothing, and the script's executions log says which post it was.

The `band` column changes one upload after the band does, because each upload reports
the band in force when it was sent. The email alerts follow the post's own flags, so
they move with the band without any change here.

## 7. The archive

`readings` keeps the last `archive_after_days` (30 by default). Every night the script
moves older rows into one spreadsheet per month, named after this one (`… archive
2026-10`) and kept in the same Drive folder. A month that would come close to Google's
limit of ten million cells per spreadsheet continues in `… archive 2026-10 part 2`.

This keeps the Sheet working: every upload reads the key columns of every row in
`readings`, and a fleet recording each minute would otherwise reach the cell limit in
weeks. Once that happens, appends fail and the emails stop.

To turn it on, paste the script and deploy a new version as in **4. Alerts**, then
pick **`installArchive`** in the editor and **Run**. It asks for access to Drive, where
the archive files go, installs the nightly run, and runs it once now.

- **Rows leave in the order they arrived.** A run moves the leading rows older than
  the cutoff and stops at the first newer one. So a post's late backlog waits until the
  rows ahead of it have aged out too.
- **An archived record is never written back.** The script remembers the highest
  index it has archived for each post, so a `cloud resync` doesn't add old rows to
  `readings` again.
- **Each run moves a limited number of rows**, so the first run on a long history
  finishes over a few nights.
- **The run also trims every tab to its own columns.** It removes only the empty
  columns to the right; a column you added with something in it stays.
- **`archive_after_days` set to `0`** keeps everything in `readings`.

## Notes / gotchas

- **Uploads take turns.** `doPost` holds a script lock for its whole run. Two posts
  uploading at the same moment would otherwise both read the same last row and
  write their batches over each other. A post that waits too long gets `busy`, and
  retries like any other failed upload.
- **Why a token and not auth.** A Web App set to "Anyone" needs no OAuth from a
  device that has no browser, so the shared token is the access control. It is a
  soft gate: it ships in the firmware and crosses the wire in the clear. Rotate
  it by editing `TOKEN`, redeploying, and running `cloud token` on each post.
- **The 302 redirect.** Apps Script answers `/exec` with a 302 to
  `script.googleusercontent.com`, which serves `doPost`'s return value and
  accepts GET only. `doPost` has already run, with the body, on the first hop.
  The firmware follows that redirect **manually, as a GET** — the HTTP client's
  automatic redirect preserves the POST method and gets a 405, which would make
  a write that in fact succeeded look like a failure and be retried.
- **The status code is always 200.** ContentService cannot set one, so the
  device counts a batch as uploaded only when the body contains `"ok":true`. A
  rejected token comes back as a healthy-looking 200; the high-water mark stays
  put and the device retries with backoff.
- **`fault` rows have blank temperatures.** A record whose interval produced no
  valid reading sends `null` for all three temperature fields rather than a
  sentinel, so the cell is genuinely empty and a chart skips it instead of
  plotting -327.68 °C.
- **Dedupe cost grows with the sheet.** Every POST reads the three key columns of
  every row in `readings`, which is what the archive keeps short; see **7. The
  archive**.
- **Quotas.** Apps Script has daily runtime limits and a real cold-start latency
  — the device allows 15 s per request and batches up to 60 records per POST,
  which is an hour of history at the default one-minute cadence.
