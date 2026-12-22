import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function appDataDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.TAKEOUT2FLICKR_HOME) return path.resolve(process.env.TAKEOUT2FLICKR_HOME);
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Takeout2Flickr");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Takeout2Flickr");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "takeout2flickr");
}

export interface AppPaths {
  home: string;
  authFile: string;
  stateDir: string;
  walFile: string;
  postWalFile: string;
  statusFile: string;
  failedFile: string;
  postFailedFile: string;
  postDoneFile: string;
  stateFile: string;
  takeoutDir: string;
  extractManifestFile: string;
  logFile: string;
}

export function getPaths(homeOverride?: string): AppPaths {
  const home = appDataDir(homeOverride);
  const stateDir = path.join(home, "state");
  return {
    home,
    authFile: path.join(home, "auth.json"),
    stateDir,
    walFile: path.join(stateDir, "uploaded.jsonl"),
    postWalFile: path.join(stateDir, "post.jsonl"),
    statusFile: path.join(stateDir, "status.json"),
    failedFile: path.join(stateDir, "failed.json"),
    postFailedFile: path.join(stateDir, "post-failed.json"),
    postDoneFile: path.join(stateDir, "post-done.txt"),
    stateFile: path.join(stateDir, "state.json"),
    takeoutDir: path.join(home, "takeout"),
    extractManifestFile: path.join(stateDir, "extract-manifest.json"),
    logFile: path.join(home, "takeout2flickr.log"),
  };
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function downloadsDirs(): string[] {
  const home = os.homedir();
  const candidates = [
    process.env.TAKEOUT2FLICKR_DOWNLOADS_DIR || "",
    path.join(home, "Downloads"),
    path.join(home, "OneDrive", "Downloads"),
    path.join(home, "OneDrive", "Documents", "Downloads"),
  ].filter(Boolean);
  const out: string[] = [];
  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (!out.includes(resolved) && fs.existsSync(resolved)) out.push(resolved);
  }
  return out;
}

export function isProbablyZip(name: string): boolean {
  return /\.zip$/i.test(name) && !/\.crdownload$/i.test(name);
}

export function looksLikeTakeoutZip(name: string): boolean {
  return isProbablyZip(name) && /takeout/i.test(name);
}

export function findIncompleteDownloads(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /\.(crdownload|part|partial|download)$/i.test(n))
      .slice(0, 10);
  } catch {
    return [];
  }
}
