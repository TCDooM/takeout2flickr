import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AuthConfig,
  hasFlickrCredentials,
  hasFlickrSession,
  readAuth,
  writeAuth,
} from "../lib/auth";
import {
  detectTakeoutZips,
  extractTakeoutZips,
  findTakeoutZipFolder,
  formatZipList,
  incompleteDownloadWarning,
  ZipInfo,
} from "../lib/extract";
import { LiveFlickr } from "../lib/flickr-api";
import {
  authorizeFlickr,
  DEFAULT_CALLBACK_URL,
  FLICKR_APP_CREATE_URL,
} from "../lib/flickr-auth";
import { MockFlickr } from "../lib/mock-flickr";
import { AppPaths, downloadsDirs, ensureDir, getPaths } from "../lib/paths";
import {
  buildGroups,
  filterGroups,
  scanTakeout,
  summarizePlan,
} from "../lib/takeout";
import {
  createTransferEngine,
  deleteUploadedLocalFiles,
  TransferSummary,
} from "../lib/transfer";
import { ScanResult, TransferState, UploadGroup } from "../lib/types";
import {
  banner,
  c,
  choose,
  confirm,
  error,
  formatBytes,
  formatDuration,
  formatNumber,
  info,
  ok,
  openInBrowser,
  pressEnter,
  section,
  Spinner,
  step,
  TransferProgress,
  truncate,
  warn,
  ask,
  askHidden,
} from "../lib/ui";
import {
  flagBool,
  flagList,
  flagStr,
  formatDateOnly,
  parseArgs,
  parseDateInput,
  readJson,
  sha1Short,
} from "../lib/util";
import { VERSION } from "../lib/version";
import { VerificationReport, verifyTransfer } from "../lib/verify";
import { loadUploadMap, readUploadEntries } from "../lib/wal";

const TAKEOUT_URL = "https://takeout.google.com/";

type Flags = Record<string, string | boolean | string[]>;

interface ParsedCli {
  command?: string;
  flags: Flags;
  positionals: string[];
}

class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function getPathsFromFlags(flags: Flags): AppPaths {
  const raw = flagStr(flags, "home");
  return getPaths(raw ? expandUserPath(raw) : undefined);
}

function expandUserPath(raw: string): string {
  let p = raw.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function looksExtractedTakeout(root: string): boolean {
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return false;
  } catch {
    return false;
  }
  const googleNames = new Set([
    "google photos",
    "google fotos",
    "google フォト",
    "google 相册",
    "google 相簿",
  ]);
  const yearFolder = /^(photos from|fotos de|fotos von|photos de|fotos del)\s+\d{4}$/i;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: path.resolve(root), depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    if (googleNames.has(path.basename(dir).toLowerCase())) return true;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isDirectory() && yearFolder.test(e.name))) return true;
    if (depth >= 3) continue;
    for (const e of entries) {
      if (e.isDirectory() && e.name !== "__MACOSX" && !e.name.startsWith(".")) {
        queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
  }
  return false;
}

function loadStateForVerify(paths: AppPaths): TransferState {
  const fallback: TransferState = {
    version: 1,
    startedAt: new Date().toISOString(),
    options: { includeVideos: true, privateUploads: true },
    albums: {},
    stats: { uploaded: 0, skippedExisting: 0, failed: 0, postFailed: 0 },
  };
  const raw = readJson<Partial<TransferState> | null>(paths.stateFile, null);
  if (!raw || typeof raw !== "object") return fallback;
  return {
    ...fallback,
    ...raw,
    options: { ...fallback.options, ...(raw.options || {}) },
    albums: raw.albums && typeof raw.albums === "object" ? raw.albums : {},
    stats: { ...fallback.stats, ...(raw.stats || {}) },
  };
}

function onInterrupt(cleanup: () => void): () => void {
  const handler = () => {
    try {
      cleanup();
    } catch {
      // ignore
    }
    process.stdout.write("\x1b[?25h\n");
    process.exit(130);
  };
  process.once("SIGINT", handler);
  return () => process.removeListener("SIGINT", handler);
}

interface SelectionStats {
  total: number;
  photos: number;
  videos: number;
  albums: string[];
  totalBytes: number;
  videosOver1GB: number;
}

function selectionStats(groups: UploadGroup[]): SelectionStats {
  let photos = 0;
  let videos = 0;
  let totalBytes = 0;
  let videosOver1GB = 0;
  const albums = new Set<string>();
  for (const g of groups) {
    if (g.isVideo) {
      videos++;
      if (g.size >= 1_000_000_000) videosOver1GB++;
    } else {
      photos++;
    }
    totalBytes += g.size;
    for (const a of g.albums) albums.add(a);
  }
  return {
    total: groups.length,
    photos,
    videos,
    albums: [...albums].sort((a, b) => a.localeCompare(b)),
    totalBytes,
    videosOver1GB,
  };
}

function printSelection(groups: UploadGroup[], title?: string): void {
  const s = selectionStats(groups);
  if (title) console.log(`\n${c.bold(title)}`);
  console.log(`  Items:   ${c.bold(formatNumber(s.total))}  (${formatNumber(s.photos)} photos, ${formatNumber(s.videos)} videos)`);
  console.log(`  Size:    ${formatBytes(s.totalBytes)} (approx. original size)`);
  console.log(`  Albums:  ${formatNumber(s.albums.length)}${s.albums.length ? " — " + s.albums.slice(0, 12).join(", ") + (s.albums.length > 12 ? `, … (+${s.albums.length - 12} more)` : "") : ""}`);
  if (s.videosOver1GB > 0) {
    warn(
      `${formatNumber(s.videosOver1GB)} video(s) are 1 GB or larger. Flickr rejects uploads over 1 GB; ` +
        `these items will be reported as failed and left untouched locally.`
    );
  }
}

function printFullTakeoutSummary(scan: ScanResult, allGroups: UploadGroup[]): void {
  const plan = summarizePlan(scan.units, allGroups, scan.skippedUnsupported.length);
  const s = selectionStats(allGroups);
  console.log(`\n${c.bold("Takeout scan complete")}`);
  console.log(`  Found:     ${formatNumber(allGroups.length)} logical items from ${formatNumber(scan.units.length)} files`);
  console.log(`  Photos:    ${formatNumber(s.photos)}   Videos: ${formatNumber(s.videos)}`);
  console.log(`  Size:      ${formatBytes(plan.totalBytes)} (approx. original size)`);
  console.log(
    `  Albums:    ${formatNumber(s.albums.length)}${s.albums.length ? " — " + s.albums.slice(0, 12).join(", ") + (s.albums.length > 12 ? `, … (+${s.albums.length - 12} more)` : "") : ""}`
  );
  if (plan.duplicateUnitsCollapsed > 0) {
    console.log(
      `  Copies:    ${formatNumber(plan.duplicateUnitsCollapsed)} duplicate album/year copies will be uploaded once`
    );
  }
  if (plan.skippedUnsupported > 0) {
    const counts = new Map<string, number>();
    for (const item of scan.skippedUnsupported) {
      counts.set(item.ext, (counts.get(item.ext) || 0) + 1);
    }
    const detail = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([ext, n]) => `${ext || "(none)"} ×${n}`)
      .join(", ");
    warn(
      `${formatNumber(plan.skippedUnsupported)} file(s) use formats Flickr does not accept and will be skipped (${detail}).`
    );
  }
  if (s.videosOver1GB > 0) {
    warn(`${formatNumber(s.videosOver1GB)} video(s) are 1 GB or larger and will likely fail Flickr's upload limit.`);
  }
}

