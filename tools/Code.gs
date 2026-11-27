// Thermopost's Sheet script: paste it over Code.gs under the Sheet's Extensions ▸ Apps
// Script. Setup is in SHEET_SETUP.md, the details in tools/cloud_apps_script.md.
// Bound to the destination Sheet. Appends one row per posted record, keeps one row
// per post in `posts`, and emails the fleet manager when a post needs attention.

// The firmware's built-in default, so a fresh post syncs with only the /exec URL set.
// Recommended: replace it with your own long random string (<= 63 chars) and match it
// on each post with `cloud token` or the post's setup page.
const TOKEN = 'Thermopost (c) 2026 Itay Keren';   // must match `cloud token`
const SHEET = 'readings';

// Column order. `device` + `index` together are the dedupe key: a batch retried
// after its response was lost (the device only advances its high-water mark on a
// confirmed ok) must not write the same reading twice.
const HEADERS = [
  'device', 'name', 'index', 'epoch', 'datetime', 'uptime_s',
  'mean_c', 'min_c', 'max_c', 'high', 'low', 'fault', 'v',
  // Appended, never inserted: the dedupe read below addresses columns 1-3 by
  // number, and an existing Sheet's rows would all shift under their headers.
  'batt_mv', 'batt_pct', 'ext',
];

// One row per post, overwritten every batch — the fleet's current state, which is
// what you actually alert on. Scanning 100k reading rows to find each post's latest
// battery is the query you do not want to write.
const STATUS = 'posts';
const STATUS_HEADERS = [
  'device', 'name', 'last_seen', 'batt_mv', 'batt_pct', 'ext', 'last_index',
  // Appended, like the readings columns, so an existing tab keeps its layout.
  'gap_s', 'temp',
  // What the post runs, a release it rolled back, and the release it is pinned to:
  // the one column here a person edits, kept across every rewrite of the row.
  'firmware', 'fw_rejected', 'fw_pin',
  // The band the post alarms on, and this post's own band instead of config's: the two
  // columns after it are edited by a person and kept like fw_pin.
  'band', 'band_min_c', 'band_max_c',
  // TRUE while the post is switched off: its last batch said so, and silence is expected.
  'off',
];
const PIN_COL = STATUS_HEADERS.indexOf('fw_pin');
const BAND_MIN_COL = STATUS_HEADERS.indexOf('band_min_c');
const BAND_MAX_COL = STATUS_HEADERS.indexOf('band_max_c');
const OFF_COL = STATUS_HEADERS.indexOf('off');

// One row per release, written by tools/release.sh and never edited. `fw_target` in
// config, or a post's `fw_pin`, names one of these by version.
const FIRMWARE = 'firmware';
const FIRMWARE_HEADERS = ['version', 'url', 'sha256', 'notes'];

// What the fleet manager tunes, in the `config` tab. Created with these defaults on
// first use; a key added by a later version of this script is appended on its own.
const CONFIG = 'config';
const CONFIG_DEFAULTS = [
  ['alert_to', '', 'comma-separated addresses; blank sends to the Sheet owner'],
  ['batt_low_pct', 20, 'alert when the pack is below this and not on external power'],
  ['batt_clear_pct', 25, 'clear only at or above this, so a pack on the line does not flap'],
  ['silent_gaps', 2, 'a post is silent after this many of its own upload gaps...'],
  ['silent_grace_min', 10, '...plus this margin'],
  ['silent_default_min', 60, 'the silence threshold for a post that does not send its gap'],
  ['remind_hours', 6, 'repeat an alert that is still open this often; 0 never repeats'],
  ['fw_target', '', 'the release every post should run, a version from the firmware tab; blank updates nothing'],
  ['band_min_c', '', 'every post alarms below this, in °C, unless its posts row says otherwise; blank leaves it to the post'],
  ['band_max_c', '', 'every post alarms above this, in °C, unless its posts row says otherwise; blank leaves it to the post'],
  ['archive_after_days', 30, 'readings older than this move nightly to a spreadsheet per month beside this one; 0 keeps them all here'],
];
const CONFIG_HEADERS = ['key', 'value', 'meaning'];

