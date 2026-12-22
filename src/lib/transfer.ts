import * as fs from "node:fs";
import * as path from "node:path";
import { AppPaths, ensureDir } from "./paths";
import { UploadGroup, UploadWalEntry, PostWalEntry, TransferState, FlickrApi, AlbumRef } from "./types";
import {
  appendLine,
  atomicWrite,
  errInfo,
  isAuthError,
  isDuplicateAlbumError,
  isPermanentUploadError,
  isRateLimit,
  readJson,
  sleep,
} from "./util";
import {
  isPostComplete,
  loadPostDone,
  loadUploadMap,
  opsForEntry,
  postKey,
  PostOp,
  readUploadEntries,
} from "./wal";

const MAX_UPLOAD_ATTEMPTS = 7;
const MAX_POST_ATTEMPTS = 5;
const DEFAULT_CONCURRENCY = 3;
const STATUS_INTERVAL_MS = 5_000;

export interface TransferSnapshot {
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

export type TransferEvent =
  | { type: "uploaded"; groupId: string; flickrId: string; title: string; recovered?: boolean; attempts?: number }
  | { type: "upload-failed"; groupId: string; title: string; error: string; permanent: boolean }
  | { type: "post-failed"; groupId: string; flickrId: string; title: string; op: PostOp["op"]; album?: string; error: string }
  | { type: "album-created"; title: string; albumId: string }
  | { type: "album-reused"; title: string; albumId: string }
  | { type: "log"; message: string };

export interface FailedUploadInfo {
  groupId: string;
  title: string;
  localPath: string;
  albums: string[];
  error: string;
  permanent: boolean;
  at: string;
}

export interface PostFailureInfo {
  groupId: string;
  flickrId: string;
  title: string;
  op: PostOp["op"];
  album?: string;
  error: string;
  at: string;
}

export interface TransferRunOptions {
  paths: AppPaths;
  api: FlickrApi;
  /** Groups selected for this transfer (already filtered by date/videos). */
  groups: UploadGroup[];
  scanRoots?: string[];
  from?: Date;
  to?: Date;
  includeVideos: boolean;
  privateUploads: boolean;
  concurrency?: number;
  /** Maximum number of *new* uploads to start in this run (resume post-processing is not capped). */
  limit?: number;
  log?: (message: string) => void;
  onEvent?: (event: TransferEvent) => void;
}

export interface TransferSummary {
  total: number;
  completed: number;
  uploadedThisRun: number;
  recoveredThisRun: number;
  alreadyUploaded: number;
  failedUploads: number;
  postFailed: number;
  elapsedMs: number;
  fatalError?: string;
  fatalAuth: boolean;
  failures: FailedUploadInfo[];
  postFailures: PostFailureInfo[];
}

export interface DeleteLocalResult {
  deletedMediaFiles: number;
  deletedSidecars: number;
  skippedMissing: number;
  skippedOutsideRoots: number;
  bytesFreed: number;
  groupsEligible: number;
  groupsNotUploaded: number;
}

interface Task {
  group: UploadGroup;
  entry?: UploadWalEntry;
  needsUpload: boolean;
}

function defaultState(options: TransferRunOptions): TransferState {
  return {
    version: 1,
    startedAt: new Date().toISOString(),
    options: {
      from: options.from ? options.from.toISOString() : undefined,
      to: options.to ? options.to.toISOString() : undefined,
      includeVideos: options.includeVideos,
      privateUploads: options.privateUploads,
    },
    albums: {},
    stats: { uploaded: 0, skippedExisting: 0, failed: 0, postFailed: 0 },
  };
}

function normalizeState(raw: TransferState | null, options: TransferRunOptions): TransferState {
  const base = defaultState(options);
  if (!raw || typeof raw !== "object") return base;
  return {
    ...base,
    ...raw,
    version: 1,
    albums: raw.albums && typeof raw.albums === "object" ? raw.albums : {},
    stats: { ...base.stats, ...(raw.stats || {}) },
    options: { ...base.options, ...(raw.options || {}) },
  };
}

function normalizeTitle(value: string | undefined): string {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function isInsideRoot(filePath: string, roots: string[]): boolean {
  const target = path.resolve(filePath);
  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  for (const root of roots) {
    const r = path.resolve(root);
    if (cmp(target) === cmp(r)) continue;
    if (cmp(target).startsWith(cmp(r) + path.sep)) return true;
  }
  return false;
}

export class TransferEngine {
  private opts: TransferRunOptions;
  private paths: AppPaths;
  private api: FlickrApi;
  private state: TransferState;
  private uploads: Map<string, UploadWalEntry>;
  private postDone: Set<string>;
  private knownFlickrIds: Set<string>;
  private failedUploads: Record<string, FailedUploadInfo>;
  private postFailures: Record<string, PostFailureInfo>;
  private effectiveGroups: UploadGroup[];
  private tasks: Task[];
  private groupById: Map<string, UploadGroup>;
  private taskByGroupId: Map<string, Task>;

  // Live progress counters
  private startedAtMs = Date.now();
  private preCompleted = 0;
  private finalizedThisRun = 0;
  private uploadedThisRun = 0;
  private recoveredThisRun = 0;
  private failedThisRun = 0;
  private resolvedIncomplete = 0;
  private active = new Map<string, string>();
  private fatalError?: string;
  private fatalAuth = false;
  private albumTitles: string[] = [];
  private albumRequired = new Map<string, Set<string>>();
  private albumSatisfied = new Map<string, Set<string>>();
  private completionKeys = new Set<string>();
  private albumCache: AlbumRef[] | null = null;
  private albumLocks = new Map<string, Promise<void>>();
  private titleLocks = new Map<string, Promise<void>>();
  private statusTimer?: ReturnType<typeof setInterval>;
  private emit: (event: TransferEvent) => void;

  constructor(options: TransferRunOptions) {
    this.opts = options;
    this.paths = options.paths;
    this.api = options.api;
    this.emit = (event) => {
      try {
        options.onEvent?.(event);
      } catch {
        // UI callbacks must not break a transfer.
      }
      if (event.type === "log") this.opts.log?.(event.message);
    };
    ensureDir(this.paths.stateDir);

    const rawState = readJson<TransferState | null>(this.paths.stateFile, null);
    this.state = normalizeState(rawState, options);
    this.uploads = loadUploadMap(this.paths.walFile);
    this.postDone = loadPostDone(this.paths.postWalFile);
    this.failedUploads = readJson<Record<string, FailedUploadInfo>>(this.paths.failedFile, {});
    this.postFailures = readJson<Record<string, PostFailureInfo>>(this.paths.postFailedFile, {});
    this.knownFlickrIds = new Set<string>();
    for (const e of readUploadEntries(this.paths.walFile)) {
      this.knownFlickrIds.add(e.flickrId);
    }
    if (!this.state.firstUploadAt && this.uploads.size > 0) {
      let earliest = Number.POSITIVE_INFINITY;
      for (const entry of this.uploads.values()) {
        const t = new Date(entry.uploadedAt).getTime();
        if (Number.isFinite(t) && t < earliest) earliest = t;
      }
      if (Number.isFinite(earliest)) this.state.firstUploadAt = new Date(earliest).toISOString();
    }

    // Build effective group list. `--limit` caps new uploads only; already
    // uploaded groups are always kept so their post-processing can resume.
    let newUploadsAllowed = options.limit && options.limit > 0 ? options.limit : Infinity;
    const effective: UploadGroup[] = [];
    for (const g of options.groups) {
      if (this.uploads.has(g.groupId)) {
        effective.push(g);
      } else if (newUploadsAllowed > 0) {
        effective.push(g);
        newUploadsAllowed--;
      }
    }
    this.effectiveGroups = effective;
    this.groupById = new Map(effective.map((g) => [g.groupId, g]));
    this.tasks = [];
    this.taskByGroupId = new Map();

    const pendingPost: Task[] = [];
    const pendingUpload: Task[] = [];
    for (const g of effective) {
      const entry = this.uploads.get(g.groupId);
      if (entry) {
        if (isPostComplete(entry, this.postDone)) {
          this.preCompleted++;
        } else {
          pendingPost.push({ group: g, entry, needsUpload: false });
          this.resolvedIncomplete++;
        }
      } else {
        pendingUpload.push({ group: g, entry: undefined, needsUpload: true });
      }
    }
    // Repair/resume already-uploaded groups first, then upload new ones.
    this.tasks = [...pendingPost, ...pendingUpload];
    for (const t of this.tasks) this.taskByGroupId.set(t.group.groupId, t);

    this.buildAlbumTracking();
    this.resolvedIncomplete += this.tasks.filter((t) => t.needsUpload).length;
  }

  private buildAlbumTracking(): void {
    this.albumRequired.clear();
    this.albumSatisfied.clear();
    const titleSet = new Set<string>();
    for (const g of this.effectiveGroups) {
      const entry = this.uploads.get(g.groupId);
      const albums = entry ? entry.albums : g.albums;
      for (const title of albums) {
        titleSet.add(title);
        if (!this.albumRequired.has(title)) this.albumRequired.set(title, new Set());
        this.albumRequired.get(title)!.add(g.groupId);
      }
    }
    this.albumTitles = [...titleSet].sort((a, b) => a.localeCompare(b));
    for (const title of this.albumTitles) this.albumSatisfied.set(title, new Set());
    // Seed satisfied memberships from the post WAL for uploaded groups.
    for (const g of this.effectiveGroups) {
      const entry = this.uploads.get(g.groupId);
      if (!entry) continue;
      for (const op of opsForEntry(entry)) {
        if (op.op === "album" && op.album && this.postDone.has(op.key)) {
          this.markAlbumSatisfied(op.album, g.groupId);
        }
      }
      // A group with an existing upload whose post-processing is still
      // pending needs to be counted as resolved-but-incomplete.
    }
  }

  private albumKey(title: string, groupId: string): string {
    return `${title}\u0000${groupId}`;
  }

  private markAlbumSatisfied(title: string, groupId: string): void {
    if (this.completionKeys.has(this.albumKey(title, groupId))) return;
    if (!this.albumRequired.has(title)) return;
    if (!this.albumRequired.get(title)!.has(groupId)) return;
    this.completionKeys.add(this.albumKey(title, groupId));
    this.albumSatisfied.get(title)!.add(groupId);
  }

  private albumsDoneCount(): number {
    let done = 0;
    for (const title of this.albumTitles) {
      const req = this.albumRequired.get(title)!;
      const sat = this.albumSatisfied.get(title)!;
      if (req.size > 0 && sat.size >= req.size) done++;
    }
    return done;
  }

  getSnapshot(): TransferSnapshot {
    const pause = this.api.getPauseUntil?.() || 0;
    return {
      total: this.effectiveGroups.length,
      done: Math.min(this.effectiveGroups.length, this.preCompleted + this.finalizedThisRun),
      uploaded: this.uploadedThisRun,
      skipped: this.preCompleted,
      failed: this.failedThisRun,
      postPending: Math.max(0, this.resolvedIncomplete),
      albumsDone: this.albumsDoneCount(),
      albumsTotal: this.albumTitles.length,
      active: [...this.active.values()].slice(0, 4),
      startedAt: this.startedAtMs,
      pauseUntil: pause > Date.now() ? pause : undefined,
    };
  }

  private saveState(): void {
    atomicWrite(this.paths.stateFile, JSON.stringify(this.state, null, 2));
  }

  private saveStatus(phase: string, extra: Record<string, unknown> = {}): void {
    try {
      const snap = this.getSnapshot();
      atomicWrite(
        this.paths.statusFile,
        JSON.stringify(
          {
            phase,
            updatedAt: new Date().toISOString(),
            pid: process.pid,
            total: snap.total,
            done: snap.done,
            uploaded: snap.uploaded,
            skipped: snap.skipped,
            failed: snap.failed,
            postPending: snap.postPending,
            postFailed: Object.keys(this.postFailures).length,
            albumsDone: snap.albumsDone,
            albumsTotal: snap.albumsTotal,
            active: snap.active,
            ...extra,
          },
          null,
          2
        )
      );
    } catch {
      // Status reporting must never break a transfer.
    }
  }

  private async withTitleLock<T>(title: string, fn: () => Promise<T>): Promise<T> {
    const key = normalizeTitle(title).toLowerCase();
    const prev = this.titleLocks.get(key) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const chained = prev.then(() => current);
    this.titleLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.titleLocks.get(key) === chained) this.titleLocks.delete(key);
    }
  }