function printTransferSummary(summary: TransferSummary): void {
  console.log("");
  console.log(`${c.bold("Transfer finished")}  ${c.gray("(" + formatDuration(summary.elapsedMs / 1000) + ")")}`);
  console.log(`  Selected items:      ${formatNumber(summary.total)}`);
  console.log(`  Uploaded this run:   ${c.green(formatNumber(summary.uploadedThisRun))}${summary.recoveredThisRun ? c.gray(` (${summary.recoveredThisRun} recovered after a lost response)`) : ""}`);
  console.log(`  Already uploaded:    ${formatNumber(summary.alreadyUploaded)} (skipped, or metadata repaired)`);
  if (summary.failedUploads > 0) console.log(`  Upload failures:     ${c.red(formatNumber(summary.failedUploads))}`);
  if (summary.postFailed > 0) console.log(`  Metadata failures:   ${c.yellow(formatNumber(summary.postFailed))}`);
  if (summary.fatalError) console.log(`  ${c.red("Stopped:")} ${summary.fatalError}`);
  if (summary.failures.length > 0) {
    console.log(`\n  ${c.yellow("Upload failures (first 5):")}`);
    for (const f of summary.failures.slice(0, 5)) {
      console.log(`   - ${truncate(f.title, 48)}: ${truncate(f.error, 150)}`);
    }
    if (summary.failures.length > 5) console.log(`   … and ${summary.failures.length - 5} more (saved in failed.json)`);
  }
  if (summary.postFailures.length > 0) {
    console.log(`\n  ${c.yellow("Metadata failures (first 5):")}`);
    for (const f of summary.postFailures.slice(0, 5)) {
      console.log(`   - ${truncate(f.title, 40)} [${f.op}${f.album ? ` ${f.album}` : ""}]: ${truncate(f.error, 140)}`);
    }
    if (summary.postFailures.length > 5) console.log(`   … and ${summary.postFailures.length - 5} more (saved in post-failed.json)`);
  }
}

function printVerification(report: VerificationReport): void {
  const verdict = report.ok ? c.green("PASS") : c.yellow("ISSUES FOUND");
  console.log(`\n${c.bold("Flickr verification:")} ${verdict}`);
  console.log(`  Required items found:  ${formatNumber(report.found)} / ${formatNumber(report.required)}${report.missing.length ? c.red(`  (${report.missing.length} missing)`) : ""}`);
  console.log(`  Privacy:               ${formatNumber(report.privacy.ok)} ok${report.privacy.bad ? c.red(`, ${report.privacy.bad} wrong`) : ""}`);
  console.log(`  Exact dates (gran. 0): ${formatNumber(report.dates.ok)} ok${report.dates.bad ? c.red(`, ${report.dates.bad} wrong`) : ""}`);
  console.log(`  Year tags:             ${formatNumber(report.tags.ok)} ok${report.tags.bad ? c.red(`, ${report.tags.bad} wrong`) : ""}`);
  if (report.videos.checked > 0) {
    console.log(`  Videos ready:          ${formatNumber(report.videos.ready)} / ${formatNumber(report.videos.checked)}${report.videos.pending || report.videos.failed ? c.yellow(`  (pending ${report.videos.pending}, failed ${report.videos.failed})`) : ""}`);
  }
  if (report.albums.checked > 0) {
    console.log(`  Album memberships:     ${formatNumber(report.albums.ok)} ok${report.albums.bad ? c.red(`, ${report.albums.bad} missing`) : ""}`);
  }
  const sections: Array<[string, unknown[]]> = [
    ["Missing", report.missing],
    ["Privacy problems", report.privacy.samples],
    ["Date problems", report.dates.samples],
    ["Tag problems", report.tags.samples],
    ["Video problems", report.videos.samples],
    ["Album problems", report.albums.samples],
  ];
  for (const [label, samples] of sections) {
    if (samples.length === 0) continue;
    console.log(`  ${c.yellow(label + ":")}`);
    for (const sample of samples.slice(0, 3)) {
      console.log(`    - ${JSON.stringify(sample)}`);
    }
  }
  if (!report.ok) {
    warn("Fix the issues above (re-running transfer repairs metadata/albums), or wait a few minutes and run `takeout2flickr verify` again for videos still processing.");
  }
}

async function extractWithProgress(
  zips: ZipInfo[],
  dest: string,
  manifestFile: string
): Promise<{ extracted: boolean; written: number; skipped: number }> {
  const spinner = new Spinner(`Extracting ${formatZipList(zips)}...`);
  spinner.start();
  let lastUpdate = 0;
  try {
    const result = await extractTakeoutZips(zips, dest, manifestFile, (p) => {
      const now = Date.now();
      if (now - lastUpdate > 200 || p.entryDone === p.entryTotal) {
        lastUpdate = now;
        spinner.setText(
          `Extracting ${p.zipName} (${p.zipIndex}/${p.zipCount}) — ${formatNumber(p.entryDone)} / ${formatNumber(p.entryTotal)} files`
        );
      }
    });
    spinner.stop();
    if (result.extracted) {
      ok(`Extracted to ${dest} (${formatNumber(result.written)} files written${result.skipped ? `, ${formatNumber(result.skipped)} already present` : ""}).`);
    } else {
      ok(`Already extracted at ${dest}.`);
    }
    return result;
  } catch (err) {
    spinner.stop();
    throw err;
  }
}

