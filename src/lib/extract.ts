import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { findIncompleteDownloads, isProbablyZip, looksLikeTakeoutZip } from "./paths";
import { atomicWrite, readJson } from "./util";

export interface ZipInfo {
  path: string;
  name: string;
  size: number;
}

export function listTakeoutZips(folder: string): ZipInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  const out: ZipInfo[] = [];
  for (const name of names) {
    if (!isProbablyZip(name)) continue;
    const full = path.join(folder, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) out.push({ path: full, name, size: st.size });
    } catch {
      // ignore
    }
  }
  return out;
}

/** Find takeout-*.zip files in a folder, or all .zip files if none match. */
export function detectTakeoutZips(folder: string): ZipInfo[] {
  const all = listTakeoutZips(folder);
  const takeout = all.filter((z) => looksLikeTakeoutZip(z.name));
  return takeout.length > 0 ? takeout : all;
}

/**
 * Find a folder in Downloads that contains Takeout zips. Folders containing
 * files named like Takeout exports are preferred; otherwise fall back to any
 * folder with zip files so the wizard can ask the user explicitly.
 */
export function findTakeoutZipFolder(
  downloads: string[]
): { dir: string; zips: ZipInfo[]; takeoutNamed: boolean } | null {
  for (const dir of downloads) {
    const takeout = detectTakeoutZips(dir).filter((z) => looksLikeTakeoutZip(z.name));
    if (takeout.length > 0) return { dir, zips: takeout, takeoutNamed: true };
  }
  for (const dir of downloads) {
    const all = detectTakeoutZips(dir);
    if (all.length > 0) return { dir, zips: all, takeoutNamed: false };
  }
  return null;
}

export function findTakeoutZipsInDownloads(downloads: string[]): { dir: string; zips: ZipInfo[] } | null {
  for (const dir of downloads) {
    const zips = detectTakeoutZips(dir).filter((z) => looksLikeTakeoutZip(z.name));
    if (zips.length > 0) return { dir, zips };
  }
  return null;
}

export function incompleteDownloadWarning(folder: string): string[] {
  return findIncompleteDownloads(folder);
}

export interface ExtractManifest {
  zips: Array<{ name: string; size: number }>;
  extractedTo: string;
  completedAt: string;
  entriesWritten: number;
}

function manifestMatches(file: string, zips: ZipInfo[], destDir: string): boolean {
  const m = readJson<ExtractManifest | null>(file, null);
  if (!m) return false;
  if (path.resolve(m.extractedTo) !== path.resolve(destDir)) return false;
  if (!Array.isArray(m.zips) || m.zips.length !== zips.length) return false;
  const expected = new Map(zips.map((z) => [z.name, z.size]));
  return m.zips.every((z) => expected.get(z.name) === z.size);
}

function extractOneZip(
  zipPath: string,
  destDir: string,
  onEntry: (done: number, total: number, entryName: string) => void
): Promise<{ written: number; skipped: number }> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true, decodeStrings: true }, (err, zipfile) => {
      if (err || !zipfile) return reject(err || new Error(`Could not open zip: ${zipPath}`));
      let done = 0;
      let written = 0;
      let skipped = 0;
      const total = zipfile.entryCount;
      const destRoot = path.resolve(destDir);

      const fail = (e: unknown) => {
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(e instanceof Error ? e : new Error(String(e)));
      };

      zipfile.on("error", fail);
      zipfile.on("end", () => resolve({ written, skipped }));
      zipfile.on("entry", (entry: yauzl.Entry) => {
        const rawName = entry.fileName.replace(/\\/g, "/");
        done++;
        if (rawName.startsWith("__MACOSX/") || rawName.endsWith("/")) {
          if (rawName.endsWith("/") && !rawName.startsWith("__MACOSX/")) {
            const dirPath = path.resolve(destRoot, rawName);
            if (dirPath.startsWith(destRoot + path.sep) || dirPath === destRoot) {
              try {
                fs.mkdirSync(dirPath, { recursive: true });
              } catch {
                // ignore
              }
            }
          }
          onEntry(done, total, rawName);
          zipfile.readEntry();
          return;
        }
        const dest = path.resolve(destRoot, rawName);
        if (!dest.startsWith(destRoot + path.sep)) {
          // Protect against path traversal.
          onEntry(done, total, rawName);
          zipfile.readEntry();
          return;
        }
        if (fs.existsSync(dest)) {
          skipped++;
          onEntry(done, total, rawName);
          zipfile.readEntry();
          return;
        }
        try {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
        } catch (e) {
          return fail(e);
        }
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) return fail(streamErr || new Error("No stream for entry"));
          const part = dest + ".part";
          const out = fs.createWriteStream(part);
          pipeline(stream, out)
            .then(() => {
              try {
                fs.renameSync(part, dest);
              } catch (e) {
                return fail(e);
              }
              written++;
              onEntry(done, total, rawName);
              zipfile.readEntry();
            })
            .catch(fail);
        });
      });
      zipfile.readEntry();
    });
  });
}

export interface ExtractProgress {
  zipIndex: number;
  zipCount: number;
  zipName: string;
  entryDone: number;
  entryTotal: number;
  entryName: string;
}

export async function extractTakeoutZips(
  zips: ZipInfo[],
  destDir: string,
  manifestFile: string,
  onProgress?: (p: ExtractProgress) => void
): Promise<{ extracted: boolean; written: number; skipped: number }> {
  if (manifestMatches(manifestFile, zips, destDir)) {
    return { extracted: false, written: 0, skipped: 0 };
  }
  fs.mkdirSync(destDir, { recursive: true });
  let written = 0;
  let skipped = 0;
  for (let i = 0; i < zips.length; i++) {
    const z = zips[i];
    const res = await extractOneZip(z.path, destDir, (done, total, entryName) => {
      onProgress?.({
        zipIndex: i + 1,
        zipCount: zips.length,
        zipName: z.name,
        entryDone: done,
        entryTotal: total,
        entryName,
      });
    });
    written += res.written;
    skipped += res.skipped;
  }
  const manifest: ExtractManifest = {
    zips: zips.map((z) => ({ name: z.name, size: z.size })),
    extractedTo: path.resolve(destDir),
    completedAt: new Date().toISOString(),
    entriesWritten: written,
  };
  atomicWrite(manifestFile, JSON.stringify(manifest, null, 2));
  return { extracted: true, written, skipped };
}

export function formatZipList(zips: ZipInfo[]): string {
  const total = zips.reduce((sum, z) => sum + z.size, 0);
  return `${zips.length} zip part${zips.length === 1 ? "" : "s"}, ${(total / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