  private async withAlbumLock<T>(title: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.albumLocks.get(title) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const chained = prev.then(() => current);
    this.albumLocks.set(title, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.albumLocks.get(title) === chained) this.albumLocks.delete(title);
    }
  }

  private async waitWhilePaused(): Promise<void> {
    const until = this.api.getPauseUntil?.() || 0;
    while (until > Date.now()) {
      await sleep(Math.min(5_000, until - Date.now()));
    }
  }

  private async recoverRecentUpload(group: UploadGroup, sinceSec: number): Promise<string | null> {
    const wanted = normalizeTitle(group.title).toLowerCase();
    for (let look = 0; look < 3; look++) {
      if (look > 0) await sleep(3_000);
      try {
        const photos = await this.api.listPhotosSince(Math.max(0, sinceSec - 30));
        const hit = photos.find(
          (p) =>
            normalizeTitle(p.title).toLowerCase() === wanted &&
            !this.knownFlickrIds.has(String(p.id))
        );
        if (hit) return String(hit.id);
      } catch {
        // Ignore recovery lookup failures; the caller will retry the upload.
      }
    }
    return null;
  }

  private async uploadWithRetry(group: UploadGroup): Promise<
    | { ok: true; id: string; attempts: number; recovered: boolean }
    | { ok: false; permanent: boolean; error: string }
  > {
    const filePath = group.primary.localPath;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return { ok: false, permanent: true, error: `not a file: ${filePath}` };
      if (st.size === 0) return { ok: false, permanent: true, error: `empty file: ${filePath}` };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, permanent: true, error: `file missing/unreadable: ${filePath} (${msg})` };
    }

    let attempt = 1;
    let ratePauses = 0;
    let lastErr: unknown = null;
    while (attempt <= MAX_UPLOAD_ATTEMPTS) {
      await this.waitWhilePaused();
      const attemptStartSec = Math.floor(Date.now() / 1000) - 10;
      try {
        const id = await this.api.uploadPhoto(filePath, {
          title: group.title,
          description: group.description || "",
          tags: [group.tagYear],
          isPublic: !this.opts.privateUploads,
          isFamily: false,
          isFriend: false,
        });
        if (!/^\d+$/.test(String(id))) {
          throw new Error(`upload returned no valid photo id: ${String(id).slice(0, 120)}`);
        }
        this.knownFlickrIds.add(String(id));
        return { ok: true, id: String(id), attempts: attempt, recovered: false };
      } catch (err) {
        lastErr = err;
        const info = errInfo(err);
        if (isAuthError(err)) throw err;
        if (isPermanentUploadError(err)) {
          return { ok: false, permanent: true, error: info.msg };
        }
        if (isRateLimit(err) && ratePauses < 60) {
          ratePauses++;
          this.emit({ type: "log", message: `Flickr rate limit while uploading "${group.title}"; pausing before retry.` });
          if (this.api.pauseForRateLimit) await this.api.pauseForRateLimit(group.title);
          else await sleep(5_000);
          continue;
        }
        // Network / server error: the upload may have reached Flickr before
        // the response was lost. Look for it to avoid creating a duplicate.
        if (attempt < MAX_UPLOAD_ATTEMPTS) {
          await sleep(2_000);
          const recovered = await this.recoverRecentUpload(group, attemptStartSec);
          if (recovered) {
            this.knownFlickrIds.add(recovered);
            return { ok: true, id: recovered, attempts: attempt, recovered: true };
          }
          const backoff = Math.min(30_000, 1_200 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 500);
          await sleep(backoff);
        }
        attempt++;
      }
    }
    return { ok: false, permanent: false, error: errInfo(lastErr).msg };
  }

  private makeEntry(group: UploadGroup, flickrId: string): UploadWalEntry {
    return {
      type: "upload",
      groupId: group.groupId,
      flickrId,
      title: group.title,
      uploadedAt: new Date().toISOString(),
      date: group.date.toISOString(),
      yearTag: group.tagYear,
      albums: [...group.albums],
      isVideo: group.isVideo,
      localPath: group.primary.localPath,
      private: this.opts.privateUploads,
      size: group.size,
      geo: group.geo,
    };
  }

  private async ensureAlbum(title: string, primaryPhotoId: string): Promise<string> {
    return this.withAlbumLock(title, async () => {
      const existing = this.state.albums[title];
      if (existing?.id) return existing.id;

      if (!this.albumCache) {
        this.albumCache = await this.api.listAlbums();
      }
      const threshold = new Date(this.state.startedAt).getTime() - 60 * 60 * 1000;
      const candidates = this.albumCache
        .filter((a) => a.title === title && new Date(a.createdAt).getTime() >= threshold)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      if (candidates.length > 0) {
        const chosen = candidates[0];
        this.state.albums[title] = { id: chosen.id, title, createdAt: chosen.createdAt };
        this.saveState();
        this.emit({ type: "album-reused", title, albumId: chosen.id });
        return chosen.id;
      }

      const albumId = await this.api.createAlbum(title, "Transferred from Google Photos", primaryPhotoId);
      const createdAt = new Date().toISOString();
      const ref: AlbumRef = { id: albumId, title, createdAt };
      this.albumCache.push(ref);
      this.state.albums[title] = ref;
      this.saveState();
      this.emit({ type: "album-created", title, albumId });
      return albumId;
    });
  }

  private async runPostOp(entry: UploadWalEntry, op: PostOp): Promise<void> {
    switch (op.op) {
      case "private":
        await this.api.setPerms(entry.flickrId, false);
        return;
      case "album": {
        const albumId = await this.ensureAlbum(op.album || "", entry.flickrId);
        try {
          await this.api.addPhotoToAlbum(albumId, entry.flickrId);
        } catch (err) {
          if (!isDuplicateAlbumError(err)) throw err;
        }
        return;
      }
      case "date":
        await this.api.setDates(entry.flickrId, new Date(entry.date));
        return;
      case "tags":
        await this.api.addTags(entry.flickrId, [entry.yearTag]);
        return;
      case "geo":
        if (entry.geo) await this.api.setLocation(entry.flickrId, entry.geo.latitude, entry.geo.longitude);
        return;
    }
  }

  private recordPostFailure(key: string, info: PostFailureInfo | null): void {
    if (info) this.postFailures[key] = info;
    else delete this.postFailures[key];
    try {
      atomicWrite(this.paths.postFailedFile, JSON.stringify(this.postFailures, null, 2));
    } catch {
      // best effort
    }
  }

  private async postProcess(entry: UploadWalEntry): Promise<void> {
    const ops = opsForEntry(entry);
    for (const op of ops) {
      if (this.postDone.has(op.key)) {
        if (op.op === "album" && op.album) this.markAlbumSatisfied(op.album, entry.groupId);
        continue;
      }
      let lastErr: unknown = null;
      let done = false;
      for (let attempt = 1; attempt <= MAX_POST_ATTEMPTS; attempt++) {
        try {
          await this.runPostOp(entry, op);
          done = true;
          break;
        } catch (err) {
          lastErr = err;
          if (isAuthError(err)) throw err;
          if (isDuplicateAlbumError(err)) {
            done = true;
            break;
          }
          if (attempt < MAX_POST_ATTEMPTS) {
            await sleep(Math.min(15_000, 600 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 300));
          }
        }
      }
      if (done) {
        const walEntry: PostWalEntry = {
          type: "post",
          groupId: entry.groupId,
          flickrId: entry.flickrId,
          op: op.op,
          ...(op.op === "album" ? { album: op.album } : {}),
          at: new Date().toISOString(),
        };
        appendLine(this.paths.postWalFile, JSON.stringify(walEntry));
        this.postDone.add(op.key);
        if (this.postFailures[op.key]) this.recordPostFailure(op.key, null);
        if (op.op === "album" && op.album) this.markAlbumSatisfied(op.album, entry.groupId);
      } else {
        const info = errInfo(lastErr);
        this.recordPostFailure(op.key, {
          groupId: entry.groupId,
          flickrId: entry.flickrId,
          title: entry.title,
          op: op.op,
          album: op.album,
          error: info.msg,
          at: new Date().toISOString(),
        });
        this.emit({
          type: "post-failed",
          groupId: entry.groupId,
          flickrId: entry.flickrId,
          title: entry.title,
          op: op.op,
          album: op.album,
          error: info.msg,
        });
      }
    }
  }

  async run(): Promise<TransferSummary> {
    this.startedAtMs = Date.now();
    this.state.lastRunAt = new Date().toISOString();
    this.saveState();
    this.saveStatus("transferring");
    this.statusTimer = setInterval(() => this.saveStatus("transferring"), STATUS_INTERVAL_MS);
    (this.statusTimer as unknown as { unref?: () => void }).unref?.();

    const concurrency = Math.max(1, Math.min(8, this.opts.concurrency || DEFAULT_CONCURRENCY));
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.fatalError) return;
        const i = nextIndex++;
        if (i >= this.tasks.length) return;
        const task = this.tasks[i];
        const group = task.group;
        this.active.set(group.groupId, group.title);
        try {
          let entry = task.entry;
          if (task.needsUpload) {
            const result = await this.withTitleLock(group.title, () => this.uploadWithRetry(group));
            if (!result.ok) {
              this.failedThisRun++;
              this.resolvedIncomplete = Math.max(0, this.resolvedIncomplete - 1);
              const info: FailedUploadInfo = {
                groupId: group.groupId,
                title: group.title,
                localPath: group.primary.localPath,
                albums: [...group.albums],
                error: result.error,
                permanent: result.permanent,
                at: new Date().toISOString(),
              };
              this.failedUploads[group.groupId] = info;
              try {
                atomicWrite(this.paths.failedFile, JSON.stringify(this.failedUploads, null, 2));
              } catch {
                // best effort
              }
              this.emit({
                type: "upload-failed",
                groupId: group.groupId,
                title: group.title,
                error: result.error,
                permanent: result.permanent,
              });
              continue;
            }

            entry = this.makeEntry(group, result.id);
            this.uploads.set(group.groupId, entry);
            this.knownFlickrIds.add(result.id);
            appendLine(this.paths.walFile, JSON.stringify(entry));
            if (this.failedUploads[group.groupId]) {
              delete this.failedUploads[group.groupId];
              try {
                atomicWrite(this.paths.failedFile, JSON.stringify(this.failedUploads, null, 2));
              } catch {
                // best effort
              }
            }
            this.uploadedThisRun++;
            if (result.recovered) this.recoveredThisRun++;
            if (!this.state.firstUploadAt) {
              this.state.firstUploadAt = entry.uploadedAt;
              this.saveState();
            }
            this.emit({
              type: "uploaded",
              groupId: group.groupId,
              flickrId: result.id,
              title: group.title,
              recovered: result.recovered,
              attempts: result.attempts,
            });
          }

          if (entry) {
            try {
              await this.postProcess(entry);
            } catch (err) {
              if (isAuthError(err)) throw err;
              this.emit({
                type: "log",
                message: `Unexpected post-processing error for "${entry.title}": ${errInfo(err).msg}`,
              });
            }
            if (isPostComplete(entry, this.postDone)) {
              this.resolvedIncomplete = Math.max(0, this.resolvedIncomplete - 1);
            }
          }
        } catch (err) {
          if (isAuthError(err)) {
            this.fatalError = errInfo(err).msg;
            this.fatalAuth = true;
          } else {
            this.fatalError = this.fatalError || errInfo(err).msg;
          }
          return;
        } finally {
          this.finalizedThisRun++;
          this.active.delete(group.groupId);
        }
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(concurrency, Math.max(1, this.tasks.length)) }, () => worker())
      );
    } finally {
      if (this.statusTimer) clearInterval(this.statusTimer);
      this.statusTimer = undefined;
    }

    const nowIso = new Date().toISOString();
    if (!this.fatalError) {
      this.state.lastRunAt = nowIso;
      this.state.stats.uploaded = (this.state.stats.uploaded || 0) + this.uploadedThisRun;
      this.state.stats.skippedExisting = (this.state.stats.skippedExisting || 0) + this.preCompleted;
      this.state.stats.failed = Object.keys(this.failedUploads).length;
      this.state.stats.postFailed = Object.keys(this.postFailures).length;
      this.saveState();
    }
    this.saveStatus(this.fatalError ? "fatal" : "done", {
      lastError: this.fatalError,
      postFailed: Object.keys(this.postFailures).length,
      uploadFailed: Object.keys(this.failedUploads).length,
      ...(this.opts.limit ? { note: `limit=${this.opts.limit} new uploads` } : {}),
    });

    const failures = Object.values(this.failedUploads).filter((f) =>
      this.effectiveGroups.some((g) => g.groupId === f.groupId)
    );
    const postFailures = Object.values(this.postFailures).filter((f) =>
      this.effectiveGroups.some((g) => g.groupId === f.groupId)
    );
    return {
      total: this.effectiveGroups.length,
      completed: Math.min(this.effectiveGroups.length, this.preCompleted + this.finalizedThisRun),
      uploadedThisRun: this.uploadedThisRun,
      recoveredThisRun: this.recoveredThisRun,
      alreadyUploaded: this.preCompleted,
      failedUploads: this.failedThisRun,
      postFailed: postFailures.length,
      elapsedMs: Date.now() - this.startedAtMs,
      fatalError: this.fatalError,
      fatalAuth: this.fatalAuth,
      failures,
      postFailures,
    };
  }
}