async function resolveRoots(
  paths: AppPaths,
  inputs: string[],
  log: (msg: string) => void
): Promise<{ roots: string[]; label: string }> {
  if (inputs.length > 0) {
    const roots: string[] = [];
    const zips: ZipInfo[] = [];
    for (const raw of inputs) {
      const p = expandUserPath(raw);
      if (!fs.existsSync(p)) throw new CliError(`Takeout path does not exist: ${p}`);
      const st = fs.statSync(p);
      if (st.isFile()) {
        if (!/\.zip$/i.test(p)) throw new CliError(`Not a .zip file or folder: ${p}`);
        zips.push({ path: p, name: path.basename(p), size: st.size });
      } else if (st.isDirectory()) {
        if (looksExtractedTakeout(p)) {
          roots.push(p);
        } else {
          const foundZips = detectTakeoutZips(p);
          if (foundZips.length > 0) zips.push(...foundZips);
          else roots.push(p); // let the scanner report the helpful "no Google Photos folder" error
        }
      }
    }
    if (zips.length > 0) {
      log(`Extracting ${formatZipList(zips)} into ${paths.takeoutDir}...`);
      const result = await extractWithProgress(zips, paths.takeoutDir, paths.extractManifestFile);
      if (!result.extracted) log("Using the existing extracted files.");
      roots.push(paths.takeoutDir);
    }
    return { roots, label: inputs.join(", ") };
  }

  if (looksExtractedTakeout(paths.takeoutDir)) {
    return { roots: [paths.takeoutDir], label: paths.takeoutDir };
  }
  const downloads = downloadsDirs();
  for (const dir of downloads) {
    const incomplete = incompleteDownloadWarning(dir);
    if (incomplete.length > 0) {
      warn(`Incomplete download(s) in ${dir}: ${incomplete.slice(0, 3).join(", ")} — wait for downloads to finish.`);
    }
  }
  const strict = findTakeoutZipFolder(downloads);
  if (strict && strict.takeoutNamed) {
    log(`Found ${formatZipList(strict.zips)} in ${strict.dir}; extracting into ${paths.takeoutDir}...`);
    const result = await extractWithProgress(strict.zips, paths.takeoutDir, paths.extractManifestFile);
    if (!result.extracted) log("Using the existing extracted files.");
    return { roots: [paths.takeoutDir], label: paths.takeoutDir };
  }
  throw new CliError(
    `No Google Photos Takeout found.\n` +
      `  1. Open ${TAKEOUT_URL} and export ONLY Google Photos as .zip files.\n` +
      `  2. Download all parts into your Downloads folder.\n` +
      `  3. Re-run this command (it extracts takeout-*.zip automatically), or pass --takeout <folder-or-zip>.`
  );
}

async function scanRootsWithSpinner(roots: string[]): Promise<{ scan: ScanResult; groups: UploadGroup[] }> {
  const spinner = new Spinner("Scanning Takeout files...");
  spinner.start();
  let lastUpdate = 0;
  try {
    const scan = await scanTakeout(roots, (p) => {
      const now = Date.now();
      if (now - lastUpdate > 250) {
        lastUpdate = now;
        spinner.setText(`Scanning Takeout... ${formatNumber(p.filesScanned)} media files found`);
      }
    });
    spinner.setText("Grouping duplicate copies and building the plan...");
    const groups = buildGroups(scan.units, { verifyDuplicates: false });
    spinner.stop();
    return { scan, groups };
  } catch (err) {
    spinner.stop();
    throw err;
  }
}

function makeLiveApi(auth: AuthConfig): LiveFlickr {
  if (!hasFlickrSession(auth)) {
    throw new CliError("Flickr is not connected. Run the wizard or `takeout2flickr auth` first.", 2);
  }
  return new LiveFlickr(auth);
}

async function checkLiveAuthWithSpinner(api: LiveFlickr): Promise<{ userId: string; username: string }> {
  const spinner = new Spinner("Checking Flickr connection...");
  spinner.start();
  try {
    const user = await api.checkAuth();
    spinner.stop();
    return user;
  } catch (err) {
    spinner.stop();
    throw err;
  }
}

export function printHelp(): void {
  console.log(`
${c.bold("takeout2flickr")} ${VERSION} — Google Photos Takeout → Flickr, with albums, dates and privacy preserved.

${c.bold("USAGE")}
  takeout2flickr                       Start the guided wizard (best for double-click / first run)
  takeout2flickr wizard                Same guided wizard
  takeout2flickr transfer [options]    Run a transfer non-interactively or from flags
  takeout2flickr extract [options]     Only find & extract Takeout zips
  takeout2flickr auth [options]        Connect your Flickr account (API key + OAuth)
  takeout2flickr verify [options]      Check uploaded items on Flickr (read-only)
  takeout2flickr status [--json]       Show saved state and last transfer status
  takeout2flickr reset [--all]         Clear transfer state (and optionally login/Takeout cache)

${c.bold("TRANSFER OPTIONS")}
  --takeout <path>     Extracted Takeout folder, or folder/file of Takeout .zip parts
                       (repeatable; auto-detects takeout-*.zip in Downloads if omitted)
  --from <date>        Start date: YYYY, YYYY-MM or YYYY-MM-DD (inclusive)
  --to <date>          End date: YYYY, YYYY-MM or YYYY-MM-DD (inclusive)
  --no-videos          Skip videos (photos only)
  --public             Upload as public (default: private; privacy is then verified)
  --concurrency <n>    Parallel uploads, 1-8 (default 3)
  --limit <n>          Upload at most n new items this run (resume/repair is not capped)
  --dry-run            Scan and print the plan; no Flickr calls, no uploads
  --mock-flickr        Offline demo: use an in-memory fake Flickr account
  --yes, -y            Skip the interactive "start transfer?" confirmation
  --no-verify          Skip post-transfer verification
  --delete-after       After a PASSING verification, delete uploaded local Takeout files
                       (needs --confirm-delete unattended, or type DELETE interactively)
  --confirm-delete     Non-interactive confirmation for --delete-after

${c.bold("OTHER OPTIONS")}
  --home <dir>         Override the app data/state directory (default: OS app data folder)
  --key <api-key>      Flickr API key for non-interactive auth
  --secret <secret>    Flickr API secret for non-interactive auth (or FLICKR_API_SECRET)
  --force              Reconnect Flickr even if a saved login works
  --callback <url>     OAuth callback URL (default http://localhost:3000/flickr-callback)
  --no-browser         Do not open a browser (prints the Flickr authorization URL)
  --dir <folder>       extract: folder containing Takeout .zip parts
  --zips <file>        extract: specific zip file(s), repeatable
  --dest <folder>      extract: destination folder
  --json               Machine-readable output for status/verify
  -h, --help           Show help
  -v, --version        Show version

${c.bold("EXAMPLES")}
  takeout2flickr
  takeout2flickr transfer --dry-run --from 2020-01-01 --to 2020-12-31
  takeout2flickr transfer --takeout "C:\\Users\\me\\Downloads\\takeout-2026.zip" --yes
  takeout2flickr transfer --mock-flickr --yes
  takeout2flickr verify
  takeout2flickr extract --dir "C:\\Users\\me\\Downloads"

${c.bold("SAFETY")}
  • Uploads are private by default (is_public=0, is_friend=0, is_family=0) and verified.
  • Only the OAuth "write" permission is requested. This tool never requests or calls
    Flickr delete permissions and never modifies photos or albums it did not create.
  • Existing Flickr albums with the same title are NOT touched; a new album is created.
  • State is append-only/resumable; Ctrl+C is safe and re-running resumes.
  • --delete-after only removes local Takeout files and their sidecars after verification.
    Your Google Photos cloud library is never modified.
`);
}

