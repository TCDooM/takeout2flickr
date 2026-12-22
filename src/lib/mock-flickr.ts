import * as fs from "node:fs";
import * as path from "node:path";
import { AlbumRef, FlickrApi, GeoPoint, VerifyPhoto } from "./types";

export interface MockPhoto {
  id: string;
  title: string;
  description: string;
  datetaken: string;
  datetakengranularity: string;
  tags: string;
  ispublic: "0" | "1";
  isfriend: "0" | "1";
  isfamily: "0" | "1";
  media: "photo" | "video";
  mediaStatus: string;
  uploadedAtSec: number;
  geo?: GeoPoint;
  albumIds: Set<string>;
}

export interface MockAlbum {
  id: string;
  title: string;
  description: string;
  createdAt: string;
  photoIds: Set<string>;
}

export interface MockFlickrOptions {
  /** Called before a photo is stored; throw to simulate a failed upload. */
  beforeUpload?: (filePath: string, params: Record<string, unknown>) => void | Promise<void>;
  /** Called after a photo is stored; throw to simulate a lost response. */
  afterUpload?: (photo: MockPhoto) => void | Promise<void>;
  uploadDelayMs?: number;
  now?: () => number;
}

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".webm", ".3gp", ".mpg", ".mpeg", ".wmv"]);

