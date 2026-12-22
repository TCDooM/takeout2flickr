import * as fs from "node:fs";
import * as path from "node:path";
import {
  GeoPoint,
  PlanSummary,
  ScanResult,
  TakeoutUnit,
  UploadGroup,
} from "./types";
import { fileSha1, sha1Short } from "./util";

const IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
};

// Flickr's upload API rejects formats such as WebP/HEIC/AVIF with
// "Filetype was not recognised", so they are reported rather than uploaded.
const VIDEO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".webm": "video/webm",
  ".3gp": "video/3gpp",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".wmv": "video/x-ms-wmv",
};

const KNOWN_UNSUPPORTED_MEDIA = new Set([
  ".heic",
  ".heif",
  ".webp",
  ".avif",
  ".tif",
  ".tiff",
  ".bmp",
  ".dng",
  ".cr2",
  ".nef",
  ".arw",
  ".raf",
  ".wmv",
  ".flv",
  ".mts",
  ".m2ts",
  ".ts",
]);

const YEAR_FOLDER = /^(photos from|fotos de|fotos von|photos de|fotos del)\s+\d{4}$/i;
const GOOGLE_DIR_NAMES = new Set([
  "google photos",
  "google fotos",
  "google フォト",
  "google 相册",
  "google 相簿",
]);

interface SidecarData {
  title?: string;
  description?: string;
  photoTakenTime?: { timestamp?: string };
  creationTime?: { timestamp?: string };
  geoData?: { latitude?: number; longitude?: number };
  geoDataExif?: { latitude?: number; longitude?: number };
}

interface SidecarFile {
  path: string;
  data: SidecarData;
}

function extension(filename: string): string {
  return path.extname(filename).toLowerCase();
}

function mimeFor(filename: string): string | undefined {
  const ext = extension(filename);
  return IMAGE_MIME[ext] || VIDEO_MIME[ext];
}

function isKnownMediaButUnsupported(filename: string): boolean {
  return KNOWN_UNSUPPORTED_MEDIA.has(extension(filename));
}

function sidecarBaseName(sidecarFilename: string): string {
  return sidecarFilename
    .replace(/\.supplemental[-\w()]*\.json$/i, "")
    .replace(/\.json$/i, "");
}

function sidecarTimestamp(data: SidecarData): number | undefined {
  for (const t of [data.photoTakenTime?.timestamp, data.creationTime?.timestamp]) {
    const n = t ? parseInt(t, 10) : NaN;
    if (!Number.isNaN(n) && n > 0) return n;
  }
  return undefined;
}

function loadSidecars(dir: string, filenames: string[]): SidecarFile[] {
  const sidecars: SidecarFile[] = [];
  for (const name of filenames) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    let data: SidecarData;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as SidecarData;
    } catch {
      continue;
    }
    if (data && typeof data === "object" && (data.photoTakenTime || data.creationTime)) {
      sidecars.push({ path: path.join(dir, name), data });
    }
  }
  return sidecars;
}

function matchSidecar(filename: string, sidecars: SidecarFile[], used: Set<string>): SidecarFile | undefined {
  const lower = filename.toLowerCase();
  const find = (pred: (s: SidecarFile) => boolean) =>
    sidecars.find((s) => !used.has(s.path) && pred(s));

  // 1) Exact sidecar filename match (handles "(1)" duplicates correctly).
  let hit = find((s) => sidecarBaseName(path.basename(s.path)).toLowerCase() === lower);
  // 2) Sidecar title matches the media filename.
  hit ??= find((s) => typeof s.data.title === "string" && s.data.title.toLowerCase() === lower);
  // 3) Google truncates very long sidecar names; match by prefix.
  hit ??= find((s) => {
    const base = sidecarBaseName(path.basename(s.path)).toLowerCase();
    return lower.length >= 8 && base.length >= 8 && (lower.startsWith(base) || base.startsWith(lower));
  });
  hit ??= find((s) => {
    if (typeof s.data.title !== "string") return false;
    const t = s.data.title.toLowerCase();
    return t.length >= 8 && lower.length >= 8 && (lower.startsWith(t) || t.startsWith(lower));
  });
  if (hit) used.add(hit.path);
  return hit;
}

function removeMediaExtension(name: string): string {
  const ext = path.extname(name);
  if (ext && (IMAGE_MIME[ext.toLowerCase()] || VIDEO_MIME[ext.toLowerCase()])) {
    return name.slice(0, -ext.length);
  }
  return name;
}