export function createTransferEngine(options: TransferRunOptions): TransferEngine {
  return new TransferEngine(options);
}

/**
 * Delete local Takeout media files (and their matching sidecars) for groups
 * that are recorded in the upload WAL. Only files inside the scanned Takeout
 * roots are ever touched. The Google Photos cloud library is never contacted
 * by this function.
 */
export function deleteUploadedLocalFiles(opts: {
  paths: AppPaths;
  groups: UploadGroup[];
  scanRoots: string[];
}): DeleteLocalResult {
  const uploads = loadUploadMap(opts.paths.walFile);
  const result: DeleteLocalResult = {
    deletedMediaFiles: 0,
    deletedSidecars: 0,
    skippedMissing: 0,
    skippedOutsideRoots: 0,
    bytesFreed: 0,
    groupsEligible: 0,
    groupsNotUploaded: 0,
  };
  const seen = new Set<string>();
  const roots = opts.scanRoots.filter(Boolean);
  for (const group of opts.groups) {
    if (!uploads.has(group.groupId)) {
      result.groupsNotUploaded++;
      continue;
    }
    result.groupsEligible++;
    for (const unit of group.units) {
      for (const candidate of [unit.localPath, unit.sidecarPath]) {
        if (!candidate) continue;
        const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!isInsideRoot(candidate, roots)) {
          result.skippedOutsideRoots++;
          continue;
        }
        try {
          if (!fs.existsSync(candidate)) {
            result.skippedMissing++;
            continue;
          }
          const st = fs.lstatSync(candidate);
          if (!st.isFile()) continue;
          fs.unlinkSync(candidate);
          result.bytesFreed += st.size;
          if (unit.localPath === candidate) result.deletedMediaFiles++;
          else result.deletedSidecars++;
        } catch {
          result.skippedMissing++;
        }
      }
    }
  }
  return result;
}
