import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  createTakeoutFixture,
  makePaths,
  scanFixture,
} from "./helpers";
import { MockFlickr, type MockPhoto } from "../src/lib/mock-flickr";
import {
  createTransferEngine,
  deleteUploadedLocalFiles,
} from "../src/lib/transfer";
import { TransferState, UploadWalEntry } from "../src/lib/types";
import { atomicWrite, readJson } from "../src/lib/util";
import { readUploadEntries } from "../src/lib/wal";
import { verifyTransfer } from "../src/lib/verify";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

async function fixtureSetup() {
  const fixture = createTakeoutFixture();
  cleanups.push(fixture.cleanup);
  const { scan, groups } = await scanFixture(fixture.exportDir);
  const paths = makePaths(fixture.root);
  return { fixture, scan, groups, paths };
}

function loadState(file: string): TransferState {
  return readJson<TransferState>(file, null as unknown as TransferState);
}

describe("Transfer engine (mock Flickr)", () => {
  test("uploads once, preserves albums/dates/tags/privacy/geo, and verifies clean", async () => {
    const { scan, groups, paths } = await fixtureSetup();
    const mock = new MockFlickr();
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups,
      scanRoots: scan.googlePhotosDirs,
      includeVideos: true,
      privateUploads: true,
      concurrency: 3,
    });

    const initial = engine.getSnapshot();
    expect(initial.total).toBe(3);
    expect(initial.albumsTotal).toBe(2);

    const summary = await engine.run();
    expect(summary.fatalError).toBeUndefined();
    expect(summary.total).toBe(3);
    expect(summary.uploadedThisRun).toBe(3);
    expect(summary.alreadyUploaded).toBe(0);
    expect(summary.failedUploads).toBe(0);
    expect(summary.postFailed).toBe(0);
    expect(mock.uploadCalls).toBe(3);
    expect(mock.photos.size).toBe(3);

    const photos = [...mock.photos.values()];
    const p1 = photos.find((p) => p.title === "IMG_0001")!;
    expect(p1.description).toBe("First photo");
    expect(p1.datetaken).toBe("2024-05-01 12:34:56");
    expect(p1.datetakengranularity).toBe("0");
    expect(p1.tags).toBe("2024");
    expect(p1.ispublic).toBe("0");
    expect(p1.isfriend).toBe("0");
    expect(p1.isfamily).toBe("0");
    expect(p1.geo).toEqual({ latitude: 48.8566, longitude: 2.3522 });

    const p2 = photos.find((p) => p.title === "IMG_0002")!;
    expect(p2.datetaken).toBe("2023-01-02 03:04:05");
    expect(p2.tags).toBe("2023");

    const clip = photos.find((p) => p.title === "clip")!;
    expect(clip.media).toBe("video");
    expect(clip.mediaStatus).toBe("ready");
    expect(clip.tags).toBe("2024");
    expect(clip.datetaken).toBe("2024-06-01 08:00:00");

    const albums = [...mock.albums.values()];
    expect(albums.map((a) => a.title).sort()).toEqual(["Family", "Paris"]);
    const paris = albums.find((a) => a.title === "Paris")!;
    const family = albums.find((a) => a.title === "Family")!;
    expect([...paris.photoIds]).toEqual([p1.id]);
    expect([...family.photoIds]).toEqual([p2.id]);

    const state = loadState(paths.stateFile);
    expect(Object.keys(state.albums).sort()).toEqual(["Family", "Paris"]);
    const entries = readUploadEntries(paths.walFile);
    expect(entries.length).toBe(3);

    const report = await verifyTransfer({ api: mock, entries, state });
    expect(report.ok).toBe(true);
    expect(report.required).toBe(3);
    expect(report.found).toBe(3);
    expect(report.privacy).toMatchObject({ checked: 3, ok: 3, bad: 0 });
    expect(report.dates).toMatchObject({ checked: 3, ok: 3, bad: 0 });
    expect(report.tags).toMatchObject({ checked: 3, ok: 3, bad: 0 });
    expect(report.videos).toMatchObject({ checked: 1, ready: 1, pending: 0, failed: 0 });
    expect(report.albums).toMatchObject({ checked: 2, ok: 2, bad: 0 });

    const status = readJson<Record<string, unknown>>(paths.statusFile, {});
    expect(status.phase).toBe("done");
    expect(status.uploaded).toBe(3);

    // Re-running is idempotent: nothing is re-uploaded, no duplicate albums.
    const engine2 = createTransferEngine({
      paths,
      api: mock,
      groups,
      includeVideos: true,
      privateUploads: true,
      concurrency: 3,
    });
    const snap2 = engine2.getSnapshot();
    expect(snap2.total).toBe(3);
    expect(snap2.skipped).toBe(3);
    expect(snap2.done).toBe(3);
    expect(snap2.albumsDone).toBe(2);
    const summary2 = await engine2.run();
    expect(summary2.uploadedThisRun).toBe(0);
    expect(summary2.alreadyUploaded).toBe(3);
    expect(mock.uploadCalls).toBe(3);
    expect(mock.photos.size).toBe(3);
    expect(mock.albums.size).toBe(2);
  });

  test("does not touch pre-existing albums or photos with the same title", async () => {
    const { scan, groups, paths } = await fixtureSetup();
    const mock = new MockFlickr();
    const oldAlbum = mock.seedAlbum({
      title: "Paris",
      createdAt: new Date(Date.now() - 30 * 86400 * 1000).toISOString(),
    });
    const oldPhoto = mock.seedPhoto({
      id: "555555",
      title: "IMG_0001",
      ispublic: "1",
      uploadedAtSec: Math.floor(Date.now() / 1000) - 86400,
    });

    const engine = createTransferEngine({
      paths,
      api: mock,
      groups,
      includeVideos: true,
      privateUploads: true,
      concurrency: 2,
    });
    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(3);

    const parisAlbums = [...mock.albums.values()].filter((a) => a.title === "Paris");
    expect(parisAlbums.length).toBe(2);
    expect(oldAlbum.photoIds.size).toBe(0);
    expect(oldPhoto.ispublic).toBe("1");
    expect(oldPhoto.albumIds.size).toBe(0);

    const state = loadState(paths.stateFile);
    expect(state.albums.Paris.id).not.toBe(oldAlbum.id);
    const newParis = mock.albums.get(state.albums.Paris.id)!;
    expect(newParis.photoIds.size).toBe(1);
    const entry1 = readUploadEntries(paths.walFile).find((e) => e.title === "IMG_0001")!;
    expect(newParis.photoIds.has(entry1.flickrId)).toBe(true);
    expect(oldPhoto.id).not.toBe(entry1.flickrId);
  });

  test("resumes an upload recorded in the WAL and repairs missing metadata without re-uploading", async () => {
    const { fixture, groups, paths } = await fixtureSetup();
    const mock = new MockFlickr();
    const group = groups.find((g) => g.title === "IMG_0001")!;
    const flickrId = await mock.uploadPhoto(group.primary.localPath, {
      title: group.title,
      description: "",
      tags: [],
      isPublic: true,
      isFamily: false,
      isFriend: false,
    });
    expect(mock.uploadCalls).toBe(1);
    const entry: UploadWalEntry = {
      type: "upload",
      groupId: group.groupId,
      flickrId,
      title: group.title,
      uploadedAt: new Date().toISOString(),
      date: group.date.toISOString(),
      yearTag: group.tagYear,
      albums: group.albums,
      isVideo: group.isVideo,
      localPath: group.primary.localPath,
      private: true,
      size: group.size,
      geo: group.geo,
    };
    atomicWrite(paths.walFile, JSON.stringify(entry) + "\n");

    const engine = createTransferEngine({
      paths,
      api: mock,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
      concurrency: 1,
    });
    const before = engine.getSnapshot();
    expect(before.skipped).toBe(0);
    expect(before.postPending).toBe(1);

    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(0);
    expect(summary.alreadyUploaded).toBe(0);
    expect(summary.postFailed).toBe(0);
    expect(mock.uploadCalls).toBe(1);
    expect(mock.photos.size).toBe(1);

    const p = mock.photos.get(flickrId)!;
    expect(p.ispublic).toBe("0");
    expect(p.datetaken).toBe("2024-05-01 12:34:56");
    expect(p.datetakengranularity).toBe("0");
    expect(p.tags).toBe("2024");
    expect(p.geo).toEqual({ latitude: 48.8566, longitude: 2.3522 });
    const paris = [...mock.albums.values()].find((a) => a.title === "Paris")!;
    expect(paris.photoIds.has(flickrId)).toBe(true);

    const report = await verifyTransfer({
      api: mock,
      entries: readUploadEntries(paths.walFile),
      state: loadState(paths.stateFile),
    });
    expect(report.ok).toBe(true);

    const engine2 = createTransferEngine({
      paths,
      api: mock,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
    });
    expect(engine2.getSnapshot().skipped).toBe(1);
    void fixture;
  });

  test("recovers a lost upload response by title instead of creating a duplicate", async () => {
    const { groups, paths } = await fixtureSetup();
    const group = groups.find((g) => g.title === "IMG_0002")!;
    let thrown = false;
    const mock = new MockFlickr({
      afterUpload: (photo) => {
        if (!thrown && photo.title === "IMG_0002") {
          thrown = true;
          throw new Error("socket hang up");
        }
      },
    });
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
      concurrency: 1,
    });
    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(1);
    expect(summary.recoveredThisRun).toBe(1);
    expect(summary.failedUploads).toBe(0);
    expect(summary.postFailed).toBe(0);
    expect(mock.uploadCalls).toBe(1);
    expect(mock.photos.size).toBe(1);
    const report = await verifyTransfer({
      api: mock,
      entries: readUploadEntries(paths.walFile),
      state: loadState(paths.stateFile),
    });
    expect(report.ok).toBe(true);
  });

  test("records permanent upload failures, leaves WAL empty, and succeeds on a later run", async () => {
    const { groups, paths } = await fixtureSetup();
    const group = groups.find((g) => g.title === "IMG_0002")!;
    const blocked = new MockFlickr({
      beforeUpload: (_file, params) => {
        if (params.title === "IMG_0002") throw new Error("File type was not recognised");
      },
    });
    const engine = createTransferEngine({
      paths,
      api: blocked,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
    });
    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(0);
    expect(summary.failedUploads).toBe(1);
    expect(summary.failures[0].permanent).toBe(true);
    expect(summary.failures[0].error).toContain("File type was not recognised");
    expect(readUploadEntries(paths.walFile).length).toBe(0);
    const failed = readJson<Record<string, unknown>>(paths.failedFile, {});
    expect(Object.keys(failed)).toEqual([group.groupId]);

    const working = new MockFlickr();
    const engine2 = createTransferEngine({
      paths,
      api: working,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
    });
    const summary2 = await engine2.run();
    expect(summary2.uploadedThisRun).toBe(1);
    expect(summary2.failedUploads).toBe(0);
    expect(readUploadEntries(paths.walFile).length).toBe(1);
    expect(Object.keys(readJson<Record<string, unknown>>(paths.failedFile, {}))).toEqual([]);
  });

  test("stops on a fatal Flickr auth error and reports it", async () => {
    const { groups, paths } = await fixtureSetup();
    const mock = new MockFlickr({
      beforeUpload: () => {
        throw Object.assign(new Error("Invalid API key"), { code: 96 });
      },
    });
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups,
      includeVideos: true,
      privateUploads: true,
      concurrency: 1,
    });
    const summary = await engine.run();
    expect(summary.fatalAuth).toBe(true);
    expect(summary.fatalError).toContain("Invalid API key");
    expect(summary.uploadedThisRun).toBe(0);
    expect(readUploadEntries(paths.walFile).length).toBe(0);
  });

  test("pauses and retries on rate limit without consuming a normal attempt", async () => {
    const { groups, paths } = await fixtureSetup();
    const group = groups.find((g) => g.title === "IMG_0002")!;
    class RateLimitOnce extends MockFlickr {
      private failed = false;
      pauses = 0;
      override async uploadPhoto(
        filePath: string,
        params: Parameters<MockFlickr["uploadPhoto"]>[1]
      ): Promise<string> {
        if (!this.failed) {
          this.failed = true;
          throw Object.assign(new Error("Flickr upload HTTP 429: Too Many Requests"), { status: 429 });
        }
        return super.uploadPhoto(filePath, params);
      }
      async pauseForRateLimit(): Promise<void> {
        this.pauses++;
      }
      getPauseUntil(): number {
        return 0;
      }
    }
    const mock = new RateLimitOnce();
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups: [group],
      includeVideos: true,
      privateUploads: true,
      concurrency: 1,
    });
    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(1);
    expect(summary.failedUploads).toBe(0);
    expect(mock.pauses).toBe(1);
    expect(mock.uploadCalls).toBe(1);
    expect(mock.photos.size).toBe(1);
  });
});

