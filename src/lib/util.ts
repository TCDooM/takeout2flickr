import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function appendLine(file: string, line: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, line + "\n");
}

export function readLines(file: string): string[] {
  try {
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function sha1Short(input: string, length = 12): string {
  return crypto.createHash("sha1").update(input).digest("hex").slice(0, length);
}

export function fileSha1(file: string): string {
  const hash = crypto.createHash("sha1");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export interface ErrInfo {
  code?: number;
  status?: number;
  msg: string;
  lower: string;
}

export function errInfo(err: unknown): ErrInfo {
  const e = err as { message?: string; cause?: Record<string, unknown>; code?: number; status?: number };
  const cause = e?.cause;
  const statusRaw = cause?.status ?? cause?.statusCode ?? e?.status;
  const status = statusRaw ? Number(statusRaw) : undefined;
  let code: number | undefined;
  if (cause && typeof cause.code === "number") code = cause.code;
  else if (typeof e?.code === "number") code = e.code;
  let causeDesc = "";
  if (cause) {
    if (status) causeDesc = ` / HTTP ${status}`;
    else if (cause.message) causeDesc = " / " + String(cause.message);
  }
  const msg = `${e?.message ? e.message : String(err)}${causeDesc}`;
  return { code, status, msg, lower: msg.toLowerCase() };
}

export function isRateLimit(err: unknown): boolean {
  const { lower, code, status } = errInfo(err);
  return (
    status === 429 ||
    lower.includes("rate limit") ||
    lower.includes("too many") ||
    lower.includes("http 429") ||
    code === 105
  );
}

export function isAuthError(err: unknown): boolean {
  const { code, lower } = errInfo(err);
  if (code && [96, 97, 98, 99, 100, 108, 109].includes(code)) return true;
  return (
    lower.includes("authentication error") ||
    lower.includes("invalid api key") ||
    (lower.includes("oauth") && lower.includes("token"))
  );
}

export function isPermanentUploadError(err: unknown): boolean {
  const { lower, status } = errInfo(err);
  return (
    status === 413 ||
    lower.includes("filetype was not recognised") ||
    lower.includes("file type was not recognised") ||
    lower.includes("not recognised") ||
    lower.includes("invalid file") ||
    lower.includes("not a valid") ||
    lower.includes("file is empty") ||
    lower.includes("unsupported") ||
    lower.includes("entity too large") ||
    lower.includes("payload too large")
  );
}

export function isDuplicateAlbumError(err: unknown): boolean {
  const { lower } = errInfo(err);
  return (
    lower.includes("already in") ||
    lower.includes("already exists in") ||
    lower.includes("already been added") ||
    lower.includes("photo is already in")
  );
}

export function formatFlickrDate(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export function tagYearFor(date: Date): string {
  return String(date.getUTCFullYear());
}

export function normalizeTitleForMatch(name: string): string {
  const base = path.basename(name);
  return base.replace(/\(\d+\)(?=\.[^.]+$)/, "").toLowerCase();
}

/**
 * Parse a user-entered date. Bare dates are interpreted in local time so
 * "2021-01-01" covers the whole local calendar day, matching what users expect.
 * Supports YYYY, YYYY-MM and YYYY-MM-DD.
 */
export function parseDateInput(value: string | undefined, endOfDay: boolean): Date | undefined {
  const v = (value || "").trim();
  if (!v) return undefined;
  let m = /^(\d{4})$/.exec(v);
  if (m) {
    const y = Number(m[1]);
    return endOfDay
      ? new Date(y, 11, 31, 23, 59, 59, 999)
      : new Date(y, 0, 1, 0, 0, 0, 0);
  }
  m = /^(\d{4})-(\d{2})$/.exec(v);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) throw new Error(`Invalid month in date: ${v}`);
    return endOfDay
      ? new Date(y, mo, 0, 23, 59, 59, 999)
      : new Date(y, mo - 1, 1, 0, 0, 0, 0);
  }
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const date = endOfDay
      ? new Date(y, mo - 1, d, 23, 59, 59, 999)
      : new Date(y, mo - 1, d, 0, 0, 0, 0);
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
      throw new Error(`Invalid calendar date: ${v}`);
    }
    return date;
  }
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date "${v}". Use YYYY, YYYY-MM or YYYY-MM-DD.`);
  }
  if (endOfDay) parsed.setHours(23, 59, 59, 999);
  return parsed;
}

export function formatDateOnly(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function parseArgs(argv: string[]): {
  command?: string;
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
} {
  const flags: Record<string, string | boolean | string[]> = {};
  const positionals: string[] = [];
  let command: string | undefined;
  const multi = new Set(["takeout", "zips"]);
  const boolOnly = new Set([
    "help",
    "version",
    "yes",
    "dry-run",
    "public",
    "no-videos",
    "mock-flickr",
    "repair",
    "albums",
    "no-wait-videos",
    "transcode-large",
    "no-browser",
    "json",
    "keep-going",
    "delete-after",
    "confirm-delete",
    "no-verify",
    "all",
    "force",
    "no-pause",
    "mock",
    "extract",
    "no-extract",
    "verbose",
    "plain",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-v") {
      flags.version = true;
      continue;
    }
    if (arg === "-y") {
      flags.yes = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const rawName = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      const name = rawName;
      if (boolOnly.has(name)) {
        flags[name] = true;
        continue;
      }
      let value: string | undefined;
      if (eq >= 0) value = arg.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) value = argv[++i];
      if (value === undefined) {
        flags[name] = true;
        continue;
      }
      if (multi.has(name)) {
        const existing = flags[name];
        if (Array.isArray(existing)) existing.push(value);
        else flags[name] = [value];
      } else {
        flags[name] = value;
      }
      continue;
    }
    if (!command && positionals.length === 0 && ["transfer", "verify", "status", "reset", "auth", "extract", "wizard", "help", "version"].includes(arg)) {
      command = arg;
    } else {
      positionals.push(arg);
    }
  }
  return { command, flags, positionals };
}

export function flagStr(flags: Record<string, string | boolean | string[]>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

export function flagNum(flags: Record<string, string | boolean | string[]>, name: string): number | undefined {
  const s = flagStr(flags, name);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function flagList(flags: Record<string, string | boolean | string[]>, name: string): string[] {
  const v = flags[name];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [v];
  return [];
}

export function flagBool(flags: Record<string, string | boolean | string[]>, name: string): boolean {
  return flags[name] === true || flags[name] === "true" || flags[name] === "1";
}
