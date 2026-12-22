import * as readlinePromises from "node:readline/promises";
import * as readline from "node:readline";
import { spawn } from "node:child_process";

const COLOR = Boolean(process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb");
const useColor = (code: number, s: string) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: (s: string) => useColor(1, s),
  dim: (s: string) => useColor(2, s),
  red: (s: string) => useColor(31, s),
  green: (s: string) => useColor(32, s),
  yellow: (s: string) => useColor(33, s),
  blue: (s: string) => useColor(34, s),
  magenta: (s: string) => useColor(35, s),
  cyan: (s: string) => useColor(36, s),
  gray: (s: string) => useColor(90, s),
  white: (s: string) => useColor(97, s),
};

export function write(s: string): void {
  process.stdout.write(s);
}
export function info(msg: string): void {
  console.log(`${c.cyan("i")} ${msg}`);
}
export function ok(msg: string): void {
  console.log(`${c.green("✓")} ${msg}`);
}
export function warn(msg: string): void {
  console.log(`${c.yellow("!")} ${msg}`);
}
export function error(msg: string): void {
  console.error(`${c.red("x")} ${msg}`);
}
export function step(msg: string): void {
  console.log(`${c.cyan(">")} ${msg}`);
}

export function banner(): void {
  const lines = [
    "  ______          __                    ____        ______ __ _ _      ",
    " /_  __/__ ____  / /_____  ____  __ __ / / /_       / __/ // / (_)____/ /__",
    "  / / / _ `/ _ \\/ __/ __ \\/ __ \\/ // //_/ __/      / /_/ // /_/ / ___/  '_/",
    " /_/  \\_,_/ .__/\\__/\\____/ /_/ /\\_,(_)_/\\__/      /__/\\__,_/_/_/ /__/_/\\_\\ ",
    "         /_/                  /___/                                      ",
  ];
  console.log("");
  for (const line of lines) console.log(c.cyan(line));
  console.log("");
  console.log(`  ${c.bold("Google Photos Takeout")}  →  ${c.bold("Flickr")}`);
  console.log(`  ${c.gray("Albums, dates, tags and privacy preserved. Resumable. Nothing deleted.")}`);
  console.log("");
}

export function section(title: string): void {
  const width = Math.min(68, Math.max(40, title.length + 8));
  console.log("\n" + c.cyan("─".repeat(width)));
  console.log(c.bold("  " + title));
  console.log(c.cyan("─".repeat(width)) + "\n");
}

export function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / Math.pow(1024, i);
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width <= 3) return text.slice(0, width);
  return text.slice(0, width - 1) + "…";
}

function ensureInteractive(): void {
  if (!process.stdin.isTTY) {
    throw new Error(
      "This prompt needs an interactive terminal. Re-run from a terminal or pass CLI flags with --yes."
    );
  }
}

export async function ask(
  question: string,
  opts: { default?: string; allowEmpty?: boolean; hint?: string } = {}
): Promise<string> {
  ensureInteractive();
  const suffix = opts.default ? c.gray(` [${opts.default}]`) : "";
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${c.cyan("?")} ${question}${suffix} `);
    const trimmed = answer.trim();
    if (trimmed) return trimmed;
    if (opts.default !== undefined) return opts.default;
    if (opts.allowEmpty) return "";
    return "";
  } finally {
    rl.close();
  }
}

export async function askHidden(question: string): Promise<string> {
  ensureInteractive();
  process.stdout.write(`${c.cyan("?")} ${question} `);
  return new Promise<string>((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = "";
    const cleanup = () => {
      process.stdin.removeListener("keypress", onKey);
      try {
        process.stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // ignore
      }
      process.stdin.pause();
    };
    const onKey = (str: string | undefined, key: readline.Key | undefined) => {
      if (key?.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        process.exit(130);
      }
      if (key?.name === "return" || key?.name === "enter") {
        cleanup();
        process.stdout.write("\n");
        resolve(value);
        return;
      }
      if (key?.name === "backspace") {
        if (value.length > 0) {
          value = value.slice(0, -1);
          process.stdout.write("\b \b");
        }
        return;
      }
      if (key?.name === "escape") {
        cleanup();
        process.stdout.write("\n");
        resolve("");
        return;
      }
      if (str && !key?.ctrl && !key?.meta) {
        value += str;
        process.stdout.write("*");
      }
    };
    process.stdin.on("keypress", onKey);
  });
}

export async function confirm(question: string, defaultYes = true): Promise<boolean> {
  ensureInteractive();
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${c.cyan("?")} ${question} ${c.gray(hint)} `);
    const t = answer.trim().toLowerCase();
    if (!t) return defaultYes;
    return t === "y" || t === "yes" || t === "כן";
  } finally {
    rl.close();
  }
}