describe("Local cleanup after verification", () => {
  test("deletes only files of uploaded groups inside the scanned roots", async () => {
    const { fixture, scan, groups, paths } = await fixtureSetup();
    const mock = new MockFlickr();
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups,
      scanRoots: scan.googlePhotosDirs,
      includeVideos: true,
      privateUploads: true,
      concurrency: 1,
      limit: 1, // only the earliest group (IMG_0002, 2023) is uploaded
    });
    const summary = await engine.run();
    expect(summary.uploadedThisRun).toBe(1);
    const uploaded = readUploadEntries(paths.walFile);
    expect(uploaded.map((e) => e.title)).toEqual(["IMG_0002"]);

    const g1 = path.join(fixture.googlePhotosDir, "Family", "IMG_0002.jpg");
    const g1s = g1 + ".supplemental-metadata.json";
    const g1other = path.join(fixture.googlePhotosDir, "Photos from 2024", "IMG_0002.jpg");
    const g1others = g1other + ".supplemental-metadata.json";
    const g2 = path.join(fixture.googlePhotosDir, "Paris", "IMG_0001.jpg");
    const clip = path.join(fixture.googlePhotosDir, "Photos from 2024", "clip.mp4");
    const webp = path.join(fixture.googlePhotosDir, "Photos from 2024", "unsupported.webp");
    const outside = path.join(fixture.root, "keep-me-outside.txt");
    for (const f of [g1, g1s, g1other, g1others, g2, clip, webp, outside]) {
      expect(fs.existsSync(f)).toBe(true);
    }

    const res = deleteUploadedLocalFiles({
      paths,
      groups,
      scanRoots: scan.googlePhotosDirs,
    });
    expect(res.groupsEligible).toBe(1);
    expect(res.groupsNotUploaded).toBe(2);
    expect(res.deletedMediaFiles).toBe(2);
    expect(res.deletedSidecars).toBe(2);
    expect(res.bytesFreed).toBeGreaterThan(0);
    for (const f of [g1, g1s, g1other, g1others]) expect(fs.existsSync(f)).toBe(false);
    for (const f of [g2, clip, webp, outside]) expect(fs.existsSync(f)).toBe(true);
  });

  test("never deletes paths outside the scanned roots", async () => {
    const { fixture, scan, groups, paths } = await fixtureSetup();
    const mock = new MockFlickr();
    const engine = createTransferEngine({
      paths,
      api: mock,
      groups,
      scanRoots: scan.googlePhotosDirs,
      includeVideos: true,
      privateUploads: true,
      concurrency: 2,
    });
    await engine.run();
    const wrongRoot = path.join(fixture.root, "not-the-takeout");
    fs.mkdirSync(wrongRoot, { recursive: true });
    const res = deleteUploadedLocalFiles({ paths, groups, scanRoots: [wrongRoot] });
    expect(res.deletedMediaFiles).toBe(0);
    expect(res.deletedSidecars).toBe(0);
    expect(res.skippedOutsideRoots).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(fixture.googlePhotosDir, "Paris", "IMG_0001.jpg"))).toBe(true);
  });
});

