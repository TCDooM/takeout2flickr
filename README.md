# Takeout2Flickr

<img src="assets/icon.svg" width="72" height="72" alt="Takeout2Flickr icon" align="right">

**Move your Google Photos Takeout export to Flickr — with albums, exact dates, year tags and privacy preserved.**

A single downloadable executable with a friendly double-click console wizard. No Google account login, no Google Cloud project, no `.env` file. It reads the Google Takeout export you downloaded, uploads to Flickr over the official API, verifies what landed, and can optionally clean up the local copies it uploaded.

- **Double-click wizard** for Windows (or run the binary in a terminal on Windows, macOS and Linux)
- **Private uploads by default**, verified after transfer
- **Albums preserved** — each Google Photos album becomes a Flickr album; year folders are not treated as albums
- **Exact dates & year tags** — `date_taken` with full precision (granularity 0) plus a single tag for the photo's year
- **Descriptions & GPS** copied from Takeout sidecars when present
- **Resumable & idempotent** — interrupt with Ctrl+C at any time; re-running continues where it stopped and repairs missing metadata
- **Read-only verification** against Flickr after every transfer
- **Offline demo mode** (`--mock-flickr`) to try the full pipeline without a Flickr account
- **No delete scope** — only the Flickr OAuth `write` permission is requested; the tool can never delete photos or albums on Flickr, and it never touches your Google Photos cloud library

> Not affiliated with Google or Flickr. Use at your own risk; keep your Takeout files until you are happy with the result.

---

## Quick start (Windows)

1. Download **`takeout2flickr.exe`** from the [Releases](../../releases) page.
2. Double-click it. A console window opens the guided wizard.
   - The executable is not code-signed, so Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.
3. Follow the five wizard steps below. When the wizard finishes, press Enter to close the window.

The wizard stores its state and login separately from the executable, in `%APPDATA%\Takeout2Flickr` (Windows), `~/Library/Application Support/Takeout2Flickr` (macOS) or `~/.config/takeout2flickr` (Linux). Delete the executable and nothing of yours is lost — and the repository contains none of your data.

### macOS and Linux

Release builds are provided for Linux x64, macOS arm64 (Apple Silicon) and macOS x64 (Intel):

```bash
chmod +x takeout2flickr-linux-x64      # or takeout2flickr-macos-arm64 / takeout2flickr-macos-x64
./takeout2flickr-linux-x64
```

On macOS, Gatekeeper may block an unsigned binary downloaded from the internet. Right-click → **Open**, or allow it in **System Settings → Privacy & Security**. The wizard is identical in the terminal.

---

## Before you start

You need:

- A **Google Photos Takeout export** downloaded as `.zip` parts (see Step 1 below).
- A **Flickr account** and a free **Flickr API key/secret** (see Step 2).
- Enough free space for the extracted Takeout files. The Takeout `.zip` files stay untouched; extraction goes into the app's own data folder.

**Flickr Pro is strongly recommended for large libraries and videos.** Flickr free accounts have photo-count, file-size and video limits; the tool cannot bypass them. For a large Google Photos library, a Flickr Pro subscription avoids running into those account limits. (The tool itself is not affiliated with Flickr.)

---

## Step 1 — Get your Google Photos Takeout export

1. Open <https://takeout.google.com> and sign in with the Google account that owns the photos.
2. Click **Deselect all**, then tick **only Google Photos**.
3. Click **Next step** and choose:
   - **Export once**, `.zip`, a size you can download comfortably (2 GB is a good default — larger exports are simply split into more parts).
4. Click **Create export** and **download every part** (`takeout-….zip`) into your Downloads folder.
5. Wait until all downloads have finished. The wizard warns about incomplete downloads such as `.crdownload`.

You do **not** need to extract the zips by hand — the wizard finds `takeout-*.zip` files in your Downloads folders, extracts them into its own data folder, and scans them. If you prefer to extract them yourself, the wizard can also use a folder you point it at.

**How the wizard handles the export (Step 1 of 5):**

