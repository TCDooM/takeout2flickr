import { AlbumRef, FlickrApi, TransferState, UploadWalEntry, VerifyPhoto } from "./types";

const MAX_SAMPLES = 10;

function sampleAdd<T>(arr: T[], value: T): void {
  if (arr.length < MAX_SAMPLES) arr.push(value);
}

export function formatFlickrDateUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export interface PrivacySample {
  id: string;
  title: string;
  ispublic: string | number;
  isfriend: string | number;
  isfamily: string | number;
  expectedPublic?: boolean;
}

export interface DateSample {
  id: string;
  title: string;
  expected: string;
  actual: string;
  granularity: string;
}

export interface TagSample {
  id: string;
  title: string;
  expected: string;
  actual: string;
}

export interface VideoSample {
  id: string;
  title: string;
  media?: string;
  mediaStatus?: string;
}

export interface AlbumSample {
  flickrId: string;
  title: string;
  album: string;
  reason: string;
}

export interface MissingSample {
  groupId: string;
  flickrId: string;
  title: string;
}

export interface VerificationReport {
  checkedAt: string;
  required: number;
  found: number;
  missing: MissingSample[];
  privacy: { checked: number; ok: number; bad: number; samples: PrivacySample[] };
  dates: { checked: number; ok: number; bad: number; samples: DateSample[] };
  tags: { checked: number; ok: number; bad: number; samples: TagSample[] };
  videos: { checked: number; ready: number; pending: number; failed: number; samples: VideoSample[] };
  albums: { checked: number; ok: number; bad: number; samples: AlbumSample[] };
  ok: boolean;
}

export interface VerifyOptions {
  api: FlickrApi;
  entries: UploadWalEntry[];
  state: TransferState;
}

/**
 * Read-only verification of uploads recorded in the WAL against the live
 * Flickr account: existence, privacy, exact date-taken, single year tag,
 * video processing status and album memberships.
 */