// How often the fleet check runs. One of 1, 5, 10, 15 or 30 (Apps Script's choice).
const CHECK_EVERY_MIN = 5;
// How long a request waits for another to finish. Under the device's 15 s request
// timeout, so a lost race comes back as a retry rather than a hang.
const LOCK_WAIT_MS = 10000;
const MS_PER_MIN = 60 * 1000;
const MS_PER_HOUR = 60 * MS_PER_MIN;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const SEC_PER_MIN = 60;
const SUBJECT_PREFIX = '[Thermopost] ';
// Presentation only, the stored value is the full timestamp. Set on the whole column:
// a Date written by setValues() can land shown as a bare date, hiding the time of day.
const DATETIME_FORMAT = 'yyyy-mm-dd hh:mm:ss';
const STATE_PREFIX = 'alert:';

// The archive: the hour it runs, in the script's time zone, and how many rows one run
// moves, so a first run on a long history stays inside Apps Script's time limit.
const ARCHIVE_HOUR = 3;
const ARCHIVE_ROWS_PER_RUN = 50000;
// Google's limit on cells in one spreadsheet. An archive file starts a new part before
// it, with room to spare.
const SHEETS_CELL_LIMIT = 10000000;
const ARCHIVE_FILL = 0.9;
const ARCHIVE_MAX_ROWS = Math.floor(SHEETS_CELL_LIMIT * ARCHIVE_FILL / HEADERS.length);
// The highest index archived per post, so a resent record is not written back here.
const ARCHIVED_PREFIX = 'archived:';
const EPOCH_COL = HEADERS.indexOf('epoch');
const INDEX_COL = HEADERS.indexOf('index');

const TEMP_WORDS = { high: 'above its maximum', low: 'below its minimum', fault: 'sensor fault' };