- Detects the download folder containing `takeout-*.zip` parts (or asks before using any other `.zip` files).
- Extracts all parts together with a resume manifest — an interrupted extraction skips files already extracted.
- Scans for `Google Photos` folders, album folders, `Photos from YYYY` folders and `.json` sidecars.
- Prints a summary of logical photos, videos, approximate size and albums before anything is uploaded.

---

## Step 2 — Connect Flickr (API key + OAuth)

The wizard walks you through this; here is what happens and what you will be asked for.

1. Open <https://www.flickr.com/services/apps/create/apply/> and choose **Apply for a Non-Commercial Key** (or Commercial if it applies to you).
2. Give the app any name and description, e.g. **Takeout2Flickr** / "Transfer my Google Photos Takeout to Flickr", and accept the terms.
3. Flickr shows a **Key** and a **Secret**. Copy both.
4. On the app's page, set the **Callback URL** to:
   ```
   http://localhost:3000/flickr-callback
   ```
5. In the wizard, paste the **Key** and **Secret** (the secret is hidden while you type).
6. The wizard starts a temporary local callback listener on port 3000 and opens Flickr in your browser. Sign in if needed and click the button to authorize read/write access.
7. Flickr redirects back to `localhost`; the browser shows "Flickr connected" and the wizard continues automatically.

**What access is requested:** only `perms=write` — upload, organize and metadata. The tool never requests or uses Flickr delete permissions and never calls any Flickr delete endpoint.

**Where credentials live:** `auth.json` inside the app data folder (see above). It contains your API key, secret and OAuth token, and is never written to the repository. To disconnect/erase it, run `takeout2flickr reset --all` or delete the app data folder.

If the callback port 3000 is already in use, close the program using it and try again. If the browser does not open, copy the printed URL into a browser manually. `--no-browser` prints the URL without opening one.

---

## Step 3 — Choose what to transfer

In the wizard (Step 3 of 5):

