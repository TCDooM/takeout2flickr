import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthConfig } from "./auth";
import { AlbumRef, FlickrApi, VerifyPhoto } from "./types";
import { errInfo, isAuthError, isRateLimit, sleep } from "./util";

const REST_URL = "https://api.flickr.com/services/rest/";
const UPLOAD_URL = "https://up.flickr.com/services/upload/";

export class FlickrError extends Error {
  code?: number;
  status?: number;

  constructor(message: string, opts: { code?: number; status?: number } = {}) {
    super(message);
    this.name = "FlickrError";
    this.code = opts.code;
    this.status = opts.status;
  }
}

/**
 * Pause-and-escalate strategy for Flickr's hourly API quota (HTTP 429).
 * The first limit pauses for 5 minutes, then 10, 20 and 30 minutes.
 */
export class RateLimiter {
  pauseUntil = 0;
  private streak = 0;
  private lastRateLimitAt = 0;
  onPause?: (until: number, reason: string) => void;

  async wait(): Promise<void> {
    for (;;) {
      const now = Date.now();
      if (this.pauseUntil <= now) return;
      await sleep(Math.min(5_000, this.pauseUntil - now));
    }
  }

  noteRateLimit(reason: string): number {
    const now = Date.now();
    if (this.pauseUntil > now) return this.pauseUntil;
    if (now - this.lastRateLimitAt > 60 * 60 * 1000) this.streak = 0;
    this.streak = Math.min(this.streak + 1, 4);
    const minutes = [5, 10, 20, 30][this.streak - 1] ?? 30;
    this.pauseUntil = now + minutes * 60 * 1000;
    this.lastRateLimitAt = now;
    this.onPause?.(this.pauseUntil, reason);
    return this.pauseUntil;
  }
}