function doPost(e) {
  // One request at a time. Two posts uploading together would otherwise both read
  // the same last row and write their batches over each other.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return json_({ ok: false, error: 'busy' });
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.token !== TOKEN) {
      return json_({ ok: false, error: 'bad token' });
    }
    const device = String(body.device || '');
    const name = String(body.name || '');
    if (!device) {
      return json_({ ok: false, error: 'missing device id' });
    }

    // Envelope-level, so they describe the POST rather than any reading in it: the
    // pack barely moves in a minute, and a record is nailed to 16 bytes on the
    // device precisely so absolute indices never shift. null means the post has no
    // usable sense — no divider, or an ADC that did not answer — which is a
    // different thing from a flat pack, and blank keeps it that way in the Sheet.
    const battMv = blankIfNull_(body.batt_mv);
    const battPct = blankIfNull_(body.batt_pct);
    const ext = body.ext === true;
    // The longest the post means to go between uploads. Blank from older firmware.
    const gapS = blankIfNull_(body.gap_s);
    // What it runs, and a release it rolled back. Blank from firmware that cannot update.
    const firmware = blankIfNull_(body.fw);
    const fwRejected = blankIfNull_(body.fw_rejected);
    // The band the post alarms on, wherever it was set. Blank from older firmware.
    const band = bandText_(body.band);
    // Sent by Turn Off on its way down; absent from every other batch.
    const off = body.off === true;
    const records = body.records || [];

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let sh = ss.getSheetByName(SHEET);
    if (!sh) {
      sh = newTab_(ss, SHEET, HEADERS);
    } else if (sh.getLastColumn() < HEADERS.length) {
      // A Sheet created before the battery columns existed. Widening the header row
      // is the whole migration — old rows simply have those cells blank, which is
      // the honest reading of "this post never reported it".
      widen_(sh, HEADERS);
    }

    // Existing device+index pairs, for an idempotent write. Only the two key
    // columns are read, not the whole sheet.
    const lastRow = sh.getLastRow();
    const seen = {};
    // Anything at or below this has been archived, and a resent copy stays out.
    const archived = Number(PropertiesService.getScriptProperties()
        .getProperty(ARCHIVED_PREFIX + device) || -1);
    if (lastRow > 1) {
      const keys = sh.getRange(2, 1, lastRow - 1, 3).getValues();
      for (let i = 0; i < keys.length; i++) {
        seen[keys[i][0] + '#' + keys[i][2]] = true;
      }
    }

    // Built as one array and written with a single setValues(). appendRow() in a
    // loop costs a round trip per row, which at 60 records a batch is the
    // difference between a second and a minute.
    const rows = [];
    records.forEach(function (r) {
      const k = device + '#' + r.index;
      if (seen[k] || r.index <= archived) return;
      seen[k] = true;
      // A real Date, not a string, so it sorts and charts natively; the sheet
      // renders it in its own timezone. Blank when the record predates the first
      // SNTP sync — blank rather than 1970, with uptime_s as the ordering
      // fallback. `epoch` stays the unambiguous UTC source of truth.
      const dt = r.epoch ? new Date(r.epoch * 1000) : '';
      rows.push([
        device, name, r.index, r.epoch || '', dt, r.up,
        r.c, r.min, r.max, r.high, r.low, r.fault, r.v,
        // Repeated on every row of the batch, because that is what the envelope
        // means: the post's state when it sent them, not a per-reading measurement.
        // Chart it from the Posts tab, or from one row per batch, not row by row.
        battMv, battPct, ext,
      ]);
    });

    if (rows.length) {
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);
      showTimes_(sh, HEADERS.indexOf('datetime') + 1);
    }

    // Done even when every record was a duplicate: a retried batch still proves the
    // post is alive and still carries a current voltage, and a fleet view that went
    // stale because a response was lost would raise exactly the wrong alarm.
    const batch = summarize_(records);
    const post = upsertStatus_(ss, device, name, battMv, battPct, ext, gapS, batch,
                               firmware, fwRejected, band, off);
    const cfg = config_(ss);

    // This post's alerts now, while its batch is in hand. Silence is the timed
    // check's job, since a silent post is exactly the one that never calls this.
    try {
      checkPost_(cfg, post, batch, new Date());
    } catch (alertErr) {
      // A failed email (quota, a bad address) must never cost the post its upload.
      console.error('alert check failed: ' + alertErr);
    }

    // The release this post should move to, if any. A mistake in the firmware tab must
    // not cost the post its upload either.
    const reply = { ok: true, written: rows.length };
    try {
      const fw = firmwareFor_(ss, cfg, post);
      if (fw) reply.fw = fw;
    } catch (fwErr) {
      console.error('firmware check failed: ' + fwErr);
    }
    // The band, sent on every reply so a cleared cell hands a bound back to the post.
    const b = bandFor_(cfg, post);
    if (b) reply.band = b;
    return json_(reply);
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// Every post, on a timer: the only way to notice one that has stopped talking, and
// what repeats an alert that is still open. Installed by installAlerts().
function checkFleet() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return;  // the next run picks it up
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = ss.getSheetByName(STATUS);
    if (!sh || sh.getLastRow() < 2) return;
    const cfg = config_(ss);
    const now = new Date();
    const rows = sh.getRange(2, 1, sh.getLastRow() - 1, STATUS_HEADERS.length).getValues();
    rows.forEach(function (row) {
      if (row[0]) checkPost_(cfg, post_(row), null, now);
    });
  } finally {
    lock.releaseLock();
  }
}

// Run once from the editor: creates the config tab, grants the mail permission,
// installs the timed check, and sends a test message so delivery is proved now
// rather than during the first real alert.
function installAlerts() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const cfg = config_(ss);
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkFleet') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkFleet').timeBased().everyMinutes(CHECK_EVERY_MIN).create();
  send_(cfg, 'alerts are on',
        'The fleet is checked every ' + CHECK_EVERY_MIN + ' minutes. Thresholds and ' +
        'recipients are in the "' + CONFIG + '" tab.');
}

// Run once from the editor: installs the nightly archive and runs it now. It asks for
// Drive access, because the archive files go beside this spreadsheet.
function installArchive() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'archiveReadings') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('archiveReadings').timeBased().everyDays(1).atHour(ARCHIVE_HOUR).create();
  archiveReadings();
}

// --- The archive --------------------------------------------------------------