export async function choose<T>(
  question: string,
  options: Array<{ label: string; value: T; hint?: string }>,
  defaultIndex = 0
): Promise<T> {
  ensureInteractive();
  console.log(`${c.cyan("?")} ${question}`);
  options.forEach((opt, i) => {
    const marker = i === defaultIndex ? c.green(">") : " ";
    console.log(`  ${marker} ${i + 1}. ${opt.label}${opt.hint ? c.gray("  " + opt.hint) : ""}`);
  });
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = await rl.question(`  ${c.gray(`Choose 1-${options.length} [${defaultIndex + 1}]`)}: `);
      const raw = answer.trim();
      const idx = raw === "" ? defaultIndex : parseInt(raw, 10) - 1;
      if (Number.isInteger(idx) && idx >= 0 && idx < options.length) return options[idx].value;
      console.log(c.yellow(`  Please enter a number between 1 and ${options.length}.`));
    }
  } finally {
    rl.close();
  }
}

export async function pressEnter(message = "Press Enter to continue..."): Promise<void> {
  if (!process.stdin.isTTY) return;
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await rl.question(`\n${c.gray(message)}`);
  } finally {
    rl.close();
  }
}

export class Spinner {
  private timer: NodeJS.Timeout | undefined;
  private frame = 0;
  private text: string;
  private readonly frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  private started = false;

  constructor(text: string) {
    this.text = text;
  }

  start(): void {
    if (!process.stdout.isTTY) {
      console.log(`… ${this.text}`);
      return;
    }
    this.started = true;
    process.stdout.write("\x1b[?25l");
    this.timer = setInterval(() => this.render(), 100);
    this.render();
  }

  setText(text: string): void {
    this.text = text;
    if (!process.stdout.isTTY) return;
    this.render();
  }

  private render(): void {
    const width = process.stdout.columns || 100;
    const line = truncate(`  ${this.frames[this.frame++ % this.frames.length]} ${this.text}`, width - 1);
    process.stdout.write(`\r\x1b[2K${c.cyan(line)}`);
  }

  stop(finalText?: string): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (process.stdout.isTTY) {
      if (this.started) {
        process.stdout.write("\r\x1b[2K");
        process.stdout.write("\x1b[?25h");
      }
    }
    if (finalText) console.log(finalText);
  }
}

export class SimpleProgress {
  private lastPrint = 0;
  private lastPct = -1;
  private startedAt = Date.now();
  constructor(
    private label: string,
    private total: number
  ) {}

  update(done: number, extra = ""): void {
    const now = Date.now();
    const pct = this.total > 0 ? Math.floor((done / this.total) * 100) : 0;
    if (!process.stdout.isTTY) {
      if (pct >= this.lastPct + 20 || done === this.total) {
        this.lastPct = pct;
        console.log(`  ${this.label}: ${formatNumber(done)}${this.total ? "/" + formatNumber(this.total) : ""}${extra ? " " + extra : ""}`);
      }
      return;
    }
    if (now - this.lastPrint < 100 && done !== this.total) return;
    this.lastPrint = now;
    const width = process.stdout.columns || 100;
    const barWidth = Math.max(12, Math.min(30, width - 60));
    const ratio = this.total > 0 ? Math.min(1, done / this.total) : 0;
    const filled = Math.round(ratio * barWidth);
    const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
    const elapsed = (now - this.startedAt) / 1000;
    const line = `  ${this.label} [${bar}] ${String(pct).padStart(3)}%  ${formatNumber(done)}${this.total ? "/" + formatNumber(this.total) : ""}${extra ? "  " + extra : ""}  ${formatDuration(elapsed)}`;
    process.stdout.write(`\r\x1b[2K${truncate(line, width - 1)}`);
    if (done === this.total) process.stdout.write("\n");
  }
}

export interface ProgressSnapshot {
  total: number;
  done: number;
  uploaded: number;
  skipped: number;
  failed: number;
  postPending: number;
  albumsDone: number;
  albumsTotal: number;
  active: string[];
  startedAt: number;
  pauseUntil?: number;
}