- **Start date / End date** — leave blank for earliest/latest. You can enter `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. Bare dates use local calendar boundaries, so `2021-01-01` to `2021-12-31` covers whole local days.
- **Include videos?** — yes by default. Videos count against Flickr limits and take longer to process.
- **Keep uploaded photos private?** — yes by default. Choose No only if you really want the world to see them; public uploads are visible to everyone.

The wizard then shows the exact selection (items, photos, videos, approximate size, albums) and asks you to confirm before uploading.

---

## Step 4 — Transfer with visible progress

Uploads run with parallel workers (default 3) while a live progress bar shows:

- completed items and progress bar, with ETA and upload rate
- uploaded this run, already uploaded/skipped, failed, metadata operations pending, albums ready
- which titles are currently being processed
- automatic rate-limit pauses and remaining wait time

For each item, the tool:

1. **Uploads** the original file to Flickr privately (unless you chose public).
2. Applies **metadata and albums** as separate resumable steps:
   - sets privacy private (when private uploads are enabled)
   - creates/reuses the Flickr album and adds the photo (albums created by this tool, see below)
   - sets the exact **date taken** from the Takeout sidecar (granularity 0) and a single **year tag**
   - sets **GPS location** if the sidecar has non-zero coordinates

Copy handling: the same photo often appears once per album folder and once in `Photos from YYYY`. Such copies share the photo's taken timestamp and title, so they are collapsed into one upload while keeping the **union of all albums** it belonged to. Copies with different file sizes are kept as separate items (different content can share a timestamp/title).

The upload itself carries the title, description, year tag and privacy flag; the post-upload steps repair/normalize anything Flickr alters and are what verification checks.

**Safe to interrupt:** press Ctrl+C at any time. Progress is written to append-only WAL files as it happens; run the wizard or transfer command again to resume. Already uploaded groups are skipped (or have missing metadata repaired) and not re-uploaded.

---

## Step 5 — Verify and finish

After a transfer, the tool performs a **read-only verification** against your Flickr account:

| Check | Requirement |
|---|---|
| Exists | Every photo recorded as uploaded is found on Flickr |
| Privacy | Private uploads have `is_public = 0`, `is_friend = 0`, `is_family = 0` (intentional public uploads have `is_public = 1`) |
| Date taken | Exact `date_taken` match and `datetakengranularity = 0` |
| Year tag | Exactly one tag, matching the photo's UTC year |
| Videos | Reported as `media = video` with processing status `ready` |
| Albums | Every expected album membership is present on Flickr |

If anything fails, the summary lists sample problems. Re-running transfer repairs metadata/albums for already uploaded items; videos that are still processing just need a few minutes before `takeout2flickr verify` is run again.

### Optional local cleanup

Only when the transfer and verification both **pass**, the wizard offers to delete the local extracted Takeout files it just verified.

- You must explicitly confirm; in the wizard you type `DELETE` (all caps).
- It deletes only media files and their matched `.json` sidecars inside the scanned Takeout folders for groups recorded as uploaded.
- It leaves unsupported files, item groups that were not uploaded, your original `.zip` downloads, and anything outside the scanned folders untouched.
- **It never contacts Google Photos.** Your Google Photos cloud library is not modified or deleted.
- Non-interactive `--delete-after` refuses to delete without `--confirm-delete` and cannot be combined with `--no-verify`.

If you cancel cleanup, all local files are kept.

---

## What is preserved (and what is not)

| Takeout source | On Flickr |
|---|---|
| `Photos from YYYY` folder | Not an album; item is still uploaded |
| Loose files in `Google Photos` | Uploaded without album |
| Any other direct subfolder of `Google Photos` (its folder name becomes the Flickr album name) | Flickr album with that folder name; created/reused only by this tool |
| Sidecar `photoTakenTime` (or `creationTime` fallback) | Exact `date_taken`, granularity 0 → `YYYY-MM-DD HH:MM:SS` (UTC) |
| Photo's UTC year | Single tag, e.g. `2024` |
| Sidecar `description` | Flickr description |
| Sidecar `geoData`/`geoDataExif` (non-zero lat/lon) | Flickr location (accuracy 16) |
| Original file | Uploaded as-is; JPEG/PNG/GIF and supported video formats (see Limitations) |

**Album naming rule:** to avoid disturbing anything that already exists on your Flickr account, the tool only reuses a Flickr album with the same title if it was created by this transfer (its creation time falls within the first run's window, recorded in state). Otherwise it creates a new album with that title. Pre-existing Flickr albums and photos with the same title are left exactly as they are.

**Title rule:** the Flickr title is the sidecar `title` (normally the original filename) with its media extension removed.

---

## Safety and privacy

- **No Flickr deletion permission.** Only OAuth `write` is requested; there is no `delete` scope and no Flickr delete API call anywhere in the code.
- **Private by default.** Uploads start with privacy flags cleared and a post-upload `setPerms` step enforces private. `--public` is opt-in.
- **No touching unrelated content.** The tool only acts on photos it uploaded (tracked in its WAL) and albums it created/reused under the rule above. It does not edit, move, tag or delete any other photo or album in your account.
- **Google Photos is never modified.** The tool only reads local Takeout files.
- **No telemetry.** The only network hosts contacted are Flickr (`api.flickr.com`, `up.flickr.com`, `www.flickr.com`).
- **No credentials in the repo.** State, WAL files, `auth.json`, logs and extracted Takeout data live in the app data folder and are git-ignored.
- **Offline demo.** `--mock-flickr` runs the same engine and verification against an in-memory fake Flickr so you can try it without credentials or network.

---

## Command line reference

Running with **no arguments** starts the wizard. Running without a terminal (CI, pipes) and without a command prints help and exits with code 1.

```text
takeout2flickr [command] [options]
```

### Commands

| Command | What it does |
|---|---|
| `takeout2flickr` / `wizard` | Guided five-step wizard |
| `transfer` | Run a transfer (interactive confirmation in a terminal, or unattended with `--yes`) |
| `extract` | Only find and extract Takeout `.zip` parts |
| `auth` | Connect/reconnect Flickr |
| `verify` | Read-only verification of everything in the upload WAL |
| `status` | Show saved state and last transfer status (`--json` for JSON) |
| `reset` | Clear transfer state (`--all` also removes login and extracted Takeout) |
| `help` / `version` | Help / version |

### `transfer` options

| Option | Meaning |
|---|---|
| `--takeout <path>` | Extracted Takeout folder, a folder containing Takeout `.zip` parts, or a single `.zip` file. Repeatable. If omitted: uses previously extracted Takeout, otherwise auto-detects `takeout-*.zip` in Downloads. |
| `--from <date>` | Start date inclusive: `YYYY`, `YYYY-MM` or `YYYY-MM-DD` |
| `--to <date>` | End date inclusive |
| `--no-videos` | Skip videos |
| `--public` | Upload as public (default: private) |
| `--concurrency <1-8>` | Parallel workers (default 3) |
| `--limit <n>` | Upload at most `n` **new** items this run; resume/metadata repair of already-uploaded items is not capped |
| `--dry-run` | Scan and print the plan only — no Flickr authentication, uploads or changes |
| `--mock-flickr` | Offline in-memory fake Flickr; nothing leaves your computer |
| `--yes`, `-y` | Skip the "start transfer?" prompt (required when not in a terminal) |
| `--no-verify` | Skip post-transfer verification (incompatible with `--delete-after`) |
| `--delete-after` | After a **passing** verification, delete uploaded local Takeout files (see Optional local cleanup) |
| `--confirm-delete` | Required non-interactive confirmation for `--delete-after` |
| `--home <dir>` | Override the app data/state directory |

### Other commands and options

| Option | Used by | Meaning |
|---|---|---|
| `--dir <folder>` | `extract` | Folder containing the `.zip` parts (default: auto-detect Downloads) |
| `--zips <file>` | `extract` | Specific zip file(s), repeatable |
| `--dest <folder>` | `extract` | Where to extract (default: app data `takeout` folder) |
| `--key <key>`, `--secret <secret>` | `auth` | API key/secret for non-interactive auth (or `FLICKR_API_KEY` / `FLICKR_API_SECRET` env vars) |
| `--force` | `auth` | Re-authenticate even if a saved session works |
| `--no-browser` | `auth` | Don't open a browser; print the authorization URL |
| `--callback <url>` | `auth`, `wizard` | Override OAuth callback URL (must be an `http://localhost:<port>/...` URL and match your Flickr app) |
| `--json` | `verify`, `status` | Machine-readable JSON output |
| `-h`, `--help` | any | Show help |
| `-v`, `--version` | any | Show version |