// Nightly: moves readings older than archive_after_days into one spreadsheet per month,
// beside this one in Drive, so the readings tab stays quick to dedupe against and far
// from the cell limit. Also trims every tab to its own columns.
function archiveReadings() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) return;  // the next night picks it up
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const cfg = config_(ss);
    [[SHEET, HEADERS], [STATUS, STATUS_HEADERS], [CONFIG, CONFIG_HEADERS],
     [FIRMWARE, FIRMWARE_HEADERS]].forEach(function (t) {
      const tab = ss.getSheetByName(t[0]);
      if (tab) trimColumns_(tab, t[1].length);
    });
    const days = Number(cfg.archive_after_days);
    const sh = ss.getSheetByName(SHEET);
    if (!(days > 0) || !sh || sh.getLastRow() < 2) return;

    // The leading run of rows older than the cutoff. Rows arrive in upload order, so a
    // late backlog waits for the rows ahead of it rather than splitting the tab, and a
    // row from before its post had the time goes with the rows around it.
    const cutoffS = (Date.now() - days * MS_PER_DAY) / 1000;
    const count = Math.min(sh.getLastRow() - 1, ARCHIVE_ROWS_PER_RUN);
    const epochs = sh.getRange(2, EPOCH_COL + 1, count, 1).getValues();
    let n = 0;
    while (n < epochs.length && (epochs[n][0] === '' || epochs[n][0] < cutoffS)) n++;
    if (!n) return;
    const rows = sh.getRange(2, 1, n, HEADERS.length).getValues();

    // By month of the reading; a row without a time takes the month of the row before
    // it, or of the first row with one.
    const monthOf = function (r) {
      return Utilities.formatDate(new Date(r[EPOCH_COL] * 1000), cfg.tz, 'yyyy-MM');
    };
    const months = {};
    const highest = {};
    const firstDated = rows.find(function (r) { return r[EPOCH_COL] !== ''; });
    let month = firstDated ? monthOf(firstDated) : Utilities.formatDate(new Date(), cfg.tz, 'yyyy-MM');
    rows.forEach(function (r) {
      if (r[EPOCH_COL] !== '') month = monthOf(r);
      (months[month] = months[month] || []).push(r);
      highest[r[0]] = Math.max(highest[r[0]] === undefined ? -1 : highest[r[0]], r[INDEX_COL]);
    });
    const folder = folder_(ss);
    Object.keys(months).forEach(function (m) {
      appendArchive_(folder, ss.getName() + ' archive ' + m, months[m]);
    });

    // Written before the rows go, so a run cut short leaves a duplicate, never a gap.
    const props = PropertiesService.getScriptProperties();
    Object.keys(highest).forEach(function (device) {
      const prev = Number(props.getProperty(ARCHIVED_PREFIX + device) || -1);
      props.setProperty(ARCHIVED_PREFIX + device, String(Math.max(prev, highest[device])));
    });
    sh.deleteRows(2, n);
    console.log('archived ' + n + ' readings');
  } finally {
    lock.releaseLock();
  }
}

// Append rows to a month's archive, starting another part when one fills.
function appendArchive_(folder, name, rows) {
  let i = 0;
  for (let part = 1; i < rows.length; part++) {
    const sh = archiveTab_(folder, part > 1 ? name + ' part ' + part : name);
    const room = ARCHIVE_MAX_ROWS - (sh.getLastRow() - 1);
    if (room <= 0) continue;
    const chunk = rows.slice(i, i + room);
    sh.getRange(sh.getLastRow() + 1, 1, chunk.length, HEADERS.length).setValues(chunk);
    showTimes_(sh, HEADERS.indexOf('datetime') + 1);
    i += chunk.length;
  }
}

// The readings tab of the archive file with this name, created beside this spreadsheet.
function archiveTab_(folder, name) {
  const files = folder.getFilesByName(name);
  if (files.hasNext()) {
    const sh = SpreadsheetApp.open(files.next()).getSheets()[0];
    if (sh.getLastColumn() < HEADERS.length) widen_(sh, HEADERS);
    return sh;
  }
  const file = SpreadsheetApp.create(name);
  DriveApp.getFileById(file.getId()).moveTo(folder);
  const sh = file.getSheets()[0];
  sh.setName(SHEET);
  sh.appendRow(HEADERS);
  trimColumns_(sh, HEADERS.length);
  return sh;
}

// The Drive folder this spreadsheet sits in.
function folder_(ss) {
  const parents = DriveApp.getFileById(ss.getId()).getParents();
  return parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
}

// --- Tabs -----------------------------------------------------------------------

// A tab with its header row and no columns beyond it.
function newTab_(ss, name, headers) {
  const sh = ss.insertSheet(name);
  sh.appendRow(headers);
  trimColumns_(sh, headers.length);
  return sh;
}

