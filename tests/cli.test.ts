import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTakeoutFixture, createZipFile, makeTempDir } from "./helpers";
import { readUploadEntries } from "../src/lib/wal";

const ROOT = path.resolve(import.meta.dir, "..");
const ENTRY = path.join(ROOT, "src", "index.ts");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}): RunResult {
  const downloads = path.join(home, "downloads");
  fs.mkdirSync(downloads, { recursive: true });
  const res = spawnSync(process.execPath, ["run", ENTRY, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      TAKEOUT2FLICKR_HOME: home,
      TAKEOUT2FLICKR_DOWNLOADS_DIR: downloads,
      TAKEOUT2FLICKR_NO_BROWSER: "1",
      NO_COLOR: "1",
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 90_000,
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

function freshHome(prefix = "t2f-cli-home-"): string {
  const home = makeTempDir(prefix);
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function freshFixture() {
  const fixture = createTakeoutFixture();
  cleanups.push(fixture.cleanup);
  return fixture;
}

describe("CLI commands", () => {
  test("help, version, unknown command and status --json", () => {
    const home = freshHome();
    const help = runCli(["help"], home);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("USAGE");
    expect(help.stdout).toContain("--confirm-delete");
    expect(help.stdout).toContain("private by default");

    const version = runCli(["--version"], home);
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

    const unknown = runCli(["frobnicate"], home);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("Unknown command");

    const status = runCli(["status", "--json"], home);
    expect(status.status).toBe(0);
    const json = JSON.parse(status.stdout);
    expect(json.version).toBe(version.stdout.trim());
    expect(json.auth.connected).toBe(false);
    expect(json.uploads.completedEntries).toBe(0);
    expect(json.lastRun).toBeNull();
  });

  test("dry run scans the Takeout fixture and touches nothing", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const res = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--dry-run", "--no-videos"],
      home
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Takeout scan complete");
    expect(res.stdout).toContain("Selected for transfer");
    expect(res.stdout).toContain("Dry run");
    expect(res.stdout).toContain("videos skipped");
    expect(res.stdout).not.toMatch(/Connected to Flickr/);
    expect(fs.existsSync(path.join(home, "state", "uploaded.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  });

  test("rejects invalid dates and invalid option values", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const badDate = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--dry-run", "--from", "2024-02-31"],
      home
    );
    expect(badDate.status).toBe(1);
    expect(badDate.stderr).toContain("Invalid calendar date");

    const badRange = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--dry-run", "--from", "2025", "--to", "2024"],
      home
    );
    expect(badRange.status).toBe(1);
    expect(badRange.stderr).toContain("Start date");

    const badConcurrency = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--dry-run", "--concurrency", "99"],
      home
    );
    expect(badConcurrency.status).toBe(1);
    expect(badConcurrency.stderr).toContain("--concurrency");

    const noVerifyDelete = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--delete-after", "--no-verify"],
      home
    );
    expect(noVerifyDelete.status).toBe(1);
    expect(noVerifyDelete.stderr).toContain("--delete-after requires verification");
  });

  test("refuses to start unattended without --yes", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const res = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--mock-flickr"],
      home
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Refusing to start unattended without --yes");
    expect(fs.existsSync(path.join(home, "state", "uploaded.jsonl"))).toBe(false);
  });

  test("mock transfer uploads, verifies, and records status", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const res = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--mock-flickr", "--yes", "--home", home],
      home
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("MOCK FLICKR MODE");
    expect(res.stdout).toContain("Transfer finished");
    expect(res.stdout).toContain("Uploaded this run:   3");
    expect(res.stdout).toContain("Flickr verification:");
    expect(res.stdout).toContain("PASS");

    const entries = readUploadEntries(path.join(home, "state", "uploaded.jsonl"));
    expect(entries.map((e) => e.title).sort()).toEqual(["IMG_0001", "IMG_0002", "clip"]);
    expect(entries.every((e) => e.private === true)).toBe(true);
    const posts = fs
      .readFileSync(path.join(home, "state", "post.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    // private x3, album Paris + Family, date x3, tags x3, geo x1
    expect(posts.length).toBe(12);
    expect(posts.filter((p) => p.op === "album").map((p) => p.album).sort()).toEqual(["Family", "Paris"]);

    const status = runCli(["status", "--json", "--home", home], home);
    expect(status.status).toBe(0);
    const json = JSON.parse(status.stdout);
    expect(json.uploads.completedEntries).toBe(3);
    expect(json.uploads.failed).toBe(0);
    expect(json.uploads.postFailed).toBe(0);
    expect(json.lastRun.phase).toBe("done");
    expect(json.lastRun.uploaded).toBe(3);
    expect(json.state.albumsMapped).toBe(2);

    const verify = runCli(["verify", "--json", "--home", home], home);
    // Live verify with no auth must fail clearly with exit 2 (no network call).
    expect(verify.status).toBe(2);
    expect(verify.stderr).toContain("Run the wizard or `takeout2flickr auth` first");
  });

  test("--delete-after refuses unattended deletion without --confirm-delete", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const media = path.join(fixture.googlePhotosDir, "Paris", "IMG_0001.jpg");
    const res = runCli(
      ["transfer", "--takeout", fixture.exportDir, "--mock-flickr", "--yes", "--delete-after", "--home", home],
      home
    );
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("PASS");
    expect(res.stderr).toContain("Refusing unattended local deletion without --confirm-delete");
    expect(fs.existsSync(media)).toBe(true);
    expect(fs.existsSync(media + ".supplemental-metadata.json")).toBe(true);
  });

  test("--delete-after --confirm-delete removes only uploaded local Takeout files", () => {
    const home = freshHome();
    const fixture = freshFixture();
    const gp = fixture.googlePhotosDir;
    const uploadedFiles = [
      path.join(gp, "Paris", "IMG_0001.jpg"),
      path.join(gp, "Paris", "IMG_0001.jpg.supplemental-metadata.json"),
      path.join(gp, "Photos from 2024", "IMG_0001.jpg"),
      path.join(gp, "Photos from 2024", "IMG_0001.jpg.supplemental-metadata.json"),
      path.join(gp, "Family", "IMG_0002.jpg"),
      path.join(gp, "Family", "IMG_0002.jpg.supplemental-metadata.json"),
      path.join(gp, "Photos from 2024", "IMG_0002.jpg"),
      path.join(gp, "Photos from 2024", "IMG_0002.jpg.supplemental-metadata.json"),
      path.join(gp, "Photos from 2024", "clip.mp4"),
      path.join(gp, "Photos from 2024", "clip.mp4.supplemental-metadata.json"),
    ];
    const keptFiles = [
      path.join(gp, "Photos from 2024", "unsupported.webp"),
      path.join(fixture.root, "keep-me-outside.txt"),
    ];
    for (const f of [...uploadedFiles, ...keptFiles]) expect(fs.existsSync(f)).toBe(true);

    const res = runCli(
      [
        "transfer",
        "--takeout",
        fixture.exportDir,
        "--mock-flickr",
        "--yes",
        "--delete-after",
        "--confirm-delete",
        "--home",
        home,
      ],
      home
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("PASS");
    expect(res.stdout).toContain("Deleted 5 local media file(s) and 5 sidecar(s)");
    for (const f of uploadedFiles) expect(fs.existsSync(f)).toBe(false);
    for (const f of keptFiles) expect(fs.existsSync(f)).toBe(true);
  });

  test("reset requires --yes when non-interactive and clears state", () => {
    const home = freshHome();
    const fixture = freshFixture();
    fs.mkdirSync(path.join(home, "state"), { recursive: true });
    fs.writeFileSync(path.join(home, "state", "dummy.txt"), "x");
    const refused = runCli(["reset"], home);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Refusing to reset without --yes");
    expect(fs.existsSync(path.join(home, "state", "dummy.txt"))).toBe(true);

    const cleared = runCli(["reset", "--yes"], home);
    expect(cleared.status).toBe(0);
    expect(fs.existsSync(path.join(home, "state", "dummy.txt"))).toBe(false);
    void fixture;
  });

  test("extract finds takeout zips in the downloads override folder", () => {
    const home = freshHome();
    const downloads = path.join(home, "downloads");
    fs.mkdirSync(downloads, { recursive: true });
    // createZipFile helper builds a real zip from text entries.
    createZipFile(path.join(downloads, "takeout-20260101T000000Z-001.zip"), {
      "Takeout/Google Photos/Photos from 2024/a.jpg": "abc",
    });
    const res = runCli(["extract", "--home", home], home);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Zip folder:");
    expect(fs.existsSync(path.join(home, "takeout", "Takeout", "Google Photos", "Photos from 2024", "a.jpg"))).toBe(true);
    expect(fs.existsSync(path.join(home, "state", "extract-manifest.json"))).toBe(true);
  });
});