### Environment variables

| Variable | Purpose |
|---|---|
| `TAKEOUT2FLICKR_HOME` | App data directory (same as `--home`) |
| `TAKEOUT2FLICKR_DOWNLOADS_DIR` | Extra/first folder scanned for Takeout zips |
| `TAKEOUT2FLICKR_NO_BROWSER=1` | Never open a browser; print URLs instead |
| `FLICKR_API_KEY`, `FLICKR_API_SECRET` | Credentials for non-interactive `auth` |
| `NO_COLOR` | Disable ANSI colors |
| `TAKEOUT2FLICKR_DEBUG=1` | Print stack traces for unexpected errors |

### Examples

```bash
# Preview what a date range would transfer; nothing is uploaded
takeout2flickr transfer --takeout "C:\Takeout" --from 2020-01-01 --to 2020-12-31 --dry-run

# First try with completely offline mock Flickr using a small Takeout folder
takeout2flickr transfer --takeout "C:\Takeout" --mock-flickr --yes

# Real transfer; private uploads by default
takeout2flickr transfer --takeout "C:\Takeout\takeout-20260101T000000Z-001.zip" --yes

# Only new uploads 25 at a time (resume/repair of earlier items still runs)
takeout2flickr transfer --takeout "C:\Takeout" --limit 25 --yes

# Check your account later (read-only)
takeout2flickr verify
takeout2flickr status
takeout2flickr status --json

# Start over: keep login/Takeout cache, clear transfer state
takeout2flickr reset

# Remove everything this tool stored locally (Flickr photos are not touched)
takeout2flickr reset --all --yes
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success / nothing to do |
| `1` | Something failed (upload/metadata failures, verification issues, refused confirmation, invalid usage) |
| `2` | Flickr authentication/login problem (run `auth` or the wizard to reconnect) |
| `130` | Interrupted with Ctrl+C |

---

## Where your data is stored

| Item | Location |
|---|---|
| App data/state root | `%APPDATA%\Takeout2Flickr` (Windows), `~/Library/Application Support/Takeout2Flickr` (macOS), `~/.config/takeout2flickr` (Linux); override with `--home` or `TAKEOUT2FLICKR_HOME` |
| Flickr credentials | `<home>/auth.json` |
| Extracted Takeout files | `<home>/takeout/` |
| Upload WAL | `<home>/state/uploaded.jsonl` |
| Post-processing WAL | `<home>/state/post.jsonl` |
| Failed items | `<home>/state/failed.json`, `<home>/state/post-failed.json` |
| Current/last status | `<home>/state/status.json` |
| Transfer state / album mapping | `<home>/state/state.json` |
| Extraction resume manifest | `<home>/state/extract-manifest.json` |

State is append-only and written as transfers proceed; a corrupt final line is ignored and that item is retried on resume.

---

## Limitations and honest notes

- **Google Photos coverage is only what Takeout exports.** The tool does not use the Google Photos API and cannot fetch items that are not in your export. Export all albums/years you want before transferring.
- **Takeout archive integrity matters.** If a zip part failed to download or is corrupted, extraction fails or items are missing. Keep the zips until verification passes.
- **Unsupported formats are skipped, not converted.** Supported images: JPEG, PNG, GIF. Supported videos: MP4, MOV, M4V, AVI, MKV, WEBM, 3GP, MPG/MPEG. HEIC/HEIF, WebP, AVIF, TIFF, BMP, DNG/RAW, WMV, FLV, MTS/M2TS/TS and other formats are detected and reported as skipped, because Flickr rejects them. There is no transcoding or HEIC conversion in this tool.
- **Live Photos / motion photos** are whatever Takeout provides. If Takeout splits a Live Photo into a still image and a short video, both are treated as separate items.
- **HEIC-only libraries** will upload few or no photos unless you convert them to JPEG separately first.
- **Files without a usable sidecar** fall back to file modified time, no description, no GPS, and a title from the filename. Items are then deduplicated by path rather than timestamp/title.
- **GPS accuracy is approximated** at accuracy 16 (street level) because Takeout only provides a single lat/lon, and only non-zero coordinates are applied.
- **Videos 1 GB or larger** exceed Flickr's per-file upload limit and will fail and be reported; the local files are kept. The summary warns about them before starting.
- **Flickr account limits still apply.** Free accounts have photo count/size/video limits; large libraries and videos realistically need Flickr Pro. This tool cannot raise those limits.
- **Flickr API rate limits make big transfers slow.** The API allows a limited number of calls per hour per key, and each item uses several calls (upload, permissions, date, tags, album, geo). On HTTP 429 the tool automatically pauses for 5, then 10, 20 and 30 minutes and retries; expect large libraries (tens of thousands of items) to take many hours or longer. You can stop with Ctrl+C and resume later.
- **One duplicate window on hard interruption.** If the process is killed in the tiny gap after Flickr accepts an upload but before the local WAL is written, resuming can upload that item once more. Lost responses during retries are recovered by title lookup, but a hard process kill cannot be fully transactional with Flickr. The tool never deletes duplicates on Flickr automatically.
- **Pre-existing same-name albums are never reused.** They are left untouched and a new album is created. If you `reset` and re-run from scratch, expect new albums (and duplicate uploads) rather than reuse of the previous run's albums.
- **Videos may need time to process.** A freshly uploaded video can be `pending` at verification time; wait a few minutes and run `takeout2flickr verify` again.
- **Double-click pause** is only added when the executable is launched with no arguments; CLI commands exit directly.
- **macOS/Linux builds are unsigned.** Gatekeeper/SmartScreen warnings are expected for an unsigned open-source binary.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `No Google Photos Takeout found` | Download all Takeout parts to Downloads, or pass `--takeout <folder-or-zip>` / choose "Enter a folder or .zip path manually" in the wizard |
| Extraction fails with a zip error | A part is incomplete or corrupt; wait for downloads to finish or re-download that part. `.crdownload`/`.part` files are flagged |
| `A previously extracted Takeout is available` but stale | Run `takeout2flickr reset --all --yes`, or point the wizard at a fresh folder |
| Port 3000 already in use | Close whatever is using port 3000 and retry; or set a different callback URL on your Flickr app and pass `--callback <url>` |
| `Flickr authentication error` / `Invalid API key` | Re-run the wizard or `takeout2flickr auth --force` and check the app's Key, Secret and Callback URL |
| Browser never opens | Watch the console for the authorization URL, open it manually, and keep the console running so the callback listener stays up |
| Verification reports privacy/date/tag/album problems | Re-run the same transfer command; already uploaded items are repaired without re-uploading. Use `verify` to check again |
| Verification reports videos pending | Wait a few minutes, then run `takeout2flickr verify` |
| Some files are reported skipped | They are unsupported formats (e.g. WebP/HEIC) — convert them separately if you need them on Flickr |
| Uploads failed with "filetype was not recognised" or size limit | Flickr does not accept that file; the local original is untouched. Videos ≥1 GB always fail |
| `--delete-after` refused | Verification must pass, and unattended runs need `--confirm-delete`; interactive runs require typing `DELETE` |
| Want to see what happened | `takeout2flickr status` / `status --json`, or inspect files in the app data folder listed above |

---

## Development

Requirements: [Bun](https://bun.sh) 1.5+ (for building/testing). Runtime dependencies are bundled into a single executable by Bun; there is no Node runtime requirement for release binaries.

```bash
bun install
bun run typecheck       # tsc --noEmit
bun test                # unit + CLI tests (hermetic, temp folders only)
bun run start           # run from source (wizard when interactive)
bun run wizard          # explicit wizard command
bun run build:win       # dist/takeout2flickr.exe
bun run build:linux     # dist/takeout2flickr-linux-x64
bun run build:mac       # dist/takeout2flickr-macos-arm64
bun run build:mac-x64   # dist/takeout2flickr-macos-x64
bun run build:all       # all of the above (cross-compiles)
```

All tests run against temporary home/Downloads directories and either synthetic Takeout fixtures or the in-memory mock; they never touch a real Flickr account or personal files.

### Project layout

```text
src/
  index.ts              Entry point (pause before close on no-arg double-click run)
  cli/commands.ts       Commands, verification report output, wizard
  lib/
    takeout.ts          Takeout scanning, sidecar matching, grouping and filters
    extract.ts          Takeout zip detection/extraction with resume manifest
    paths.ts            App data / Downloads locations
    auth.ts             auth.json storage
    flickr-auth.ts      Flickr OAuth 1.0a browser flow + local callback server
    flickr-api.ts       Custom Flickr REST + multipart upload client (HMAC-SHA1)
    mock-flickr.ts      In-memory behavioral Flickr fake for offline mode/tests
    wal.ts              Append-only upload/post-processing WAL parsing
    transfer.ts         Resumable transfer engine + local cleanup
    verify.ts           Read-only verification report
    ui.ts, util.ts      Console UI, parsing, retry helpers
    types.ts            Shared types
tests/                  bun:test suites (scanner, extraction, engine, API, CLI)
assets/icon.svg         Project icon
.github/workflows/      Tag-triggered cross-platform release build
```

### How the release workflow works

Pushing a version tag (for example `v0.1.0`) runs typecheck, tests, cross-compiles the four release binaries, and attaches them to a GitHub Release. The workflow file is [`.github/workflows/release.yml`](.github/workflows/release.yml).

---

## License

[MIT](LICENSE) © TCDooM

Not affiliated with Google or Flickr. Google Photos, Google Takeout and Flickr are trademarks of their respective owners.