// Drop the empty columns past a tab's own, keeping any a person added with content.
function trimColumns_(sh, n) {
  const keep = Math.max(n, sh.getLastColumn());
  const max = sh.getMaxColumns();
  if (max > keep) sh.deleteColumns(keep + 1, max - keep);
}

// Widen a tab's header row to a newer version of the script's, adding columns if the
// tab was trimmed.
function widen_(sh, headers) {
  const missing = headers.length - sh.getMaxColumns();
  if (missing > 0) sh.insertColumnsAfter(sh.getMaxColumns(), missing);
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
}

// --- The posts tab ------------------------------------------------------------

// One row per device, found by device id and rewritten in place. Returns the post as
// the alert check reads it.
function upsertStatus_(ss, device, name, battMv, battPct, ext, gapS, batch, firmware, fwRejected,
                       band, off) {
  let sh = ss.getSheetByName(STATUS);
  if (!sh) {
    sh = newTab_(ss, STATUS, STATUS_HEADERS);
  } else if (sh.getLastColumn() < STATUS_HEADERS.length) {
    widen_(sh, STATUS_HEADERS);
  }

  let rowNum = 0;
  let prev = null;
  const lastRow = sh.getLastRow();
  if (lastRow > 1) {
    const rows = sh.getRange(2, 1, lastRow - 1, STATUS_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (rows[i][0] === device) { rowNum = i + 2; prev = rows[i]; break; }
    }
  }
  // A batch with no records keeps what the last one said about the readings.
  const lastIndex = batch.lastIndex !== null ? batch.lastIndex : (prev ? prev[6] : '');
  const temp = batch.latest !== null ? batch.latest : (prev ? prev[8] : '');
  // The columns a person edits, carried across the rewrite.
  const pin = prev ? prev[PIN_COL] : '';
  const bandMin = prev ? prev[BAND_MIN_COL] : '';
  const bandMax = prev ? prev[BAND_MAX_COL] : '';
  const row = [device, name, new Date(), battMv, battPct, ext, lastIndex, gapS, temp,
               firmware, fwRejected, pin, band, bandMin, bandMax, off ? true : ''];

  if (rowNum) {
    sh.getRange(rowNum, 1, 1, STATUS_HEADERS.length).setValues([row]);
  } else {
    sh.appendRow(row);
  }
  showTimes_(sh, STATUS_HEADERS.indexOf('last_seen') + 1);
  return post_(row);
}

// Show a timestamp column with its time of day, existing rows included.
function showTimes_(sh, col) {
  sh.getRange(2, col, sh.getMaxRows() - 1, 1).setNumberFormat(DATETIME_FORMAT);
}

function post_(row) {
  return {
    device: row[0], name: row[1], lastSeen: row[2], battMv: row[3], battPct: row[4],
    ext: row[5] === true, gapS: row[7], temp: row[8] || '',
    firmware: String(row[9] || ''), fwPin: String(row[PIN_COL] || '').trim(),
    band: row[STATUS_HEADERS.indexOf('band')] || '',
    bandMin: row[BAND_MIN_COL], bandMax: row[BAND_MAX_COL],
    off: row[OFF_COL] === true,
  };
}

// --- The band -------------------------------------------------------------------

// The band this post should alarm on, each bound from its posts row, else from config,
// else null to leave it to the post. Null overall when a cell is not a number, so a typo
// changes nothing rather than handing the bound back.
function bandFor_(cfg, post) {
  const min = bound_(post.bandMin, cfg.band_min_c);
  const max = bound_(post.bandMax, cfg.band_max_c);
  if (min === undefined || max === undefined) {
    console.warn((post.name || post.device) + ': a band cell is not a number; its band is unchanged');
    return null;
  }
  return { min_c: min, max_c: max };
}