function formatFlickrUtc(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

export class MockFlickr implements FlickrApi {
  readonly kind = "mock" as const;
  readonly photos = new Map<string, MockPhoto>();
  readonly albums = new Map<string, MockAlbum>();
  private nextPhotoId = 90000000001;
  private nextAlbumId = 72000000001;
  private options: MockFlickrOptions;
  uploadCalls = 0;

  constructor(options: MockFlickrOptions = {}) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  async checkAuth(): Promise<{ userId: string; username: string }> {
    return { userId: "mock-user", username: "mock_flickr_user" };
  }

  /** Add a pre-existing photo that this transfer did not create. */
  seedPhoto(photo: Partial<MockPhoto> & { title: string }): MockPhoto {
    const id = photo.id || String(this.nextPhotoId++);
    const uploadedAtSec = photo.uploadedAtSec ?? Math.floor(this.now() / 1000) - 86400;
    const stored: MockPhoto = {
      id,
      title: photo.title,
      description: photo.description ?? "",
      datetaken: photo.datetaken ?? formatFlickrUtc(new Date(this.now())),
      datetakengranularity: photo.datetakengranularity ?? "0",
      tags: photo.tags ?? "",
      ispublic: photo.ispublic ?? "0",
      isfriend: photo.isfriend ?? "0",
      isfamily: photo.isfamily ?? "0",
      media: photo.media ?? "photo",
      mediaStatus: photo.mediaStatus ?? "ready",
      uploadedAtSec,
      geo: photo.geo,
      albumIds: photo.albumIds ?? new Set<string>(),
    };
    this.photos.set(id, stored);
    return stored;
  }

  /** Add a pre-existing album that this transfer did not create. */
  seedAlbum(album: { title: string; createdAt?: string; photoIds?: string[] }): MockAlbum {
    const id = String(this.nextAlbumId++);
    const stored: MockAlbum = {
      id,
      title: album.title,
      description: "",
      createdAt: album.createdAt ?? new Date(this.now() - 30 * 86400 * 1000).toISOString(),
      photoIds: new Set(album.photoIds || []),
    };
    this.albums.set(id, stored);
    for (const pid of stored.photoIds) this.photos.get(pid)?.albumIds.add(id);
    return stored;
  }

  private requirePhoto(photoId: string): MockPhoto {
    const p = this.photos.get(String(photoId));
    if (!p) throw new Error(`Photo not found: ${photoId}`);
    return p;
  }

  async uploadPhoto(
    filePath: string,
    params: {
      title: string;
      description: string;
      tags: string[];
      isPublic: boolean;
      isFamily: boolean;
      isFriend: boolean;
    }
  ): Promise<string> {
    if (!fs.existsSync(filePath)) throw new Error(`No file found at ${filePath}`);
    if (fs.statSync(filePath).size === 0) throw new Error("File is empty");
    if (this.options.uploadDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.options.uploadDelayMs));
    }
    await this.options.beforeUpload?.(filePath, params);
    this.uploadCalls++;
    const id = String(this.nextPhotoId++);
    const isVideo = VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
    const stored: MockPhoto = {
      id,
      title: params.title,
      description: params.description,
      datetaken: formatFlickrUtc(new Date(this.now())),
      datetakengranularity: "1",
      tags: params.tags.join(" "),
      ispublic: params.isPublic ? "1" : "0",
      isfriend: params.isFriend ? "1" : "0",
      isfamily: params.isFamily ? "1" : "0",
      media: isVideo ? "video" : "photo",
      mediaStatus: isVideo ? "ready" : "ready",
      uploadedAtSec: Math.floor(this.now() / 1000),
      albumIds: new Set<string>(),
    };
    this.photos.set(id, stored);
    await this.options.afterUpload?.(stored);
    return id;
  }

  async setDates(photoId: string, date: Date): Promise<void> {
    const p = this.requirePhoto(photoId);
    p.datetaken = formatFlickrUtc(date);
    p.datetakengranularity = "0";
  }

  async setMeta(photoId: string, title: string, description: string): Promise<void> {
    const p = this.requirePhoto(photoId);
    p.title = title;
    p.description = description;
  }

  async addTags(photoId: string, tags: string[]): Promise<void> {
    this.requirePhoto(photoId).tags = tags.join(" ");
  }

  async setPerms(photoId: string, isPublic: boolean): Promise<void> {
    const p = this.requirePhoto(photoId);
    p.ispublic = isPublic ? "1" : "0";
    p.isfriend = "0";
    p.isfamily = "0";
  }

  async setLocation(photoId: string, lat: number, lon: number): Promise<void> {
    this.requirePhoto(photoId).geo = { latitude: lat, longitude: lon };
  }

  async createAlbum(title: string, description: string, primaryPhotoId: string): Promise<string> {
    const photo = this.requirePhoto(primaryPhotoId);
    const id = String(this.nextAlbumId++);
    const album: MockAlbum = {
      id,
      title,
      description,
      createdAt: new Date(this.now()).toISOString(),
      photoIds: new Set([photo.id]),
    };
    this.albums.set(id, album);
    photo.albumIds.add(id);
    return id;
  }

  async addPhotoToAlbum(albumId: string, photoId: string): Promise<void> {
    const album = this.albums.get(String(albumId));
    if (!album) throw new Error(`Album not found: ${albumId}`);
    const photo = this.requirePhoto(photoId);
    if (album.photoIds.has(photo.id)) throw new Error("Photo already in album");
    album.photoIds.add(photo.id);
    photo.albumIds.add(album.id);
  }

  async listPhotosSince(minUploadDate: number): Promise<VerifyPhoto[]> {
    return [...this.photos.values()]
      .filter((p) => p.uploadedAtSec >= minUploadDate)
      .sort((a, b) => a.uploadedAtSec - b.uploadedAtSec || Number(a.id) - Number(b.id))
      .map((p) => ({
        id: p.id,
        title: p.title,
        datetaken: p.datetaken,
        datetakengranularity: p.datetakengranularity,
        tags: p.tags,
        ispublic: p.ispublic,
        isfriend: p.isfriend,
        isfamily: p.isfamily,
        media: p.media,
        mediaStatus: p.mediaStatus,
      }));
  }

  async listAlbums(): Promise<AlbumRef[]> {
    return [...this.albums.values()]
      .filter((a) => a.title !== undefined)
      .map((a) => ({ id: a.id, title: a.title, createdAt: a.createdAt }));
  }

  async listAlbumPhotoIds(albumId: string): Promise<string[]> {
    const album = this.albums.get(String(albumId));
    if (!album) throw new Error(`Album not found: ${albumId}`);
    return [...album.photoIds];
  }

  async getPhotoInfo(photoId: string): Promise<Record<string, unknown>> {
    const p = this.requirePhoto(photoId);
    return {
      photo: {
        id: p.id,
        title: { _content: p.title },
        description: { _content: p.description },
        dates: { taken: p.datetaken, takengranularity: p.datetakengranularity },
        tags: { tag: p.tags.split(/\s+/).filter(Boolean).map((tag) => ({ _content: tag })) },
        permissions: {
          ispublic: p.ispublic,
          isfriend: p.isfriend,
          isfamily: p.isfamily,
        },
        location: p.geo ? { latitude: p.geo.latitude, longitude: p.geo.longitude } : undefined,
      },
    };
  }
}