export async function verifyTransfer(opts: VerifyOptions): Promise<VerificationReport> {
  const { api, entries, state } = opts;
  const report: VerificationReport = {
    checkedAt: new Date().toISOString(),
    required: entries.length,
    found: 0,
    missing: [],
    privacy: { checked: 0, ok: 0, bad: 0, samples: [] },
    dates: { checked: 0, ok: 0, bad: 0, samples: [] },
    tags: { checked: 0, ok: 0, bad: 0, samples: [] },
    videos: { checked: 0, ready: 0, pending: 0, failed: 0, samples: [] },
    albums: { checked: 0, ok: 0, bad: 0, samples: [] },
    ok: true,
  };
  if (entries.length === 0) return report;

  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const t = new Date(entry.uploadedAt).getTime();
    if (Number.isFinite(t) && t < earliest) earliest = t;
  }
  const since = Number.isFinite(earliest) ? Math.floor(earliest / 1000) - 60 : 0;
  const remote = await api.listPhotosSince(Math.max(0, since));
  const remoteById = new Map<string, VerifyPhoto>();
  for (const p of remote) remoteById.set(String(p.id), p);

  // Resolve album titles to Flickr album IDs using saved state first, then
  // albums created since this transfer started (never pre-existing albums).
  const albumIdByTitle = new Map<string, string>();
  for (const [title, ref] of Object.entries(state.albums || {})) {
    if (ref?.id) albumIdByTitle.set(title, ref.id);
  }
  const neededTitles = new Set<string>();
  for (const entry of entries) for (const title of entry.albums || []) neededTitles.add(title);
  const missingMappings = [...neededTitles].filter((t) => !albumIdByTitle.has(t));
  if (missingMappings.length > 0) {
    let remoteAlbums: AlbumRef[] = [];
    try {
      remoteAlbums = await api.listAlbums();
    } catch {
      remoteAlbums = [];
    }
    const threshold = state.startedAt
      ? new Date(state.startedAt).getTime() - 60 * 60 * 1000
      : Number.NEGATIVE_INFINITY;
    for (const title of missingMappings) {
      const candidates = remoteAlbums
        .filter((a) => a.title === title && new Date(a.createdAt).getTime() >= threshold)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      if (candidates.length > 0) albumIdByTitle.set(title, candidates[0].id);
    }
  }
  const albumMembers = new Map<string, Set<string>>();
  const getAlbumMembers = async (albumId: string): Promise<Set<string> | null> => {
    if (albumMembers.has(albumId)) return albumMembers.get(albumId)!;
    try {
      const ids = await api.listAlbumPhotoIds(albumId);
      const set = new Set(ids.map(String));
      albumMembers.set(albumId, set);
      return set;
    } catch {
      return null;
    }
  };

  for (const entry of entries) {
    const p = remoteById.get(String(entry.flickrId));
    if (!p) {
      sampleAdd(report.missing, {
        groupId: entry.groupId,
        flickrId: entry.flickrId,
        title: entry.title,
      });
      continue;
    }
    report.found++;

    // Privacy
    report.privacy.checked++;
    const expectPrivate = entry.private !== false;
    const isPrivate = Number(p.ispublic) === 0 && Number(p.isfriend) === 0 && Number(p.isfamily) === 0;
    const isPublic = Number(p.ispublic) === 1;
    const privacyOk = expectPrivate ? isPrivate : isPublic;
    if (privacyOk) {
      report.privacy.ok++;
    } else {
      report.privacy.bad++;
      sampleAdd(report.privacy.samples, {
        id: p.id,
        title: p.title,
        ispublic: p.ispublic,
        isfriend: p.isfriend,
        isfamily: p.isfamily,
        expectedPublic: !expectPrivate,
      });
    }

    // Exact date taken (granularity 0 = date + time)
    report.dates.checked++;
    const expectedDate = formatFlickrDateUtc(new Date(entry.date));
    if (String(p.datetaken) === expectedDate && String(p.datetakengranularity) === "0") {
      report.dates.ok++;
    } else {
      report.dates.bad++;
      sampleAdd(report.dates.samples, {
        id: p.id,
        title: p.title,
        expected: expectedDate,
        actual: String(p.datetaken),
        granularity: String(p.datetakengranularity),
      });
    }

    // Exactly one tag: the photo's year
    report.tags.checked++;
    const tokens = String(p.tags || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 1 && tokens[0] === entry.yearTag) {
      report.tags.ok++;
    } else {
      report.tags.bad++;
      sampleAdd(report.tags.samples, {
        id: p.id,
        title: p.title,
        expected: entry.yearTag,
        actual: String(p.tags || ""),
      });
    }

    // Videos must be recognized and ready
    if (entry.isVideo) {
      report.videos.checked++;
      if (p.media === "video" && p.mediaStatus === "ready") {
        report.videos.ready++;
      } else {
        if (p.mediaStatus === "failed") report.videos.failed++;
        else report.videos.pending++;
        sampleAdd(report.videos.samples, {
          id: p.id,
          title: p.title,
          media: p.media,
          mediaStatus: p.mediaStatus,
        });
      }
    }

    // Album memberships
    for (const title of entry.albums || []) {
      report.albums.checked++;
      const albumId = albumIdByTitle.get(title);
      if (!albumId) {
        report.albums.bad++;
        sampleAdd(report.albums.samples, {
          flickrId: p.id,
          title: p.title,
          album: title,
          reason: "album mapping not found",
        });
        continue;
      }
      const members = await getAlbumMembers(albumId);
      if (!members) {
        report.albums.bad++;
        sampleAdd(report.albums.samples, {
          flickrId: p.id,
          title: p.title,
          album: title,
          reason: "album could not be read on Flickr",
        });
        continue;
      }
      if (members.has(p.id)) {
        report.albums.ok++;
      } else {
        report.albums.bad++;
        sampleAdd(report.albums.samples, {
          flickrId: p.id,
          title: p.title,
          album: title,
          reason: "photo is not in album",
        });
      }
    }
  }

  // Missing photos also break any album membership they should have had.
  for (const entry of entries) {
    if (remoteById.has(String(entry.flickrId))) continue;
    for (const title of entry.albums || []) {
      report.albums.checked++;
      report.albums.bad++;
      sampleAdd(report.albums.samples, {
        flickrId: entry.flickrId,
        title: entry.title,
        album: title,
        reason: "photo missing from Flickr",
      });
    }
  }

  report.ok =
    report.missing.length === 0 &&
    report.privacy.bad === 0 &&
    report.dates.bad === 0 &&
    report.tags.bad === 0 &&
    report.videos.pending === 0 &&
    report.videos.failed === 0 &&
    report.albums.bad === 0;
  return report;
}
