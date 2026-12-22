import * as fs from "node:fs";
import { PostWalEntry, UploadWalEntry, WalEntry } from "./types";

export interface PostOp {
  op: PostWalEntry["op"];
  album?: string;
  key: string;
}

export function postKey(groupId: string, op: PostWalEntry["op"], album?: string): string {
  return `${groupId}\u0000${op}\u0000${op === "album" ? album || "" : ""}`;
}

export function opsForEntry(entry: UploadWalEntry): PostOp[] {
  const ops: PostOp[] = [];
  if (entry.private) {
    ops.push({ op: "private", key: postKey(entry.groupId, "private") });
  }
  for (const album of entry.albums || []) {
    ops.push({ op: "album", album, key: postKey(entry.groupId, "album", album) });
  }
  ops.push({ op: "date", key: postKey(entry.groupId, "date") });
  ops.push({ op: "tags", key: postKey(entry.groupId, "tags") });
  if (entry.geo) {
    ops.push({ op: "geo", key: postKey(entry.groupId, "geo") });
  }
  return ops;
}

export function isPostComplete(entry: UploadWalEntry, postDone: Set<string>): boolean {
  return opsForEntry(entry).every((o) => postDone.has(o.key));
}

function readWalLines(walFile: string): WalEntry[] {
  let content: string;
  try {
    if (!fs.existsSync(walFile)) return [];
    content = fs.readFileSync(walFile, "utf8");
  } catch {
    return [];
  }
  const entries: WalEntry[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as WalEntry;
      if (parsed && typeof parsed === "object" && "type" in parsed) entries.push(parsed);
    } catch {
      // A partially written final line after a hard crash is ignored; that
      // group will simply be retried (and recovered if needed) next time.
    }
  }
  return entries;
}

/** All valid upload entries in WAL order (a group should appear once). */
export function readUploadEntries(walFile: string): UploadWalEntry[] {
  const out: UploadWalEntry[] = [];
  for (const entry of readWalLines(walFile)) {
    if (
      entry.type === "upload" &&
      typeof entry.groupId === "string" &&
      typeof entry.flickrId === "string" &&
      entry.flickrId.length > 0
    ) {
      out.push(entry);
    }
  }
  return out;
}

/** Map of groupId -> first upload entry. */
export function loadUploadMap(walFile: string): Map<string, UploadWalEntry> {
  const map = new Map<string, UploadWalEntry>();
  for (const entry of readUploadEntries(walFile)) {
    if (!map.has(entry.groupId)) map.set(entry.groupId, entry);
  }
  return map;
}

export function loadPostDone(postWalFile: string): Set<string> {
  const done = new Set<string>();
  for (const entry of readWalLines(postWalFile)) {
    if (
      entry.type === "post" &&
      typeof entry.groupId === "string" &&
      typeof entry.op === "string"
    ) {
      done.add(postKey(entry.groupId, entry.op, entry.album));
    }
  }
  return done;
}