function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function signatureBaseString(
  method: string,
  url: string,
  params: Record<string, string>
): string {
  const sorted = Object.keys(params)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(params[key])}`)
    .join("&");
  return `${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(sorted)}`;
}

function hmacBase64(base: string, consumerSecret: string, tokenSecret: string): string {
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return crypto.createHmac("sha1", key).update(base).digest("base64");
}

function buildOAuthHeader(
  method: string,
  url: string,
  bodyParams: Record<string, string>,
  consumerKey: string,
  consumerSecret: string,
  token: string,
  tokenSecret: string
): string {
  const oauth: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: token,
    oauth_version: "1.0",
  };
  const all: Record<string, string> = { ...bodyParams, ...oauth };
  const base = signatureBaseString(method, url, all);
  const signature = hmacBase64(base, consumerSecret, tokenSecret);
  const headerParams: Record<string, string> = { ...oauth, oauth_signature: signature };
  return (
    "OAuth " +
    Object.entries(headerParams)
      .map(([key, value]) => `${percentEncode(key)}="${percentEncode(value)}"`)
      .join(", ")
  );
}

function arrayify<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "_content" in value) {
    return String((value as { _content?: unknown })._content ?? "");
  }
  return value === undefined || value === null ? "" : String(value);
}

async function readBlobForUpload(filePath: string): Promise<Blob> {
  // Bun ships a streaming Blob implementation and this tool's releases are
  // compiled with Bun, which keeps large video uploads out of JS memory.
  const bun = (globalThis as { Bun?: { file?: (p: string) => Blob } }).Bun;
  if (bun?.file) {
    try {
      return bun.file(filePath);
    } catch {
      // fall through to Node APIs
    }
  }
  const anyFs = fs as unknown as {
    openAsBlob?: (p: string, opts?: { type?: string }) => Promise<Blob>;
  };
  if (typeof anyFs.openAsBlob === "function") {
    return await anyFs.openAsBlob(filePath);
  }
  return new Blob([fs.readFileSync(filePath)]);
}

export interface LiveFlickrOptions {
  limiter?: RateLimiter;
  onPause?: (until: number, reason: string) => void;
  /** Override for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Override for tests; defaults to Flickr's REST endpoint. */
  restUrl?: string;
  /** Override for tests; defaults to Flickr's upload endpoint. */
  uploadUrl?: string;
}

export class LiveFlickr implements FlickrApi {
  readonly kind = "live" as const;
  private auth: AuthConfig;
  private limiter: RateLimiter;
  private userId: string;
  private fetchImpl: typeof fetch;
  private restUrl: string;
  private uploadUrl: string;

  constructor(auth: AuthConfig, options: LiveFlickrOptions = {}) {
    if (
      !auth.flickrApiKey ||
      !auth.flickrApiSecret ||
      !auth.flickrOAuthToken ||
      !auth.flickrOAuthTokenSecret
    ) {
      throw new Error("Flickr is not connected. Run the wizard or `takeout2flickr auth` first.");
    }
    this.auth = auth;
    this.limiter = options.limiter || new RateLimiter();
    this.userId = auth.flickrUserId || "";
    if (options.onPause) {
      this.limiter.onPause = (until, reason) => options.onPause?.(until, reason);
    }
    this.fetchImpl = options.fetchImpl || fetch;
    this.restUrl = options.restUrl || REST_URL;
    this.uploadUrl = options.uploadUrl || UPLOAD_URL;
  }

  getLimiter(): RateLimiter {
    return this.limiter;
  }

  getPauseUntil(): number {
    return this.limiter.pauseUntil;
  }

  async pauseForRateLimit(reason = "upload"): Promise<void> {
    this.limiter.noteRateLimit(reason);
    await this.limiter.wait();
  }

  private oauthHeader(
    method: string,
    url: string,
    bodyParams: Record<string, string>
  ): string {
    return buildOAuthHeader(
      method,
      url,
      bodyParams,
      this.auth.flickrApiKey || "",
      this.auth.flickrApiSecret || "",
      this.auth.flickrOAuthToken || "",
      this.auth.flickrOAuthTokenSecret || ""
    );
  }

  private async restRaw(params: Record<string, string>): Promise<Response> {
    const bodyParams: Record<string, string> = {
      ...params,
      format: "json",
      nojsoncallback: "1",
    };
    const authorization = this.oauthHeader("POST", this.restUrl, bodyParams);
    return this.fetchImpl(this.restUrl, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams(bodyParams).toString(),
    });
  }

  private async apiCall<T>(
    method: string,
    params: Record<string, string | number | undefined>
  ): Promise<T> {
    const flat: Record<string, string> = { method };
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) flat[key] = String(value);
    }
    const res = await this.restRaw(flat);
    const text = await res.text();
    if (!res.ok) {
      const err = new FlickrError(
        `Flickr API HTTP ${res.status} during ${method}: ${text.slice(0, 300)}`,
        { status: res.status }
      );
      throw err;
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new FlickrError(
        `Flickr returned a non-JSON response during ${method}: ${text.slice(0, 200)}`,
        { status: res.status }
      );
    }
    if (json.stat && json.stat !== "ok") {
      const message = String(json.message || "Flickr API error");
      const code = json.code !== undefined ? Number(json.code) : undefined;
      throw new FlickrError(`Flickr API error during ${method}: ${message}`, {
        code: Number.isFinite(code) ? code : undefined,
        status: res.status,
      });
    }
    return json as T;
  }

  /** Retries transient errors with short backoff; 429s use the shared limiter. */
  private async call<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
    let attempt = 1;
    let ratePauses = 0;
    for (;;) {
      await this.limiter.wait();
      try {
        return await fn();
      } catch (err) {
        if (isAuthError(err)) {
          const info = errInfo(err);
          throw new FlickrError(
            `Flickr authentication error during ${label}: ${info.msg}. ` +
              `Run the wizard or \`takeout2flickr auth\` to reconnect.`,
            { code: info.code, status: info.status }
          );
        }
        if (isRateLimit(err) && ratePauses < 60) {
          ratePauses++;
          this.limiter.noteRateLimit(label);
          continue;
        }
        if (attempt >= attempts) throw err;
        await sleep(Math.min(15_000, 500 * Math.pow(2, attempt - 1)) + Math.floor(Math.random() * 300));
        attempt++;
      }
    }
  }

  async checkAuth(): Promise<{ userId: string; username: string }> {
    const res = (await this.call("test.login", () =>
      this.apiCall<{ user?: { id?: string; username?: unknown } }>("flickr.test.login", {})
    )) as { user?: { id?: string; username?: unknown } };
    const id = res.user?.id;
    if (!id) throw new Error("Flickr did not return the authenticated user.");
    this.userId = String(id);
    return { userId: this.userId, username: textOf(res.user?.username) };
  }

  private ensureUserId(): string {
    if (!this.userId) {
      throw new Error("Flickr user id is missing. Run the wizard or `takeout2flickr auth` first.");
    }
    return this.userId;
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
    const fields: Record<string, string> = {
      title: params.title,
      description: params.description,
      tags: params.tags.join(" "),
      is_public: params.isPublic ? "1" : "0",
      is_friend: params.isFriend ? "1" : "0",
      is_family: params.isFamily ? "1" : "0",
      safety_level: "1",
      content_type: "1",
      hidden: "2",
    };
    const authorization = this.oauthHeader("POST", this.uploadUrl, fields);
    const blob = await readBlobForUpload(filePath);
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append("photo", blob, path.basename(filePath));

    const res = await this.fetchImpl(this.uploadUrl, {
      method: "POST",
      headers: { Authorization: authorization },
      body: form,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new FlickrError(
        `Flickr upload HTTP ${res.status}: ${text.slice(0, 300)}`,
        { status: res.status }
      );
    }
    const okMatch = /<photoid[^>]*>\s*(?:<[^>]+>\s*)?(\d+)/i.exec(text);
    if (okMatch && /stat\s*=\s*["']ok["']/i.test(text)) {
      return okMatch[1];
    }
    const errMatch = /<err\s+([^>]+)\/?>/i.exec(text);
    if (errMatch) {
      const codeMatch = /code\s*=\s*["'](\d+)["']/i.exec(errMatch[1]);
      const msgMatch = /msg\s*=\s*["']([^"']*)["']/i.exec(errMatch[1]);
      throw new FlickrError(
        `Flickr upload failed: ${msgMatch?.[1] || text.slice(0, 200)}`,
        { code: codeMatch ? Number(codeMatch[1]) : undefined, status: res.status }
      );
    }
    throw new FlickrError(
      `Flickr upload returned an unexpected response: ${text.slice(0, 300)}`,
      { status: res.status }
    );
  }

  async setDates(photoId: string, date: Date): Promise<void> {
    await this.call("photos.setDates", () =>
      this.apiCall("flickr.photos.setDates", {
        photo_id: photoId,
        date_taken: date.toISOString().slice(0, 19).replace("T", " "),
        date_taken_granularity: "0",
      })
    );
  }

  async setMeta(photoId: string, title: string, description: string): Promise<void> {
    await this.call("photos.setMeta", () =>
      this.apiCall("flickr.photos.setMeta", {
        photo_id: photoId,
        title,
        description,
      })
    );
  }

  async addTags(photoId: string, tags: string[]): Promise<void> {
    await this.call("photos.setTags", () =>
      this.apiCall("flickr.photos.setTags", {
        photo_id: photoId,
        tags: tags.join(" "),
      })
    );
  }

  async setPerms(photoId: string, isPublic: boolean): Promise<void> {
    await this.call("photos.setPerms", () =>
      this.apiCall("flickr.photos.setPerms", {
        photo_id: photoId,
        is_public: isPublic ? "1" : "0",
        is_friend: "0",
        is_family: "0",
        perm_comment: "0",
        perm_addmeta: "0",
      })
    );
  }

  async setLocation(photoId: string, lat: number, lon: number): Promise<void> {
    await this.call("photos.geo.setLocation", () =>
      this.apiCall("flickr.photos.geo.setLocation", {
        photo_id: photoId,
        lat: String(lat),
        lon: String(lon),
        accuracy: "16",
      })
    );
  }

  async createAlbum(title: string, description: string, primaryPhotoId: string): Promise<string> {
    const res = (await this.call("photosets.create", () =>
      this.apiCall<{ photoset?: { id?: string } }>("flickr.photosets.create", {
        title,
        description,
        primary_photo_id: primaryPhotoId,
      })
    )) as { photoset?: { id?: string } };
    const id = res.photoset?.id;
    if (!id) {
      throw new Error("Flickr did not return an album id: " + JSON.stringify(res).slice(0, 300));
    }
    return String(id);
  }

  async addPhotoToAlbum(albumId: string, photoId: string): Promise<void> {
    await this.call("photosets.addPhoto", () =>
      this.apiCall("flickr.photosets.addPhoto", {
        photoset_id: albumId,
        photo_id: photoId,
      })
    );
  }

  async listAlbums(): Promise<AlbumRef[]> {
    const albums: AlbumRef[] = [];
    let page = 1;
    let pages = 1;
    do {
      const res = (await this.call("photosets.getList", () =>
        this.apiCall<{
          photosets?: {
            pages?: number | string;
            photoset?: Array<{ id?: string; title?: unknown; date_create?: number | string }>;
          };
        }>("flickr.photosets.getList", {
          user_id: this.ensureUserId(),
          per_page: 500,
          page,
        })
      )) as {
        photosets?: {
          pages?: number | string;
          photoset?: Array<{ id?: string; title?: unknown; date_create?: number | string }>;
        };
      };
      pages = Math.max(1, parseInt(String(res.photosets?.pages ?? "1"), 10) || 1);
      for (const s of arrayify(res.photosets?.photoset)) {
        if (!s?.id) continue;
        const createdSec = Number(s.date_create ?? 0);
        albums.push({
          id: String(s.id),
          title: textOf(s.title),
          createdAt: new Date(createdSec * 1000).toISOString(),
        });
      }
      page++;
    } while (page <= pages);
    return albums;
  }

  async listPhotosSince(minUploadDate: number): Promise<VerifyPhoto[]> {
    const out: VerifyPhoto[] = [];
    let page = 1;
    let pages = 1;
    do {
      const res = (await this.call("people.getPhotos", () =>
        this.apiCall<{
          photos?: {
            page?: number | string;
            pages?: number | string;
            photo?: Array<Record<string, unknown>>;
          };
        }>("flickr.people.getPhotos", {
          user_id: this.ensureUserId(),
          min_upload_date: String(Math.max(0, Math.floor(minUploadDate))),
          per_page: 500,
          page,
          sort: "date-posted-asc",
          extras: "date_upload,date_taken,tags,geo,media,original_format",
        })
      )) as {
        photos?: {
          page?: number | string;
          pages?: number | string;
          photo?: Array<Record<string, unknown>>;
        };
      };
      pages = Math.max(1, parseInt(String(res.photos?.pages ?? "1"), 10) || 1);
      for (const p of arrayify(res.photos?.photo)) {
        out.push({
          id: String(p.id),
          title: textOf(p.title),
          datetaken: String(p.datetaken ?? ""),
          datetakengranularity: String(p.datetakengranularity ?? ""),
          tags: textOf(p.tags),
          ispublic: String(p.ispublic ?? "0"),
          isfriend: String(p.isfriend ?? "0"),
          isfamily: String(p.isfamily ?? "0"),
          media: p.media !== undefined ? String(p.media) : undefined,
          mediaStatus:
            p.media_status !== undefined
              ? String(p.media_status)
              : p.mediaStatus !== undefined
                ? String(p.mediaStatus)
                : undefined,
        });
      }
      page++;
    } while (page <= pages);
    return out;
  }

  async listAlbumPhotoIds(albumId: string): Promise<string[]> {
    const ids: string[] = [];
    let page = 1;
    let pages = 1;
    do {
      const res = (await this.call("photosets.getPhotos", () =>
        this.apiCall<{
          photoset?: { pages?: number | string; photo?: Array<{ id?: string | number }> };
        }>("flickr.photosets.getPhotos", {
          user_id: this.ensureUserId(),
          photoset_id: albumId,
          per_page: 500,
          page,
        })
      )) as {
        photoset?: { pages?: number | string; photo?: Array<{ id?: string | number }> };
      };
      pages = Math.max(1, parseInt(String(res.photoset?.pages ?? "1"), 10) || 1);
      for (const p of arrayify(res.photoset?.photo)) {
        if (p?.id !== undefined) ids.push(String(p.id));
      }
      page++;
    } while (page <= pages);
    return ids;
  }

  async getPhotoInfo(photoId: string): Promise<Record<string, unknown>> {
    return (await this.call("photos.getInfo", () =>
      this.apiCall<Record<string, unknown>>("flickr.photos.getInfo", { photo_id: photoId })
    )) as Record<string, unknown>;
  }
}

// Re-exported so tests can verify OAuth signing without network access.
export const __test = { percentEncode, signatureBaseString, hmacBase64, buildOAuthHeader };
