# Thermopost: Setting Up Your Google Sheet

Your posts send every reading to a Google Sheet that you own, and that Sheet emails
you when a tank needs attention. This checklist sets it up in your own Google account.
It takes about 15 minutes and needs no programming: you copy in one script and click
through a few screens.

**You'll need** a computer with a web browser, signed in to the Google account that
should own the data. Alert emails are sent from that account.

**At the end** you send two things to the person setting up your posts: a web address,
and a password if you chose one (step 7).

## 1. Create the Sheet

1. Go to [sheets.google.com](https://sheets.google.com) and start a **Blank** spreadsheet.
2. Give it a name, such as *Thermopost*.
3. If you keep files in folders, move it into one now. Each month's old readings are
   archived to a new spreadsheet in the same folder.

## 2. Add the script

1. In the Sheet, choose **Extensions › Apps Script**. A new tab opens with a file
   called `Code.gs`.
2. Open the script: the `Code.gs` file sent with this checklist, or
   [this link](https://raw.githubusercontent.com/itayke/thermopost/main/tools/Code.gs).
   Select all of it (Ctrl+A / ⌘A) and copy. It is long; take all of it.
3. Back in the editor's `Code.gs`, delete everything, paste, and save (the disk icon,
   or Ctrl+S / ⌘S).
4. **Optional, recommended: set a password.** Near the top is a line starting
   `const TOKEN =`. Replace the text between the quotes with a long random mix of
   letters and numbers, under 63 characters, and save again. Note it down. Leaving it
   as it is also works.

## 3. Publish it

1. Click **Deploy › New deployment**. Click the gear next to *Select type* and choose
   **Web app**.
2. Set **Execute as** to **Me**, and **Who has access** to **Anyone**. The posts have
   no Google login, so the password is what keeps anyone else out.
3. Click **Deploy**, then **Authorize access**, and pick your account.
4. Google may say **"Google hasn't verified this app."** That is normal for a script
   you added yourself: click **Advanced**, then **Go to … (unsafe)**, then **Allow**.
5. Copy the **Web app URL**. It ends in `/exec`. Note it down.

## 4. Turn on alert emails

1. In the script editor's toolbar, open the menu next to **Debug** and choose
   **`installAlerts`**. Click **Run**.
2. Approve the permissions as in step 3. This time it asks to send email as you.
3. Check your inbox for **"[Thermopost] alerts are on"** (look in spam too). A
   `config` tab now appears in the Sheet.

## 5. Turn on the monthly archive

1. In the same menu, choose **`installArchive`** and click **Run**.
2. Approve the permissions. This time it asks for access to Drive, where the archive
   spreadsheets go.

Nothing visible happens yet. Readings start moving to the archive once they are a
month old.

## 6. Fill in the `config` tab

In the Sheet, open the `config` tab and edit only the **value** column. The
**meaning** column explains each row.

- **`alert_to`**: the email addresses that get alerts, separated by commas. Blank
  sends them to you.
- **`band_min_c`** and **`band_max_c`**: the safe range for every post, in °C. Leave
  both blank to let each post use the range set on its own screen.
- Leave everything else as it is.

## 7. Send back

Send the person setting up your posts:

- the **`/exec` web address** from step 3
- the **password** from step 2, if you set one

Once your posts are connected, the `readings` and `posts` tabs appear by themselves,
with one row per post in `posts`. A `firmware` tab and an `fw_target` row in `config`
also appear. Leave those alone unless you're asked to change them for a software update.

## If something goes wrong

| Problem | Try this |
| --- | --- |
| No test email | Check spam, then run `installAlerts` again. |
| Posts are connected but the Sheet stays empty | Check that the web address and password were copied exactly. In the script editor, **Executions** (the list icon on the left) shows each upload and any error. |
| You pasted a newer script | Use **Deploy › Manage deployments**, the pencil icon, **Version: New version**, then **Deploy**. Don't use *New deployment*: that creates a new web address, and every post would need it. |

For using the posts and reading the Sheet day to day, see
[Getting Started](https://github.com/itayke/thermopost/blob/main/GETTING_STARTED.md).