function findGooglePhotosDirs(roots: string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const rootInput of roots) {
    const root = path.resolve(rootInput);
    if (!fs.existsSync(root)) throw new Error(`Takeout path does not exist: ${root}`);
    const stat = fs.statSync(root);
    if (!stat.isDirectory()) throw new Error(`Takeout path is not a directory: ${root}`);
    if (GOOGLE_DIR_NAMES.has(path.basename(root).toLowerCase())) {
      const real = path.resolve(root);
      if (!seen.has(real)) {
        seen.add(real);
        found.push(real);
      }
      continue;
    }
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    let rootMatches = 0;
    while (queue.length > 0) {
      const { dir, depth } = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (GOOGLE_DIR_NAMES.has(path.basename(dir).toLowerCase())) {
        const real = path.resolve(dir);
        if (!seen.has(real)) {
          seen.add(real);
          found.push(real);
          rootMatches++;
        }
        continue;
      }
      if (depth >= 4) continue;
      for (const e of entries) {
        if (e.isDirectory()) queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
    // If the user pointed directly at the "Google Photos" contents (without
    // the folder itself), accept it when it looks like a Takeout photo tree.
    if (rootMatches === 0 && looksLikeGooglePhotosDir(root)) {
      const real = path.resolve(root);
      if (!seen.has(real)) {
        seen.add(real);
        found.push(real);
      }
    }
  }
  return found;
}

function looksLikeGooglePhotosDir(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  if (entries.some((e) => e.isDirectory() && YEAR_FOLDER.test(e.name))) return true;
  return entries.some(
    (e) =>
      e.isFile() &&
      (mimeFor(e.name) !== undefined || /\.supplemental-metadata\.json$/i.test(e.name))
  );
}

export interface ScanProgress {
  filesScanned: number;
  currentDir: string;
}

export async function scanTakeout(
  roots: string[],
  onProgress?: (p: ScanProgress) => void
): Promise<ScanResult> {
  const googlePhotosDirs = findGooglePhotosDirs(roots);
  if (googlePhotosDirs.length === 0) {
    throw new Error(
      `No "Google Photos" folder found under: ${roots.join(", ")}. ` +
        `Extract your Takeout zips first, then point at the Takeout folder or the extracted "Google Photos" folder.`
    );
  }

  const units: TakeoutUnit[] = [];
  const skippedUnsupported: Array<{ filename: string; ext: string }> = [];
  let filesScanned = 0;

  const scanDirectory = async (dir: string, albums: string[]): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const filenames = entries.filter((e) => e.isFile()).map((e) => e.name);
    const sidecars = loadSidecars(dir, filenames);
    const usedSidecars = new Set<string>();

    for (const filename of filenames) {
      if (filename.startsWith(".")) continue;
      const mimeType = mimeFor(filename);
      if (!mimeType) {
        if (isKnownMediaButUnsupported(filename)) {
          skippedUnsupported.push({ filename, ext: extension(filename) });
        }
        continue;
      }
      const filePath = path.join(dir, filename);
      let size = 0;
      try {
        size = fs.statSync(filePath).size;
      } catch {
        continue;
      }
      const sidecar = matchSidecar(filename, sidecars, usedSidecars);
      const takenFromSidecar = sidecar ? sidecarTimestamp(sidecar.data) : undefined;
      const takenSec = takenFromSidecar ?? Math.floor(fs.statSync(filePath).mtimeMs / 1000);
      const rawTitle = sidecar?.data.title || filename;
      const title = removeMediaExtension(rawTitle);
      const hasIdentity = Boolean(sidecar && takenFromSidecar !== undefined && sidecar.data.title);

      const key = hasIdentity
        ? `${takenSec}|${rawTitle.toLowerCase()}`
        : `path:${path.resolve(filePath).toLowerCase()}`;
      const id = hasIdentity
        ? `takeout:${takenSec}:${sha1Short(key, 12)}`
        : key;

      const geoSource = sidecar?.data.geoData ?? sidecar?.data.geoDataExif;
      let geo: GeoPoint | undefined;
      if (
        geoSource &&
        typeof geoSource.latitude === "number" &&
        typeof geoSource.longitude === "number" &&
        (geoSource.latitude !== 0 || geoSource.longitude !== 0)
      ) {
        geo = { latitude: geoSource.latitude, longitude: geoSource.longitude };
      }

      units.push({
        id,
        key,
        title,
        filename,
        localPath: filePath,
        size,
        mimeType,
        isVideo: mimeType.startsWith("video/"),
        takenSec,
        description: sidecar?.data.description || "",
        geo,
        sidecarPath: sidecar?.path,
        albums: [...albums],
      });
      filesScanned++;
      if (filesScanned % 250 === 0) {
        onProgress?.({ filesScanned, currentDir: path.basename(path.dirname(dir)) || path.basename(dir) });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
  };

  for (const gpDir of googlePhotosDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(gpDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    // Loose media directly in "Google Photos" is uncategorized.
    await scanDirectory(gpDir, []);

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const subdir = path.join(gpDir, e.name);
      if (YEAR_FOLDER.test(e.name)) {
        await scanDirectory(subdir, []);
      } else {
        await scanDirectory(subdir, [e.name]);
      }
    }
  }

  onProgress?.({ filesScanned, currentDir: "" });
  return { googlePhotosDirs, units, skippedUnsupported };
}

export interface BuildGroupsOptions {
  /** Hash same-size copies to guarantee they are byte-identical (slower). */
  verifyDuplicates?: boolean;
}

/**
 * Collapse copies of the same Takeout item across album/year folders into one
 * upload group, keeping the union of all album memberships.
 */
export function buildGroups(units: TakeoutUnit[], options: BuildGroupsOptions = {}): UploadGroup[] {
  const byKey = new Map<string, TakeoutUnit[]>();
  for (const u of units) {
    if (!byKey.has(u.key)) byKey.set(u.key, []);
    byKey.get(u.key)!.push(u);
  }

  const groups: UploadGroup[] = [];
  const hashCache = new Map<string, string>();
  const getHash = (file: string): string => {
    if (!hashCache.has(file)) hashCache.set(file, fileSha1(file));
    return hashCache.get(file)!;
  };

  for (const [key, list] of byKey) {
    // Partition by size first; same key + different size means different
    // content that happens to share a timestamp/title (keep both).
    const bySize = new Map<number, TakeoutUnit[]>();
    for (const u of list) {
      if (!bySize.has(u.size)) bySize.set(u.size, []);
      bySize.get(u.size)!.push(u);
    }

    const partitions: TakeoutUnit[][] = [];
    for (const sameSize of bySize.values()) {
      if (!options.verifyDuplicates) {
        partitions.push(sameSize);
        continue;
      }
      const byHash = new Map<string, TakeoutUnit[]>();
      for (const u of sameSize) {
        let h = "missing";
        try {
          h = getHash(u.localPath);
        } catch {
          h = "unreadable:" + u.localPath;
        }
        if (!byHash.has(h)) byHash.set(h, []);
        byHash.get(h)!.push(u);
      }
      for (const p of byHash.values()) partitions.push(p);
    }

    // Prefer the copy with the shortest path as primary (usually the album
    // folder copy; either works since content is identical).
    for (const part of partitions) {
      part.sort((a, b) => a.localPath.length - b.localPath.length || a.localPath.localeCompare(b.localPath));
      const primary = part[0];
      const albums = [...new Set(part.flatMap((u) => u.albums))].sort((a, b) => a.localeCompare(b));
      const baseId = key.startsWith("path:")
        ? `p:${sha1Short(primary.localPath, 12)}`
        : `${primary.takenSec}:${sha1Short(key, 12)}`;
      const sameBase = groups.filter((g) => g.groupId.startsWith(baseId)).length;
      const groupId = sameBase === 0 ? baseId : `${baseId}#${sameBase + 1}`;
      groups.push({
        groupId,
        title: primary.title || removeMediaExtension(primary.filename) || "Untitled",
        date: new Date(primary.takenSec * 1000),
        tagYear: String(new Date(primary.takenSec * 1000).getUTCFullYear()),
        description: primary.description || "",
        geo: primary.geo,
        albums,
        mimeType: primary.mimeType,
        isVideo: primary.isVideo,
        size: primary.size,
        primary,
        units: part,
      });
    }
  }

  groups.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      a.title.localeCompare(b.title) ||
      a.groupId.localeCompare(b.groupId)
  );
  return groups;
}

export interface FilterOptions {
  from?: Date;
  to?: Date;
  includeVideos: boolean;
  limit?: number;
}

export function filterGroups(groups: UploadGroup[], opts: FilterOptions): UploadGroup[] {
  let out = groups.filter((g) => {
    const t = g.date.getTime();
    if (opts.from && t < opts.from.getTime()) return false;
    if (opts.to && t > opts.to.getTime()) return false;
    if (!opts.includeVideos && g.isVideo) return false;
    return true;
  });
  if (opts.limit && opts.limit > 0) out = out.slice(0, opts.limit);
  return out;
}

export function summarizePlan(
  allUnits: TakeoutUnit[],
  groups: UploadGroup[],
  skippedUnsupported: number
): PlanSummary {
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
    totalGroups: groups.length,
    photos,
    videos,
    albums: [...albums].sort((a, b) => a.localeCompare(b)),
    duplicateUnitsCollapsed: Math.max(0, allUnits.length - groups.length),
    skippedUnsupported,
    totalBytes,
    videosOver1GB,
  };
}