describe("Verification report (negative cases)", () => {
  test("detects missing photos, wrong privacy/date/tags, unready videos and missing albums", async () => {
    const fixture = createTakeoutFixture();
    cleanups.push(fixture.cleanup);
    const paths = makePaths(fixture.root);
    const nowSec = Math.floor(Date.now() / 1000);
    const mock = new MockFlickr();
    const badId = "90000000001";
    mock.seedPhoto({
      id: badId,
      title: "Bad",
      uploadedAtSec: nowSec,
      ispublic: "1",
      tags: "wrong",
      datetaken: "2000-01-01 00:00:00",
      datetakengranularity: "0",
      media: "video",
      mediaStatus: "pending",
    });
    const uploadedAt = new Date().toISOString();
    const entry = (groupId: string, flickrId: string, title: string, isVideo: boolean): UploadWalEntry => ({
      type: "upload",
      groupId,
      flickrId,
      title,
      uploadedAt,
      date: "2024-05-01T12:34:56.000Z",
      yearTag: "2024",
      albums: ["Paris"],
      isVideo,
      localPath: path.join(fixture.googlePhotosDir, "Paris", "IMG_0001.jpg"),
      private: true,
    });
    const entries = [entry("g-bad", badId, "Bad", true), entry("g-missing", "999999", "Missing", false)];
    const state: TransferState = {
      version: 1,
      startedAt: new Date(Date.now() - 3600_000).toISOString(),
      options: { includeVideos: true, privateUploads: true },
      albums: {},
      stats: { uploaded: 0, skippedExisting: 0, failed: 0, postFailed: 0 },
    };
    void paths;
    const report = await verifyTransfer({ api: mock, entries, state });
    expect(report.ok).toBe(false);
    expect(report.required).toBe(2);
    expect(report.found).toBe(1);
    expect(report.missing.map((m) => m.flickrId)).toEqual(["999999"]);
    expect(report.privacy.bad).toBe(1);
    expect(report.dates.bad).toBe(1);
    expect(report.tags.bad).toBe(1);
    expect(report.videos.pending).toBe(1);
    // One album check for the bad photo (no mapping) + one for the missing photo.
    expect(report.albums.bad).toBe(2);
    expect(report.albums.samples[0].reason).toBe("album mapping not found");
  });

  test("accepts intentionally public uploads when private=false is recorded", async () => {
    const fixture = createTakeoutFixture();
    cleanups.push(fixture.cleanup);
    const nowSec = Math.floor(Date.now() / 1000);
    const mock = new MockFlickr();
    mock.seedPhoto({
      id: "42",
      title: "Public photo",
      uploadedAtSec: nowSec,
      ispublic: "1",
      tags: "2024",
      datetaken: "2024-05-01 12:34:56",
      datetakengranularity: "0",
      media: "photo",
    });
    const entry: UploadWalEntry = {
      type: "upload",
      groupId: "g-public",
      flickrId: "42",
      title: "Public photo",
      uploadedAt: new Date().toISOString(),
      date: "2024-05-01T12:34:56.000Z",
      yearTag: "2024",
      albums: [],
      isVideo: false,
      localPath: path.join(fixture.googlePhotosDir, "Paris", "IMG_0001.jpg"),
      private: false,
    };
    const state: TransferState = {
      version: 1,
      startedAt: new Date(Date.now() - 3600_000).toISOString(),
      options: { includeVideos: true, privateUploads: false },
      albums: {},
      stats: { uploaded: 0, skippedExisting: 0, failed: 0, postFailed: 0 },
    };
    const report = await verifyTransfer({ api: mock, entries: [entry], state });
    expect(report.ok).toBe(true);
    expect(report.privacy.ok).toBe(1);
  });
});

// Keep TypeScript happy about the exported type import used only in annotations.
export type _MockPhoto = MockPhoto;