function printVersion(): void {
  console.log(VERSION);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdExtract(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  ensureDir(paths.stateDir);
  const explicitDir = flagStr(flags, "dir");
  const explicitZips = flagList(flags, "zips");
  let zips: ZipInfo[] = [];
  let zipFolder = "";
  if (explicitZips.length > 0) {
    for (const raw of explicitZips) {
      const p = expandUserPath(raw);
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new CliError(`Zip file not found: ${p}`);
      zips.push({ path: p, name: path.basename(p), size: fs.statSync(p).size });
    }
    zipFolder = "explicit zip files";
  } else if (explicitDir) {
    const dir = expandUserPath(explicitDir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new CliError(`Folder not found: ${dir}`);
    }
    zips = detectTakeoutZips(dir);
    zipFolder = dir;
  } else {
    const downloads = downloadsDirs();
    const found = findTakeoutZipFolder(downloads);
    if (!found) {
      throw new CliError(
        `No .zip files found in your Downloads folders (${downloads.join(", ") || "none"}).\n` +
          `Download your Google Photos Takeout export from ${TAKEOUT_URL} first, or pass --dir <folder>.`
      );
    }
    zips = found.zips;
    zipFolder = found.dir;
    if (!found.takeoutNamed) {
      warn(`No takeout-*.zip names found; using ${zips.length} zip file(s) from ${found.dir}. Pass --dir to choose another folder.`);
    }
    const incomplete = incompleteDownloadWarning(found.dir);
    if (incomplete.length > 0) {
      warn(`Incomplete downloads present (${incomplete.slice(0, 3).join(", ")}). Wait until all parts finish downloading.`);
    }
  }
  if (zips.length === 0) throw new CliError(`No zip files found in ${zipFolder}.`);
  const dest = flagStr(flags, "dest") ? expandUserPath(flagStr(flags, "dest")!) : paths.takeoutDir;
  const manifestFile =
    path.resolve(dest) === path.resolve(paths.takeoutDir)
      ? paths.extractManifestFile
      : path.join(paths.stateDir, `extract-${sha1Short(path.resolve(dest), 8)}.json`);
  info(`Zip folder: ${zipFolder}`);
  info(`Destination: ${dest}`);
  const result = await extractWithProgress(zips, dest, manifestFile);
  console.log(`\nNext: scan or transfer with  --takeout "${path.join(dest, "Takeout")}" (or --takeout "${dest}").`);
  return result.extracted ? 0 : 0;
}

async function cmdAuth(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  ensureDir(paths.stateDir);
  const auth = readAuth(paths.authFile);
  const hasFlagCreds = Boolean(flagStr(flags, "key") || process.env.FLICKR_API_KEY);
  const force = flagBool(flags, "force");

  if (!force && !hasFlagCreds && hasFlickrSession(auth)) {
    try {
      const api = makeLiveApi(auth);
      const user = await checkLiveAuthWithSpinner(api);
      ok(`Already connected to Flickr as ${user.username || user.userId}. Use \`auth --force\` to reconnect.`);
      return 0;
    } catch (err) {
      warn(`Saved Flickr session could not be verified: ${err instanceof Error ? err.message : String(err)}`);
      info("Reconnecting...");
    }
  }

  if (!process.stdin.isTTY && !(flagStr(flags, "key") && (flagStr(flags, "secret") || process.env.FLICKR_API_SECRET))) {
    throw new CliError(
      "Non-interactive auth needs --key <api-key> and --secret <api-secret> (or FLICKR_API_SECRET in the environment)."
    );
  }
  await runAuthFlow(paths, flags, auth, { interactive: Boolean(process.stdin.isTTY) });
  return 0;
}

async function runAuthFlow(
  paths: AppPaths,
  flags: Flags,
  existing: AuthConfig,
  opts: { interactive: boolean; prefill?: boolean }
): Promise<AuthConfig> {
  let apiKey =
    flagStr(flags, "key") ||
    process.env.FLICKR_API_KEY ||
    (existing.flickrApiKey && opts.prefill !== false ? existing.flickrApiKey : "");
  let apiSecret =
    flagStr(flags, "secret") ||
    process.env.FLICKR_API_SECRET ||
    (existing.flickrApiSecret && opts.prefill !== false ? existing.flickrApiSecret : "");

  if (opts.interactive && !flagStr(flags, "key") && !flagStr(flags, "secret") && apiKey && apiSecret) {
    if (!(await confirm(`Use saved Flickr API key ${apiKey.slice(0, 4)}…${apiKey.slice(-4)}?`, true))) {
      apiKey = "";
      apiSecret = "";
    }
  }
  if (!apiKey) {
    if (!opts.interactive) throw new CliError("Missing --key <Flickr API key>.");
    apiKey = (await ask("Flickr API key (Consumer Key):")).trim();
  }
  if (!apiSecret) {
    if (!opts.interactive) throw new CliError("Missing --secret <Flickr API secret> or FLICKR_API_SECRET.");
    apiSecret = (await askHidden("Flickr API secret (hidden while typing):")).trim();
  }
  if (!apiKey || !apiSecret) throw new CliError("Flickr API key and secret are both required.");

  // Save the key/secret only after both are entered. Clear stale tokens so a
  // failed login never leaves an old token paired with a new key.
  const partial: AuthConfig = { flickrApiKey: apiKey, flickrApiSecret: apiSecret };
  writeAuth(paths.authFile, partial);
  const callbackUrl = flagStr(flags, "callback") || DEFAULT_CALLBACK_URL;
  const updated = await authorizeFlickr({
    apiKey,
    apiSecret,
    callbackUrl,
    authFile: paths.authFile,
    existing: partial,
    openBrowser: !flagBool(flags, "no-browser"),
    onStatus: (msg) => step(msg),
  });
  ok(
    `Connected to Flickr as ${updated.flickrUsername || updated.flickrUserId || "your account"}. ` +
      `Saved credentials to ${paths.authFile}`
  );
  return updated;
}

async function cmdTransfer(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  ensureDir(paths.stateDir);
  ensureDir(paths.takeoutDir);

  let from: Date | undefined;
  let to: Date | undefined;
  try {
    from = parseDateInput(flagStr(flags, "from"), false);
    to = parseDateInput(flagStr(flags, "to"), true);
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err));
  }
  if (from && to && from.getTime() > to.getTime()) {
    throw new CliError("Start date (--from) must be on or before end date (--to).");
  }
  const includeVideos = !flagBool(flags, "no-videos");
  const privateUploads = !flagBool(flags, "public");
  const concurrencyRaw = flagStr(flags, "concurrency");
  const concurrency = concurrencyRaw !== undefined ? Number(concurrencyRaw) : 3;
  if (!Number.isFinite(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new CliError("--concurrency must be a number between 1 and 8.");
  }
  const limitRaw = flagStr(flags, "limit");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
    throw new CliError("--limit must be a positive integer.");
  }
  const mock = flagBool(flags, "mock-flickr");
  const dryRun = flagBool(flags, "dry-run");
  const deleteAfter = flagBool(flags, "delete-after");
  const confirmDelete = flagBool(flags, "confirm-delete");
  const noVerify = flagBool(flags, "no-verify");

  if (deleteAfter && noVerify) {
    throw new CliError("--delete-after requires verification; remove --no-verify or drop --delete-after.");
  }

  const inputs = flagList(flags, "takeout");
  const resolved = await resolveRoots(paths, inputs, (msg) => info(msg));
  const { scan, groups: allGroups } = await scanRootsWithSpinner(resolved.roots);
  printFullTakeoutSummary(scan, allGroups);

  const selected = filterGroups(allGroups, { from, to, includeVideos });
  if (selected.length === 0) {
    warn("No Takeout items match the selected dates/video filter.");
    return 1;
  }
  printSelection(selected, "Selected for transfer");

  if (dryRun) {
    ok("Dry run: nothing was uploaded or changed on Flickr.");
    console.log(`  Date range: ${from ? formatDateOnly(from) : "start"} → ${to ? formatDateOnly(to) : "end"}`);
    console.log(`  Uploads will be ${privateUploads ? "private" : "PUBLIC"}; ${includeVideos ? "videos included" : "videos skipped"}.`);
    return 0;
  }

  if (!flagBool(flags, "yes")) {
    if (process.stdin.isTTY) {
      if (!(await confirm("Start this transfer?", true))) {
        info("Canceled. Nothing was uploaded.");
        return 0;
      }
    } else {
      throw new CliError("Refusing to start unattended without --yes. Run with --dry-run first to preview.");
    }
  }

  let api: LiveFlickr | MockFlickr;
  if (mock) {
    warn("MOCK FLICKR MODE: nothing is sent to Flickr; uploads go to an in-memory fake account.");
    api = new MockFlickr();
  } else {
    const auth = readAuth(paths.authFile);
    api = makeLiveApi(auth);
    try {
      const user = await checkLiveAuthWithSpinner(api);
      ok(`Connected to Flickr as ${user.username || user.userId}.`);
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), 2);
    }
  }

  const engine = createTransferEngine({
    paths,
    api,
    groups: selected,
    scanRoots: scan.googlePhotosDirs,
    from,
    to,
    includeVideos,
    privateUploads,
    concurrency,
    limit,
  });
  const progress = new TransferProgress(() => engine.getSnapshot());
  const disposeInterrupt = onInterrupt(() => progress.stop());
  let summary: TransferSummary;
  progress.start();
  try {
    summary = await engine.run();
  } finally {
    progress.stop();
    disposeInterrupt();
  }
  printTransferSummary(summary);

  let exitCode = 0;
  if (summary.fatalError) {
    error(`Transfer stopped: ${summary.fatalError}`);
    exitCode = summary.fatalAuth ? 2 : 1;
  }
  if (summary.failedUploads > 0 || summary.postFailed > 0) exitCode = exitCode || 1;

  let report: VerificationReport | null = null;
  if (!noVerify && !summary.fatalError) {
    const spinner = new Spinner("Verifying uploads on Flickr (read-only)...");
    spinner.start();
    try {
      const entries = readUploadEntries(paths.walFile);
      report = await verifyTransfer({ api, entries, state: loadStateForVerify(paths) });
      spinner.stop();
    } catch (err) {
      spinner.stop();
      throw err;
    }
    printVerification(report);
    if (!report.ok) exitCode = exitCode || 1;
  }

  if (deleteAfter) {
    const eligible =
      !summary.fatalError &&
      summary.failedUploads === 0 &&
      summary.postFailed === 0 &&
      report?.ok === true;
    if (!eligible) {
      error("Local deletion refused: the transfer or verification did not pass. Nothing was deleted.");
      return exitCode || 1;
    }
    if (!confirmDelete) {
      if (!process.stdin.isTTY) {
        error("Refusing unattended local deletion without --confirm-delete. Nothing was deleted.");
        return exitCode || 1;
      }
      warn(
        "This will permanently delete the local Takeout media files and sidecars that were " +
          "verified on Flickr. Your Google Photos cloud library is NOT touched."
      );
      const typed = (await ask("Type DELETE (all caps) to delete the local uploaded files, or press Enter to cancel:")).trim();
      if (typed !== "DELETE") {
        info("Local deletion canceled. The uploaded photos remain on Flickr and local files are untouched.");
        return exitCode;
      }
    }
    const del = deleteUploadedLocalFiles({
      paths,
      groups: selected,
      scanRoots: scan.googlePhotosDirs,
    });
    ok(
      `Deleted ${formatNumber(del.deletedMediaFiles)} local media file(s) and ${formatNumber(del.deletedSidecars)} sidecar(s), ` +
        `freeing ${formatBytes(del.bytesFreed)}.`
    );
    if (del.groupsNotUploaded > 0) {
      info(`${del.groupsNotUploaded} group(s) were not uploaded and were left untouched.`);
    }
    if (del.skippedOutsideRoots > 0) {
      warn(`${del.skippedOutsideRoots} path(s) were outside the scanned Takeout folders and were left untouched.`);
    }
  }
  return exitCode;
}

