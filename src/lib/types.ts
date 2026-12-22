export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export interface TakeoutUnit {
  /** Stable id: timestamp + normalized title, or a path-based id for sidecar-less files. */
  id: string;
  /** Identity used to collapse copies of the same item across album/year folders. */
  key: string;
  title: string;
  filename: string;
  localPath: string;
  size: number;
  mimeType: string;
  isVideo: boolean;
  takenSec: number;
  description: string;
  geo?: GeoPoint;
  /** Matching Takeout JSON sidecar for this media file, when found. */
  sidecarPath?: string;
  /** Album folders this item appeared in (year folders are not albums). */
  albums: string[];
}

export interface UploadGroup {
  groupId: string;
  title: string;
  date: Date;
  tagYear: string;
  description: string;
  geo?: GeoPoint;
  albums: string[];
  mimeType: string;
  isVideo: boolean;
  size: number;
  primary: TakeoutUnit;
  units: TakeoutUnit[];
}

export interface ScanResult {
  googlePhotosDirs: string[];
  units: TakeoutUnit[];
  skippedUnsupported: Array<{ filename: string; ext: string }>;
}

export interface PlanSummary {
  totalGroups: number;
  photos: number;
  videos: number;
  albums: string[];
  duplicateUnitsCollapsed: number;
  skippedUnsupported: number;
  totalBytes: number;
  videosOver1GB: number;
}

export interface UploadWalEntry {
  type: "upload";
  groupId: string;
  flickrId: string;
  title: string;
  uploadedAt: string;
  /** Exact photo-taken time, ISO 8601 (UTC). */
  date: string;
  yearTag: string;
  albums: string[];
  isVideo: boolean;
  localPath: string;
  private: boolean;
  size?: number;
  geo?: GeoPoint;
}

export interface PostWalEntry {
  type: "post";
  groupId: string;
  flickrId: string;
  op: "private" | "album" | "date" | "tags" | "geo";
  album?: string;
  at: string;
}

export type WalEntry = UploadWalEntry | PostWalEntry;

export interface TransferOptions {
  from?: Date;
  to?: Date;
  includeVideos: boolean;
  privateUploads: boolean;
  concurrency: number;
  limit?: number;
  dryRun?: boolean;
}

export interface AlbumRef {
  id: string;
  title: string;
  createdAt: string;
}

export interface TransferState {
  version: 1;
  startedAt: string;
  firstUploadAt?: string;
  lastRunAt?: string;
  options: {
    from?: string;
    to?: string;
    includeVideos: boolean;
    privateUploads: boolean;
  };
  albums: Record<string, AlbumRef>;
  stats: {
    uploaded: number;
    skippedExisting: number;
    failed: number;
    postFailed: number;
  };
}

export interface VerifyPhoto {
  id: string;
  title: string;
  datetaken: string;
  datetakengranularity: string;
  tags: string;
  ispublic: string | number;
  isfriend: string | number;
  isfamily: string | number;
  media?: string;
  mediaStatus?: string;
}

export interface FlickrApi {
  readonly kind: "live" | "mock";
  checkAuth(): Promise<{ userId: string; username: string }>;
  uploadPhoto(
    filePath: string,
    params: {
      title: string;
      description: string;
      tags: string[];
      isPublic: boolean;
      isFamily: boolean;
      isFriend: boolean;
    }
  ): Promise<string>;
  setDates(photoId: string, date: Date): Promise<void>;
  setMeta(photoId: string, title: string, description: string): Promise<void>;
  addTags(photoId: string, tags: string[]): Promise<void>;
  setPerms(photoId: string, isPublic: boolean): Promise<void>;
  setLocation(photoId: string, lat: number, lon: number): Promise<void>;
  createAlbum(title: string, description: string, primaryPhotoId: string): Promise<string>;
  addPhotoToAlbum(albumId: string, photoId: string): Promise<void>;
  listPhotosSince(minUploadDate: number): Promise<VerifyPhoto[]>;
  listAlbums(): Promise<AlbumRef[]>;
  listAlbumPhotoIds(albumId: string): Promise<string[]>;
  getPhotoInfo(photoId: string): Promise<Record<string, unknown>>;
  /** Live API only: pause shared limiter after HTTP 429. */
  pauseForRateLimit?(reason?: string): Promise<void>;
  /** Live API only: epoch ms until which rate-limited calls are paused, if any. */
  getPauseUntil?(): number;
}