export class TransferProgress {
  private timer: NodeJS.Timeout | undefined;
  private renderedLines = 0;
  private lastNonTtyPct = -1;
  private hiddenCursor = false;

  constructor(private getSnapshot: () => ProgressSnapshot) {}

  start(): void {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[?25l");
      this.hiddenCursor = true;
      this.render();
      this.timer = setInterval(() => this.render(), 500);
    } else {
      console.log("Starting transfer...");
    }
  }

  update(): void {
    if (!process.stdout.isTTY) {
      const s = this.getSnapshot();
      const pct = s.total ? Math.floor((s.done / s.total) * 100) : 0;
      if (pct >= this.lastNonTtyPct + 10 || s.done >= s.total) {
        this.lastNonTtyPct = pct;
        console.log(
          `  ${pct}%  ${formatNumber(s.done)}/${formatNumber(s.total)}  uploaded=${formatNumber(s.uploaded)} skipped=${formatNumber(s.skipped)} failed=${formatNumber(s.failed)}`
        );
      }
      return;
    }
    if (!this.timer) this.render();
  }

  private render(): void {
    const s = this.getSnapshot();
    const now = Date.now();
    const width = Math.max(60, process.stdout.columns || 100);
    const pct = s.total > 0 ? Math.min(100, (s.done / s.total) * 100) : 0;
    const barWidth = Math.max(16, Math.min(34, width - 55));
    const filled = Math.round((pct / 100) * barWidth);
    const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
    const elapsed = (now - s.startedAt) / 1000;
    const ratePerMin = elapsed > 0 ? (s.done / elapsed) * 60 : 0;
    const remaining = s.total - s.done;
    const etaSec = ratePerMin > 0 ? (remaining / ratePerMin) * 60 : Infinity;
    const rateText = ratePerMin >= 1 ? `${ratePerMin.toFixed(1)} items/min` : "—";
    const lines: string[] = [];
    lines.push(
      `${c.bold("Transferring")} [${c.green(bar)}] ${c.bold(pct.toFixed(1).padStart(5) + "%")}  ${formatNumber(s.done)} / ${formatNumber(s.total)}`
    );
    lines.push(
      `${c.green("Uploaded " + formatNumber(s.uploaded))}  ${c.yellow("Skipped " + formatNumber(s.skipped))}  ${c.red("Failed " + formatNumber(s.failed))}  ${c.cyan("Post " + formatNumber(s.postPending))}  ${c.blue("Albums " + s.albumsDone + "/" + s.albumsTotal)}`
    );
    const current = s.active.length ? s.active.slice(0, 2).join("  •  ") : "—";
    lines.push(`${c.gray("Current:")} ${current}`);
    if (s.pauseUntil && s.pauseUntil > now) {
      lines.push(
        c.yellow(
          `Flickr rate limit — pausing ${formatDuration((s.pauseUntil - now) / 1000)} before retrying automatically`
        )
      );
    } else {
      lines.push(
        `${c.gray("Elapsed:")} ${formatDuration(elapsed)}  ${c.gray("ETA:")} ${remaining === 0 ? "0s" : formatDuration(etaSec)}  ${c.gray("Rate:")} ${rateText}`
      );
    }
    if (this.renderedLines > 0) {
      process.stdout.write(`\x1b[${this.renderedLines}A`);
    }
    for (const line of lines) {
      process.stdout.write(`\x1b[2K${truncate(line, width - 1)}\n`);
    }
    this.renderedLines = lines.length;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (process.stdout.isTTY) {
      if (this.renderedLines > 0) {
        process.stdout.write(`\x1b[${this.renderedLines}A`);
        for (let i = 0; i < this.renderedLines; i++) process.stdout.write("\x1b[2K\n");
        // Move back up so the next output starts where the widget was.
        process.stdout.write(`\x1b[${this.renderedLines}A`);
      }
      if (this.hiddenCursor) process.stdout.write("\x1b[?25h");
    }
  }
}

export function openInBrowser(url: string): void {
  if (process.env.TAKEOUT2FLICKR_NO_BROWSER === "1") {
    console.log(c.gray(`(browser disabled) Open: ${url}`));
    return;
  }
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    console.log(c.gray(`Could not open a browser. Open this URL manually: ${url}`));
  }
}

export function parallelMap<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  return Promise.all(workers).then(() => out);
}