// The post's cell if set, else config's: a number, null when both are blank, or
// undefined when the one in force is not a number.
function bound_(own, fleet) {
  const v = String(blankIfNull_(own)).trim() !== '' ? own : fleet;
  if (String(blankIfNull_(v)).trim() === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : undefined;
}

// What the post reports, as the posts tab shows it.
function bandText_(band) {
  if (!band || band.min_c === null || band.max_c === null ||
      band.min_c === undefined || band.max_c === undefined) return '';
  return band.min_c + ' – ' + band.max_c + ' °C';
}

// --- Firmware -----------------------------------------------------------------

// What the reply tells a post to update to: its pin, or else the fleet target, when it
// runs something else. Null for firmware too old to update, and for a dev build, which
// the post would refuse anyway.
function firmwareFor_(ss, cfg, post) {
  // Read first, so the tab exists before any post can be offered a release from it.
  const releases = releases_(ss);
  if (!post.firmware || /-dev$/.test(post.firmware)) return null;
  const want = post.fwPin || String(cfg.fw_target).trim();
  if (!want || want === post.firmware) return null;
  const release = releases[want];
  if (!release) {
    console.warn(post.name + ' wants ' + want + ', which the firmware tab does not list');
    return null;
  }
  return { version: want, url: release.url, sha256: release.sha256 };
}

// The firmware tab by version.
function releases_(ss) {
  let sh = ss.getSheetByName(FIRMWARE);
  if (!sh) {
    sh = newTab_(ss, FIRMWARE, FIRMWARE_HEADERS);
    // Text, so a version that looks like a number keeps its exact spelling.
    sh.getRange('A:A').setNumberFormat('@');
  }
  const out = {};
  const vals = sh.getDataRange().getValues();
  for (let i = 1; i < vals.length; i++) {
    const version = String(vals[i][0]).trim();
    if (!version || !vals[i][1] || !vals[i][2]) continue;
    out[version] = { url: String(vals[i][1]).trim(), sha256: String(vals[i][2]).trim().toLowerCase() };
  }
  return out;
}

// What a batch says about the band: how many records left it which way, how far, and
// what the newest one says now. `latest` is null for a batch with no records.
function summarize_(records) {
  const s = { high: 0, low: 0, fault: 0, peak: null, trough: null, latest: null, lastIndex: null };
  let newest = null;
  records.forEach(function (r) {
    if (newest === null || r.index > newest.index) newest = r;
    if (r.high) {
      s.high++;
      if (r.max !== null && (s.peak === null || r.max > s.peak)) s.peak = r.max;
    }
    if (r.low) {
      s.low++;
      if (r.min !== null && (s.trough === null || r.min < s.trough)) s.trough = r.min;
    }
    if (r.fault) s.fault++;
  });
  if (newest !== null) {
    s.latest = newest.fault ? 'fault' : newest.high ? 'high' : newest.low ? 'low' : '';
    s.lastIndex = newest.index;
  }
  s.flagged = s.high + s.low + s.fault;
  return s;
}

// --- Alerts ---------------------------------------------------------------------

// Each kind of alert is a state per post: one email when it opens, one when it clears,
// and a reminder while it stays open. Kept in script properties, out of the Sheet,
// so nobody edits it by accident.
function checkPost_(cfg, post, batch, now) {
  const label = post.name || post.device;
  const state = loadState_(post.device);
  const details = postDetails_(cfg, post);

  // Silence: twice the post's own longest gap plus a margin, so a post set to upload
  // hourly is not called silent at minute forty. Any batch ends it.
  const limitMin = post.gapS
      ? cfg.silent_gaps * post.gapS / SEC_PER_MIN + cfg.silent_grace_min
      : cfg.silent_default_min;
  // A post switched off said so on its way down, so its silence is expected.
  const silentOn = !batch && !post.off && post.lastSeen instanceof Date &&
                   now - post.lastSeen > limitMin * MS_PER_MIN;
  // First, so a post coming back says so before anything its batch reminds of.
  step_(cfg, state, 'silent', silentOn, 'silent', label, 'reporting again', details, now, true);
  // Once when it goes off and once when it is back, never reminded.
  step_(cfg, state, 'off', post.off, 'switched off', label, 'switched back on', details, now,
        false);
  // A silent or switched-off post's readings are stale, so nothing else is repeated. Its
  // other alerts stay open, and its first batch back reminds or clears them afresh.
  const remind = !silentOn && !post.off;

  // Temperature: the newest record decides. A batch that left the band and came back
  // inside one upload gets a message of its own, or it would never be heard of.
  const tempOn = post.temp !== '';
  if (batch && batch.flagged > 0 && !tempOn && !(state.temp && state.temp.on)) {
    send_(cfg, label + ': left its band and came back', batchText_(batch) + details);
  }
  step_(cfg, state, 'temp', tempOn, TEMP_WORDS[post.temp] || '', label, 'back in band',
        (batch ? batchText_(batch) : '') + details, now, remind);

  // Battery, with a gap between the two thresholds so a pack sitting on the line
  // does not open and clear every batch. Blank is no sense at all, never "flat".
  const pct = post.battPct;
  const wasLow = state.batt && state.batt.on;
  const battOn = pct !== '' && pct !== null && !post.ext &&
                 pct < (wasLow ? cfg.batt_clear_pct : cfg.batt_low_pct);
  step_(cfg, state, 'batt', battOn, 'battery low', label, 'battery recovered', details, now,
        remind);

  saveState_(post.device, state);
}

// `what` names the condition and must not carry a reading: a changed `what` is a new
// alert, which is how high turning to low is told apart from a reminder. `remind`
// false holds a reminder back without closing the alert.
function step_(cfg, state, kind, on, what, label, clearedWhat, body, now, remind) {
  const s = state[kind] || { on: false, what: '', sent: 0 };
  if (on && (!s.on || s.what !== what)) {
    send_(cfg, label + ': ' + what, body);
    state[kind] = { on: true, what: what, sent: now.getTime() };
  } else if (on && remind && cfg.remind_hours > 0 &&
             now.getTime() - s.sent >= cfg.remind_hours * MS_PER_HOUR) {
    send_(cfg, label + ': still ' + what, body);
    s.sent = now.getTime();
    state[kind] = s;
  } else if (!on && s.on) {
    send_(cfg, label + ': ' + clearedWhat, body);
    state[kind] = { on: false, what: '', sent: 0 };
  }
}

function batchText_(b) {
  const parts = [];
  if (b.high) parts.push(b.high + ' above the maximum' + (b.peak !== null ? ', peak ' + b.peak + ' °C' : ''));
  if (b.low) parts.push(b.low + ' below the minimum' + (b.trough !== null ? ', low ' + b.trough + ' °C' : ''));
  if (b.fault) parts.push(b.fault + ' with no reading');
  return parts.length ? 'In the latest upload: ' + parts.join('; ') + '.\n' : '';
}

function postDetails_(cfg, post) {
  const batt = post.battPct === '' ? 'no battery sense'
      : post.battPct + '% (' + post.battMv + ' mV)' + (post.ext ? ', on external power' : '');
  return '\nLast heard from: ' + when_(cfg, post.lastSeen) +
         (post.band ? '\nBand: ' + post.band : '') +
         '\nBattery: ' + batt +
         '\nDevice: ' + post.device +
         '\n\n' + cfg.url;
}

function when_(cfg, d) {
  return d instanceof Date ? Utilities.formatDate(d, cfg.tz, 'yyyy-MM-dd HH:mm') : 'never';
}

function send_(cfg, subject, body) {
  MailApp.sendEmail(cfg.to, SUBJECT_PREFIX + subject, body);
}

function loadState_(device) {
  const raw = PropertiesService.getScriptProperties().getProperty(STATE_PREFIX + device);
  return raw ? JSON.parse(raw) : {};
}

function saveState_(device, state) {
  PropertiesService.getScriptProperties().setProperty(STATE_PREFIX + device, JSON.stringify(state));
}

// The config tab as an object, with defaults for anything blank or missing.
function config_(ss) {
  let sh = ss.getSheetByName(CONFIG);
  if (!sh) {
    sh = newTab_(ss, CONFIG, CONFIG_HEADERS);
  }
  const cfg = {};
  const present = {};
  const vals = sh.getDataRange().getValues();
  CONFIG_DEFAULTS.forEach(function (d) { cfg[d[0]] = d[1]; });
  for (let i = 1; i < vals.length; i++) {
    const key = vals[i][0];
    present[key] = true;
    if (key in cfg && vals[i][1] !== '') cfg[key] = vals[i][1];
  }
  CONFIG_DEFAULTS.forEach(function (d) {
    if (!present[d[0]]) sh.appendRow(d);
  });
  cfg.to = cfg.alert_to || Session.getEffectiveUser().getEmail();
  cfg.tz = ss.getSpreadsheetTimeZone();
  cfg.url = ss.getUrl();
  return cfg;
}

function blankIfNull_(v) {
  return (v === null || v === undefined) ? '' : v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
