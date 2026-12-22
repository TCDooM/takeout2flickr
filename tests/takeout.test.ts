import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createZipFile, createTakeoutFixture, makeTempDir, scanFixture } from "./helpers";
import {
  detectTakeoutZips,
  extractTakeoutZips,
  findTakeoutZipFolder,
  type ExtractProgress,
} from "../src/lib/extract";
import { filterGroups, summarizePlan } from "../src/lib/takeout";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("Takeout scanner and grouping", () => {
  test("reads sidecars, unions albums, collapses copies, reports unsupported formats", async () => {
    const fixture = createTakeoutFixture();
    cleanups.push(fixture.cleanup);
    const { scan, groups } = await scanFixture(fixture.exportDir);

    expect(scan.googlePhotosDirs.length).toBe(1);
    expect(scan.units.length).toBe(5);
    expect(scan.skippedUnsupported.map((s) => s.ext)).toEqual([".webp"]);

    const plan = summarizePlan(scan.units, groups, scan.skippedUnsupported.length);
    expect(plan.totalGroups).toBe(3);
    expect(plan.photos).toBe(2);
    expect(plan.videos).toBe(1);
    expect(plan.albums).toEqual(["Family", "Paris"]);
    expect(plan.duplicateUnitsCollapsed).toBe(2);
    expect(plan.skippedUnsupported).toBe(1);
    expect(plan.videosOver1GB).toBe(0);
    expect(plan.totalBytes).toBeGreaterThan(0);

    expect(groups.map((g) => g.title)).toEqual(["IMG_0002", "IMG_0001", "clip"]);
    const g1 = groups.find((g) => g.title === "IMG_0001")!;
    expect(g1.albums).toEqual(["Paris"]);
    expect(g1.units.length).toBe(2);
    expect(g1.date.toISOString()).toBe("2024-05-01T12:34:56.000Z");
    expect(g1.tagYear).toBe("2024");
    expect(g1.description).toBe("First photo");
    expect(g1.geo).toEqual({ latitude: 48.8566, longitude: 2.3522 });
    expect(g1.isVideo).toBe(false);
    expect(g1.mimeType).toBe("image/jpeg");
    expect(g1.units.every((u) => Boolean(u.sidecarPath))).toBe(true);

    const g2 = groups.find((g) => g.title === "IMG_0002")!;
    expect(g2.albums).toEqual(["Family"]);
    expect(g2.date.toISOString()).toBe("2023-01-02T03:04:05.000Z");
    expect(g2.tagYear).toBe("2023");

    const clip = groups.find((g) => g.title === "clip")!;
    expect(clip.isVideo).toBe(true);
    expect(clip.albums).toEqual([]);
    expect(clip.date.toISOString()).toBe("2024-06-01T08:00:00.000Z");
    expect(clip.tagYear).toBe("2024");
  });

  test("date range, video and limit filters", async () => {
    const fixture = createTakeoutFixture();
    cleanups.push(fixture.cleanup);
    const { groups } = await scanFixture(fixture.exportDir);

    const y2024 = filterGroups(groups, {
      from: new Date(2024, 0, 1, 0, 0, 0, 0),
      to: new Date(2024, 11, 31, 23, 59, 59, 999),
      includeVideos: true,
    });
    expect(y2024.map((g) => g.title)).toEqual(["IMG_0001", "clip"]);

    const noVideos = filterGroups(groups, {
      from: new Date(2024, 0, 1),
      to: new Date(2024, 11, 31, 23, 59, 59),
      includeVideos: false,
    });
    expect(noVideos.map((g) => g.title)).toEqual(["IMG_0001"]);

    const limited = filterGroups(groups, {
      includeVideos: true,
      limit: 2,
    });
    expect(limited.length).toBe(2);
  });

  test("errors clearly when no Google Photos folder exists", async () => {
    const dir = makeTempDir("t2f-empty-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    let message = "";
    try {
      await scanFixture(dir);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('No "Google Photos" folder found');
  });
});

describe("Takeout zip detection and extraction", () => {
  test("prefers takeout-named zips, falls back to any zip, and lists incomplete downloads", () => {
    const dir = makeTempDir("t2f-zips-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, "other.zip"), "x");
    let found = findTakeoutZipFolder([dir])!;
    expect(found.takeoutNamed).toBe(false);
    expect(found.zips.map((z) => z.name)).toEqual(["other.zip"]);

    fs.writeFileSync(path.join(dir, "takeout-20260101T000000Z-001.zip"), "x");
    fs.writeFileSync(path.join(dir, "takeout-20260101T000000Z-002.zip"), "x");
    fs.writeFileSync(path.join(dir, "takeout-20260101T000000Z-003.zip.crdownload"), "x");
    found = findTakeoutZipFolder([dir])!;
    expect(found.takeoutNamed).toBe(true);
    expect(found.zips.map((z) => z.name).sort()).toEqual([
      "takeout-20260101T000000Z-001.zip",
      "takeout-20260101T000000Z-002.zip",
    ]);
    expect(detectTakeoutZips(dir).length).toBe(2);

    const noTakeout = makeTempDir("t2f-nozips-");
    cleanups.push(() => fs.rmSync(noTakeout, { recursive: true, force: true }));
    fs.writeFileSync(path.join(noTakeout, "holiday.zip"), "x");
    expect(findTakeoutZipFolder([noTakeout])?.takeoutNamed).toBe(false);
  });

  test("extracts nested files, blocks traversal, resumes via manifest, and skips existing files", async () => {
    const dir = makeTempDir("t2f-extract-");
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const zipPath = path.join(dir, "takeout-part.zip");
    createZipFile(zipPath, {
      "Takeout/Google Photos/Photos from 2024/zip_photo.jpg": "jpeg-bytes",
      "Takeout/Google Photos/Photos from 2024/zip_photo.jpg.supplemental-metadata.json": '{"title":"zip_photo.jpg"}',
      "__MACOSX/._junk": "junk",
    });
    const stat = fs.statSync(zipPath);
    const zips = [{ path: zipPath, name: "takeout-part.zip", size: stat.size }];
    const dest = path.join(dir, "extracted");
    const manifestFile = path.join(dir, "state", "manifest.json");
    const progress: ExtractProgress[] = [];

    const first = await extractTakeoutZips(zips, dest, manifestFile, (p) => progress.push(p));
    expect(first.extracted).toBe(true);
    expect(first.written).toBe(2);
    expect(first.skipped).toBe(0);
    expect(progress.length).toBeGreaterThan(0);
    expect(
      fs.readFileSync(
        path.join(dest, "Takeout", "Google Photos", "Photos from 2024", "zip_photo.jpg"),
        "utf8"
      )
    ).toBe("jpeg-bytes");
    expect(fs.existsSync(path.join(dir, "escape.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "..", "escape.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "__MACOSX"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).entriesWritten).toBe(2);

    // A zip that tries to escape the destination is rejected by yauzl before
    // any entry is written.
    const evilZip = path.join(dir, "evil.zip");
    createZipFile(evilZip, { "../escape.txt": "must not be written" });
    const evilManifest = path.join(dir, "state", "evil-manifest.json");
    await expect(
      extractTakeoutZips([{ path: evilZip, name: "evil.zip", size: fs.statSync(evilZip).size }], dest, evilManifest)
    ).rejects.toThrow(/invalid relative path/i);
    expect(fs.existsSync(path.join(dir, "escape.txt"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "..", "escape.txt"))).toBe(false);
    expect(fs.existsSync(evilManifest)).toBe(false);

    const second = await extractTakeoutZips(zips, dest, manifestFile);
    expect(second).toEqual({ extracted: false, written: 0, skipped: 0 });
    expect(progress[progress.length - 1].entryTotal).toBe(3);

    // Different zip list (new part downloaded) -> re-extract, keeping existing files.
    const zips2 = [...zips, { path: path.join(dir, "extra.zip"), name: "takeout-part-2.zip", size: 1 }];
    createZipFile(zips2[1].path, {
      "Takeout/Google Photos/Photos from 2024/zip_photo.jpg": "jpeg-bytes",
      "Takeout/Google Photos/Photos from 2024/second.jpg": "second-bytes",
    });
    const third = await extractTakeoutZips(zips2, dest, manifestFile);
    expect(third.extracted).toBe(true);
    expect(third.written).toBe(1);
    expect(third.skipped).toBe(3);
    expect(
      fs.readFileSync(path.join(dest, "Takeout", "Google Photos", "Photos from 2024", "second.jpg"), "utf8")
    ).toBe("second-bytes");
  });
});
