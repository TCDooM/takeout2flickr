import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getPaths, AppPaths } from "../src/lib/paths";
import { AuthConfig } from "../src/lib/auth";
import { buildGroups, scanTakeout } from "../src/lib/takeout";
import { ScanResult, UploadGroup } from "../src/lib/types";

export interface Fixture {
  root: string;
  exportDir: string;
  googlePhotosDir: string;
  cleanup: () => void;
}

function writeFile(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function sidecar(
  title: string,
  takenSec: number,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify(
    {
      title,
      description: "",
      creationTime: { timestamp: String(takenSec) },
      photoTakenTime: { timestamp: String(takenSec) },
      geoData: { latitude: 0, longitude: 0, altitude: 0 },
      ...extra,
    },
    null,
    2
  );
}

export function makeTempDir(prefix = "t2f-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Builds a small but realistic Takeout tree:
 *  - Paris/IMG_0001.jpg + Photos from 2024/IMG_0001.jpg  (same item, union album "Paris")
 *  - Family/IMG_0002.jpg + Photos from 2024/IMG_0002.jpg (same item, union album "Family")
 *  - Photos from 2024/clip.mp4 (video, no album)
 *  - Photos from 2024/unsupported.webp (skipped)
 * => 5 media units, 3 logical groups, albums {Family, Paris}, 1 skipped format.
 */
export function createTakeoutFixture(): Fixture {
  const root = makeTempDir("t2f-fixture-");
  const exportDir = path.join(root, "export");
  const googlePhotosDir = path.join(exportDir, "Takeout", "Google Photos");
  const p2024 = path.join(googlePhotosDir, "Photos from 2024");
  const paris = path.join(googlePhotosDir, "Paris");
  const family = path.join(googlePhotosDir, "Family");

  const img1 = Buffer.from("photo-one-content-identical-copy");
  const img2 = Buffer.from("photo-two-content-identical-copy");
  const cluster = Buffer.from("fake-video-bytes");
  const t1 = Date.UTC(2024, 4, 1, 12, 34, 56) / 1000;
  const t2 = Date.UTC(2023, 0, 2, 3, 4, 5) / 1000;
  const tv = Date.UTC(2024, 5, 1, 8, 0, 0) / 1000;

  writeFile(path.join(paris, "IMG_0001.jpg"), img1);
  writeFile(
    path.join(paris, "IMG_0001.jpg.supplemental-metadata.json"),
    sidecar("IMG_0001.jpg", t1, {
      description: "First photo",
      geoData: { latitude: 48.8566, longitude: 2.3522, altitude: 35 },
    })
  );
  writeFile(path.join(p2024, "IMG_0001.jpg"), img1);
  writeFile(
    path.join(p2024, "IMG_0001.jpg.supplemental-metadata.json"),
    sidecar("IMG_0001.jpg", t1, { description: "First photo" })
  );

  writeFile(path.join(family, "IMG_0002.jpg"), img2);
  writeFile(path.join(family, "IMG_0002.jpg.supplemental-metadata.json"), sidecar("IMG_0002.jpg", t2));
  writeFile(path.join(p2024, "IMG_0002.jpg"), img2);
  writeFile(path.join(p2024, "IMG_0002.jpg.supplemental-metadata.json"), sidecar("IMG_0002.jpg", t2));

  writeFile(path.join(p2024, "clip.mp4"), cluster);
  writeFile(path.join(p2024, "clip.mp4.supplemental-metadata.json"), sidecar("clip.mp4", tv));

  writeFile(path.join(p2024, "unsupported.webp"), Buffer.from("webp-bytes"));
  writeFile(path.join(root, "keep-me-outside.txt"), "do not delete");

  return {
    root,
    exportDir,
    googlePhotosDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export async function scanFixture(exportDir: string): Promise<{
  scan: ScanResult;
  groups: UploadGroup[];
}> {
  const scan = await scanTakeout([exportDir]);
  const groups = buildGroups(scan.units, { verifyDuplicates: true });
  return { scan, groups };
}

export function makePaths(root: string): AppPaths {
  const paths = getPaths(path.join(root, "appdata"));
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(paths.takeoutDir, { recursive: true });
  return paths;
}

export function mockAuth(): AuthConfig {
  return {
    flickrApiKey: "test-key",
    flickrApiSecret: "test-secret",
    flickrOAuthToken: "test-token",
    flickrOAuthTokenSecret: "test-token-secret",
    flickrUserId: "mock-user",
    flickrUsername: "mock_flickr_user",
  };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Minimal STORE-method ZIP writer (no external dependency) for extraction tests.
 * Entry names use forward slashes, as real Takeout zips do.
 */
export function createZipFile(filePath: string, entries: Record<string, string | Buffer>): void {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([...localParts, ...centralParts, eocd]));
}