async function cmdVerify(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  ensureDir(paths.stateDir);
  const entries = readUploadEntries(paths.walFile);
  if (entries.length === 0) {
    if (flagBool(flags, "json")) {
      console.log(JSON.stringify({ ok: true, required: 0, note: "No uploaded entries in state." }, null, 2));
    } else {
      info("Nothing to verify yet — no completed uploads are recorded in state.");
    }
    return 0;
  }
  const auth = readAuth(paths.authFile);
  const api = makeLiveApi(auth);
  if (!flagBool(flags, "json")) {
    try {
      const user = await checkLiveAuthWithSpinner(api);
      ok(`Connected to Flickr as ${user.username || user.userId}.`);
    } catch (err) {
      throw new CliError(err instanceof Error ? err.message : String(err), 2);
    }
  }
  const spinner = new Spinner(`Verifying ${formatNumber(entries.length)} uploaded item(s) on Flickr (read-only)...`);
  if (!flagBool(flags, "json")) spinner.start();
  let report: VerificationReport;
  try {
    report = await verifyTransfer({ api, entries, state: loadStateForVerify(paths) });
  } finally {
    if (!flagBool(flags, "json")) spinner.stop();
  }
  if (flagBool(flags, "json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printVerification(report);
  }
  return report.ok ? 0 : 1;
}

async function cmdStatus(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  const auth = readAuth(paths.authFile);
  const uploads = readUploadEntries(paths.walFile);
  const state = readJson<TransferState | null>(paths.stateFile, null);
  const status = readJson<Record<string, unknown> | null>(paths.statusFile, null);
  const failed = readJson<Record<string, unknown>>(paths.failedFile, {});
  const postFailed = readJson<Record<string, unknown>>(paths.postFailedFile, {});
  const manifest = readJson<{ zips?: unknown[]; extractedTo?: string; completedAt?: string } | null>(
    paths.extractManifestFile,
    null
  );
  const report = {
    version: VERSION,
    home: paths.home,
    paths: {
      authFile: paths.authFile,
      stateDir: paths.stateDir,
      walFile: paths.walFile,
      takeoutDir: paths.takeoutDir,
    },
    auth: {
      connected: hasFlickrSession(auth),
      username: auth.flickrUsername || null,
      userId: auth.flickrUserId || null,
      apiKeySaved: hasFlickrCredentials(auth),
    },
    uploads: {
      completedEntries: uploads.length,
      distinctGroups: loadUploadMap(paths.walFile).size,
      failed: Object.keys(failed).length,
      postFailed: Object.keys(postFailed).length,
    },
    state: state
      ? {
          startedAt: state.startedAt,
          firstUploadAt: state.firstUploadAt || null,
          lastRunAt: state.lastRunAt || null,
          albumsMapped: Object.keys(state.albums || {}).length,
        }
      : null,
    extraction: manifest
      ? {
          zipCount: Array.isArray(manifest.zips) ? manifest.zips.length : 0,
          extractedTo: manifest.extractedTo,
          completedAt: manifest.completedAt,
        }
      : null,
    lastRun: status,
  };
  if (flagBool(flags, "json")) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  section("takeout2flickr status");
  console.log(`  App data:      ${paths.home}`);
  console.log(
    `  Flickr login:  ${report.auth.connected ? c.green("connected") : c.yellow("not connected")}` +
      (report.auth.username ? ` as ${report.auth.username}` : "")
  );
  console.log(`  Completed:     ${formatNumber(uploads.length)} uploaded item(s) recorded`);
  console.log(`  Failures:      ${formatNumber(report.uploads.failed)} upload, ${formatNumber(report.uploads.postFailed)} metadata`);
  if (state) {
    console.log(`  Transfer:      started ${state.startedAt}${state.lastRunAt ? `, last run ${state.lastRunAt}` : ""}`);
    const albumCount = Object.keys(state.albums || {}).length;
    console.log(`  Albums mapped: ${albumCount}`);
  } else {
    console.log("  Transfer:      not started yet");
  }
  if (manifest) {
    console.log(`  Takeout zips:  ${Array.isArray(manifest.zips) ? manifest.zips.length : 0} part(s) extracted ${manifest.completedAt || ""}`);
  }
  if (status) {
    console.log(
      `  Last run:      phase=${String(status.phase)} ${formatNumber(Number(status.done) || 0)}/${formatNumber(Number(status.total) || 0)}` +
        ` uploaded=${formatNumber(Number(status.uploaded) || 0)} failed=${formatNumber(Number(status.failed) || 0)}` +
        (status.lastError ? c.red(`  ${String(status.lastError)}`) : "")
    );
    console.log(`                 updated ${String(status.updatedAt || "")}`);
  }
  return 0;
}

async function cmdReset(flags: Flags): Promise<number> {
  const paths = getPathsFromFlags(flags);
  const all = flagBool(flags, "all");
  const yes = flagBool(flags, "yes");
  const items = [
    `${paths.stateDir} (resume state, WAL, failed lists, status)`,
    ...(all ? [paths.authFile + " (saved Flickr login)", paths.takeoutDir + " (extracted Takeout files)"] : []),
  ];
  if (!yes) {
    if (!process.stdin.isTTY) {
      throw new CliError("Refusing to reset without --yes.");
    }
    console.log("This will remove:");
    for (const it of items) console.log(`  • ${it}`);
    if (all) {
      warn("--all removes your saved Flickr login and extracted Takeout files. Your Flickr photos and Google Photos library are NOT touched.");
      const typed = (await ask("Type RESET to continue, or press Enter to cancel:")).trim();
      if (typed !== "RESET") {
        info("Reset canceled.");
        return 0;
      }
    } else if (!(await confirm("Clear transfer state? Uploaded photos stay on Flickr; re-running will re-upload items.", false))) {
      info("Reset canceled.");
      return 0;
    }
  }
  try {
    fs.rmSync(paths.stateDir, { recursive: true, force: true });
    if (all) {
      fs.rmSync(paths.authFile, { force: true });
      fs.rmSync(paths.takeoutDir, { recursive: true, force: true });
    }
  } catch (err) {
    throw new CliError(`Could not reset everything: ${err instanceof Error ? err.message : String(err)}`);
  }
  ok(all ? "Removed saved state, Flickr login and extracted Takeout files." : "Removed transfer state. Flickr login and extracted Takeout files were kept.");
  return 0;
}

// ---------------------------------------------------------------------------
// Guided wizard
// ---------------------------------------------------------------------------

function wizardTakeoutGuide(): void {
  console.log(`  How to get your Google Photos into a Takeout export:
    ${c.bold("1.")} Open ${c.cyan(TAKEOUT_URL)} and sign in to your Google account.
    ${c.bold("2.")} Click ${c.bold("Deselect all")}, then tick only ${c.bold("Google Photos")}.
    ${c.bold("3.")} Click Next → choose ${c.bold(".zip")}, ${c.bold("Export once")} and a size (2 GB works well).
    ${c.bold("4.")} Download every part (takeout-….zip) into your Downloads folder.
    ${c.bold("5.")} Come back here — the wizard detects and extracts them for you.`);
}

async function openTakeoutSite(): Promise<void> {
  info("Opening takeout.google.com in your browser...");
  openInBrowser(TAKEOUT_URL);
  wizardTakeoutGuide();
  await pressEnter("Press Enter after you have downloaded the Takeout zip(s)...");
}

async function wizardTakeout(paths: AppPaths): Promise<{ scan: ScanResult; groups: UploadGroup[] } | null> {
  for (;;) {
    section("Step 1 of 5 — Google Photos Takeout");
    const downloads = downloadsDirs();
    const zipInfo = findTakeoutZipFolder(downloads);
    const prevOk = looksExtractedTakeout(paths.takeoutDir);

    if (zipInfo) {
      const label = zipInfo.takeoutNamed ? "Takeout zip(s)" : "zip file(s)";
      console.log(`  Found ${c.bold(String(zipInfo.zips.length))} ${label} in ${zipInfo.dir} — ${formatZipList(zipInfo.zips)}`);
      const incomplete = incompleteDownloadWarning(zipInfo.dir);
      if (incomplete.length > 0) {
        warn(`These look incomplete: ${incomplete.slice(0, 4).join(", ")}. Wait for downloads to finish.`);
      }
      if (!zipInfo.takeoutNamed) {
        warn("Their names do not contain \"takeout\". Make sure these are your Google Photos export parts.");
      }
    } else {
      console.log(
        `  ${c.yellow("No Takeout zips found")} in your Downloads folders` +
          (downloads.length ? ` (${downloads.join(", ")})` : "") +
          "."
      );
      console.log("");
      wizardTakeoutGuide();
    }
    if (prevOk) {
      console.log(`\n  ${c.green("✓")} A previously extracted Takeout is available at:\n    ${paths.takeoutDir}`);
    }

    const options: Array<{ label: string; value: string; hint?: string }> = [];
    if (zipInfo) options.push({ label: "Extract the zip file(s) found in Downloads", value: "extract", hint: formatZipList(zipInfo.zips) });
    if (prevOk) options.push({ label: "Use the previously extracted Takeout", value: "prev", hint: paths.takeoutDir });
    options.push({ label: "Enter a folder or .zip path manually", value: "manual" });
    options.push({ label: zipInfo ? "Rescan Downloads" : "Rescan Downloads", value: "rescan" });
    options.push({ label: "Open takeout.google.com in my browser", value: "open" });
    options.push({ label: "Exit", value: "exit" });

    const choice = await choose("What would you like to do?", options, 0);
    if (choice === "exit") return null;
    if (choice === "rescan") continue;
    if (choice === "open") {
      await openTakeoutSite();
      continue;
    }

    let roots: string[];
    if (choice === "extract") {
      if (!zipInfo) continue;
      if (!zipInfo.takeoutNamed) {
        if (!(await confirm("These zip files do not look like Takeout exports. Try extracting them anyway?", false))) {
          continue;
        }
      }
      const incomplete = incompleteDownloadWarning(zipInfo.dir);
      if (incomplete.length > 0) {
        if (!(await confirm("Some downloads look incomplete. Extract anyway?", false))) continue;
      }
      try {
        await extractWithProgress(zipInfo.zips, paths.takeoutDir, paths.extractManifestFile);
      } catch (err) {
        error(`Extraction failed: ${err instanceof Error ? err.message : String(err)}`);
        await pressEnter("Press Enter to try another option...");
        continue;
      }
      roots = [paths.takeoutDir];
    } else if (choice === "prev") {
      roots = [paths.takeoutDir];
    } else {
      const raw = await ask("Path to the extracted Takeout folder or a Takeout .zip file:");
      if (!raw.trim()) continue;
      try {
        const resolved = await resolveRoots(paths, [raw], (msg) => info(msg));
        roots = resolved.roots;
      } catch (err) {
        error(err instanceof Error ? err.message : String(err));
        await pressEnter("Press Enter to try again...");
        continue;
      }
    }

    try {
      const result = await scanRootsWithSpinner(roots);
      printFullTakeoutSummary(result.scan, result.groups);
      if (result.groups.length === 0) {
        warn("No supported photos or videos were found in that Takeout folder.");
        if (await confirm("Choose another Takeout source?", true)) continue;
        return null;
      }
      return result;
    } catch (err) {
      error(`Could not read that Takeout folder: ${err instanceof Error ? err.message : String(err)}`);
      await pressEnter("Press Enter to try another option...");
    }
  }
}

function wizardFlickrGuide(callbackUrl: string): void {
  console.log(`  Flickr needs a free API key (takes about 2 minutes, one time):
    ${c.bold("1.")} Open ${c.cyan(FLICKR_APP_CREATE_URL)}
    ${c.bold("2.")} Choose ${c.bold("Apply for a Non-Commercial Key")} (or commercial if it applies to you).
    ${c.bold("3.")} App name: ${c.bold("Takeout2Flickr")} — description: ${c.bold("Transfer my Google Photos Takeout to Flickr")}.
    ${c.bold("4.")} Accept the terms and submit; copy the ${c.bold("Key")} and ${c.bold("Secret")}.
    ${c.bold("5.")} On the app's page, set the Callback URL to ${c.cyan(callbackUrl)} (the wizard is already listening there).
    ${c.gray("Only the write permission is requested — never delete permission.")}`);
}

async function wizardFlickr(paths: AppPaths, flags: Flags): Promise<LiveFlickr | null> {
  for (;;) {
    section("Step 2 of 5 — Connect Flickr");
    const auth = readAuth(paths.authFile);
    if (hasFlickrSession(auth)) {
      const api = new LiveFlickr(auth);
      try {
        const user = await checkLiveAuthWithSpinner(api);
        ok(`Connected to Flickr as ${user.username ? c.bold(user.username) : c.bold(user.userId)}.`);
        if (await confirm("Use this Flickr account?", true)) return api;
      } catch (err) {
        warn(`Saved Flickr login could not be verified: ${err instanceof Error ? err.message : String(err)}`);
        info("Let's reconnect your Flickr account.");
      }
    }

    wizardFlickrGuide(flagStr(flags, "callback") || DEFAULT_CALLBACK_URL);
    console.log("");
    info("Photos are uploaded privately by default. Flickr Pro is recommended for large libraries and videos.");
    info("For large libraries, Flickr Pro removes free-account limits; the tool works with either, within Flickr's limits.");
    console.log("");

    try {
      await runAuthFlow(paths, flags, readAuth(paths.authFile), {
        interactive: true,
        prefill: true,
      });
      const updated = readAuth(paths.authFile);
      if (hasFlickrSession(updated)) {
        return new LiveFlickr(updated);
      }
    } catch (err) {
      error(`Flickr login failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!(await confirm("Try Flickr login again?", true))) {
      return null;
    }
  }
}

async function wizardOptions(
  allGroups: UploadGroup[]
): Promise<{ from?: Date; to?: Date; includeVideos: boolean; privateUploads: boolean; selected: UploadGroup[] } | null> {
  for (;;) {
    section("Step 3 of 5 — Choose what to transfer");
    console.log(`  Your Takeout contains ${formatNumber(allGroups.length)} logical item(s).`);
    console.log(`  Press Enter to keep the defaults. Dates are based on when each photo was taken.\n`);

    let from: Date | undefined;
    let to: Date | undefined;
    for (;;) {
      const fromRaw = await ask("Start date (YYYY-MM-DD, or blank for the earliest photo):", { allowEmpty: true });
      try {
        from = parseDateInput(fromRaw, false);
        break;
      } catch (err) {
        warn(err instanceof Error ? err.message : String(err));
      }
    }
    for (;;) {
      const toRaw = await ask("End date (YYYY-MM-DD, or blank for the latest photo):", { allowEmpty: true });
      try {
        to = parseDateInput(toRaw, true);
        break;
      } catch (err) {
        warn(err instanceof Error ? err.message : String(err));
      }
    }
    if (from && to && from.getTime() > to.getTime()) {
      warn("The start date must be on or before the end date. Let's try again.");
      continue;
    }

    const includeVideos = await confirm("Include videos? (Flickr limits apply; recommended only with enough quota)", true);
    const privateUploads = await confirm("Keep uploaded photos private? (strongly recommended)", true);
    if (!privateUploads) {
      warn("Public uploads are visible to everyone on Flickr. You can make them private later in Flickr.");
    }

    const selected = filterGroups(allGroups, { from, to, includeVideos });
    if (selected.length === 0) {
      warn("No Takeout items match those filters.");
      if (await confirm("Change the date range or video choice?", true)) continue;
      return null;
    }
    console.log("");
    printSelection(selected, "Selected for transfer");
    console.log(
      `\n  ${c.gray("Dates:")} ${from ? formatDateOnly(from) : "earliest"} → ${to ? formatDateOnly(to) : "latest"}   ` +
        `${c.gray("Videos:")} ${includeVideos ? "included" : "skipped"}   ` +
        `${c.gray("Privacy:")} ${privateUploads ? "private" : c.yellow("PUBLIC")}`
    );
    if (await confirm("Start this transfer?", true)) {
      return { from, to, includeVideos, privateUploads, selected };
    }
    if (!(await confirm("Change the options?", true))) return null;
  }
}

async function wizardWithFlags(flags: Flags): Promise<number> {
  banner();
  const paths = getPathsFromFlags(flags);
  ensureDir(paths.stateDir);
  ensureDir(paths.takeoutDir);

  const source = await wizardTakeout(paths);
  if (!source) {
    info("Wizard stopped. Nothing was uploaded or deleted.");
    return 0;
  }
  const { scan, groups: allGroups } = source;

  const api = await wizardFlickr(paths, flags);
  if (!api) {
    info("Wizard stopped before transferring. Nothing was uploaded or deleted.");
    return 0;
  }

  const options = await wizardOptions(allGroups);
  if (!options) {
    info("Wizard stopped. Nothing was uploaded or deleted.");
    return 0;
  }

  section("Step 4 of 5 — Transfer to Flickr");
  info("Uploads start private. Dates, year tags, albums (and GPS where present) are applied right after each upload.");
  info("Safe to stop with Ctrl+C at any time — run the wizard again to resume where it left off.");
  console.log("");

  const engine = createTransferEngine({
    paths,
    api,
    groups: options.selected,
    scanRoots: scan.googlePhotosDirs,
    from: options.from,
    to: options.to,
    includeVideos: options.includeVideos,
    privateUploads: options.privateUploads,
    concurrency: 3,
  });
  const progress = new TransferProgress(() => engine.getSnapshot());
  const disposeInterrupt = onInterrupt(() => progress.stop());
  let summary: TransferSummary;
  progress.start();
  try {
    summary = await engine.run();
  } finally {
    progress.stop();
    disposeInterrupt();
  }
  printTransferSummary(summary);

  section("Step 5 of 5 — Verify and finish");
  let report: VerificationReport | null = null;
  if (!summary.fatalError) {
    const spinner = new Spinner("Verifying your uploads on Flickr (read-only)...");
    spinner.start();
    try {
      const entries = readUploadEntries(paths.walFile);
      report = await verifyTransfer({ api, entries, state: loadStateForVerify(paths) });
      spinner.stop();
    } catch (err) {
      spinner.stop();
      error(`Verification could not finish: ${err instanceof Error ? err.message : String(err)}`);
      error("Your uploads are saved; you can check later with `takeout2flickr verify`.");
    }
    if (report) printVerification(report);
  } else {
    error(`Transfer stopped early: ${summary.fatalError}`);
    if (summary.fatalAuth) {
      error("Flickr rejected the login. Re-run the wizard or `takeout2flickr auth` to reconnect, then run the wizard again.");
    }
  }

  const allGood =
    Boolean(report?.ok) &&
    !summary.fatalError &&
    summary.failedUploads === 0 &&
    summary.postFailed === 0;

  if (allGood && report?.ok) {
    console.log("");
    const wantDelete = await confirm(
      "Delete the local Takeout media files that were just verified on Flickr?\n" +
        "  (Your Google Photos cloud library is NOT touched. Only the local extracted files are removed.)",
      false
    );
    if (wantDelete) {
      console.log("");
      warn("This permanently deletes the local copies and sidecars in the Takeout folder that were uploaded and verified.");
      const typed = (await ask("Type DELETE (all caps) to confirm, or press Enter to keep the files:")).trim();
      if (typed === "DELETE") {
        const del = deleteUploadedLocalFiles({
          paths,
          groups: options.selected,
          scanRoots: scan.googlePhotosDirs,
        });
        ok(
          `Deleted ${formatNumber(del.deletedMediaFiles)} local media file(s) and ${formatNumber(del.deletedSidecars)} sidecar(s), ` +
            `freeing ${formatBytes(del.bytesFreed)}.`
        );
        if (del.groupsNotUploaded > 0) {
          info(`${formatNumber(del.groupsNotUploaded)} item(s) were not uploaded and were left untouched.`);
        }
      } else {
        info("Cleanup canceled — all local files were kept.");
      }
    } else {
      info("Your local Takeout files were kept.");
    }
  } else if (report && !report.ok) {
    warn("Local cleanup is not offered until verification passes. Re-run `takeout2flickr verify` after fixing issues; for videos still processing, wait a few minutes.");
  }

  console.log("");
  if (allGood) {
    ok("All done! Your photos are on Flickr, and the transfer was verified.");
  } else {
    warn("Finished with issues. See the messages above, then re-run the wizard or `takeout2flickr verify`.");
  }
  console.log(`  State and login: ${paths.home}`);
  console.log(`  Review your photos on Flickr: https://www.flickr.com/photos/${readAuth(paths.authFile).flickrUserId || "me"}`);
  return allGood ? 0 : 1;
}

export interface CliResult {
  exitCode: number;
}

export async function runCli(argv: string[]): Promise<CliResult> {
  const parsed: ParsedCli = parseArgs(argv);
  const { flags } = parsed;
  const command = parsed.command;

  if (flagBool(flags, "version") && !command) {
    printVersion();
    return { exitCode: 0 };
  }
  if (flagBool(flags, "help") && !command) {
    printHelp();
    return { exitCode: 0 };
  }

  try {
    switch (command) {
      case "help":
        printHelp();
        return { exitCode: 0 };
      case "version":
        printVersion();
        return { exitCode: 0 };
      case "extract":
        return { exitCode: await cmdExtract(flags) };
      case "auth":
        return { exitCode: await cmdAuth(flags) };
      case "transfer":
        return { exitCode: await cmdTransfer(flags) };
      case "verify":
        return { exitCode: await cmdVerify(flags) };
      case "status":
        return { exitCode: await cmdStatus(flags) };
      case "reset":
        return { exitCode: await cmdReset(flags) };
      case "wizard":
        return { exitCode: await wizardWithFlags(flags) };
      case undefined:
        if (parsed.positionals.length > 0) {
          error(`Unknown command: ${parsed.positionals[0]}`);
          printHelp();
          return { exitCode: 1 };
        }
        if (flagBool(flags, "help")) {
          printHelp();
          return { exitCode: 0 };
        }
        if (flagBool(flags, "version")) {
          printVersion();
          return { exitCode: 0 };
        }
        if (!process.stdin.isTTY) {
          printHelp();
          return { exitCode: 1 };
        }
        return { exitCode: await wizardWithFlags(flags) };
      default:
        error(`Unknown command: ${command}`);
        printHelp();
        return { exitCode: 1 };
    }
  } catch (err) {
    if (err instanceof CliError) {
      error(err.message);
      return { exitCode: err.exitCode };
    }
    const message = err instanceof Error ? err.message : String(err);
    error(message);
    if (process.env.TAKEOUT2FLICKR_DEBUG === "1" && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    return { exitCode: 1 };
  }
}

export { wizardWithFlags };
