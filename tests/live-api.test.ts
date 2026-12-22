import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import { LiveFlickr, FlickrError, __test } from "../src/lib/flickr-api";
import { isAuthError, isRateLimit } from "../src/lib/util";
import { mockAuth } from "./helpers";

const REST = "https://api.example.test/services/rest/";
const UPLOAD = "https://up.example.test/services/upload/";

function parseOAuthHeader(header: string): Record<string, string> {
  expect(header.startsWith("OAuth ")).toBe(true);
  const out: Record<string, string> = {};
  for (const part of header.slice(6).split(/,\s*/)) {
    const idx = part.indexOf("=");
    const k = part.slice(0, idx);
    const v = part.slice(idx + 1).replace(/^"|"$/g, "");
    out[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return out;
}

function expectedSignature(
  method: string,
  url: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string
): string {
  const base = __test.signatureBaseString(method, url, params);
  const key = `${__test.percentEncode(consumerSecret)}&${__test.percentEncode(tokenSecret)}`;
  return crypto.createHmac("sha1", key).update(base).digest("base64");
}

function verifySignedRequest(
  authHeader: string,
  method: string,
  url: string,
  bodyParams: Record<string, string>,
  consumerSecret: string,
  tokenSecret: string,
  consumerKey = "test-key",
  token = "test-token"
): Record<string, string> {
  const header = parseOAuthHeader(authHeader);
  expect(header.oauth_signature_method).toBe("HMAC-SHA1");
  expect(header.oauth_version).toBe("1.0");
  expect(header.oauth_consumer_key).toBe(consumerKey);
  expect(header.oauth_token).toBe(token);
  expect(header.oauth_nonce.length).toBeGreaterThanOrEqual(16);
  expect(Math.abs(Number(header.oauth_timestamp) - Date.now() / 1000)).toBeLessThan(60);
  const { oauth_signature, ...oauthFields } = header;
  const all: Record<string, string> = { ...bodyParams, ...oauthFields };
  expect(oauth_signature).toBe(expectedSignature(method, url, all, consumerSecret, tokenSecret));
  return header;
}

describe("Flickr OAuth 1.0a signing", () => {
  test("percent-encodes per RFC 3986", () => {
    expect(__test.percentEncode("Ladies + Gentlemen")).toBe("Ladies%20%2B%20Gentlemen");
    expect(__test.percentEncode("An encoded string!")).toBe("An%20encoded%20string%21");
    expect(__test.percentEncode("Dogs, Cats & Mice")).toBe("Dogs%2C%20Cats%20%26%20Mice");
    expect(__test.percentEncode("☃")).toBe("%E2%98%83");
    expect(__test.percentEncode("abc-._~")).toBe("abc-._~");
  });

  test("signature base string sorts encoded parameters and encodes the URL", () => {
    const base = __test.signatureBaseString("GET", "http://photos.example.net/photos", {
      oauth_consumer_key: "dpf43f3p2l4k3l03",
      file: "vacation.jpg",
      b: "x y",
    });
    expect(base).toBe(
      "GET&http%3A%2F%2Fphotos.example.net%2Fphotos&" +
        "b%3Dx%2520y%26file%3Dvacation.jpg%26oauth_consumer_key%3Ddpf43f3p2l4k3l03"
    );
  });

  test("buildOAuthHeader produces a verifiable HMAC-SHA1 signature over body params", () => {
    const body = { method: "flickr.test.login", format: "json", nojsoncallback: "1" };
    const header = __test.buildOAuthHeader(
      "POST",
      "https://api.flickr.com/services/rest/",
      body,
      "my-key",
      "my-secret",
      "my-token",
      "my-token-secret"
    );
    verifySignedRequest(
      header,
      "POST",
      "https://api.flickr.com/services/rest/",
      body,
      "my-secret",
      "my-token-secret",
      "my-key",
      "my-token"
    );
  });
});

describe("LiveFlickr REST client (mock fetch)", () => {
  test("checkAuth sends a signed REST call and extracts the user", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ stat: "ok", user: { id: "123@N00", username: { _content: "alice" } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const api = new LiveFlickr(mockAuth(), { fetchImpl: fakeFetch, restUrl: REST });
    const user = await api.checkAuth();
    expect(user).toEqual({ userId: "123@N00", username: "alice" });
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(REST);
    expect(calls[0].init.method).toBe("POST");
    const body = Object.fromEntries(new URLSearchParams(String(calls[0].init.body)));
    expect(body).toMatchObject({
      method: "flickr.test.login",
      format: "json",
      nojsoncallback: "1",
    });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toContain("application/x-www-form-urlencoded");
    verifySignedRequest(headers.Authorization, "POST", REST, body, "test-secret", "test-token-secret");
  });

  test("maps people.getPhotos and photosets.getList responses with pagination fields", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (_url: any, init: any) => {
      const body = Object.fromEntries(new URLSearchParams(String(init.body)));
      seen.push(String(body.method));
      if (body.method === "flickr.people.getPhotos") {
        expect(body.user_id).toBe("mock-user");
        expect(body.extras).toContain("date_taken");
        expect(body.extras).toContain("tags");
        expect(body.extras).toContain("media");
        expect(body.min_upload_date).toBe("1700000000");
        return new Response(
          JSON.stringify({
            stat: "ok",
            photos: {
              page: 1,
              pages: 1,
              photo: [
                {
                  id: "11",
                  title: "One",
                  datetaken: "2024-05-01 12:34:56",
                  datetakengranularity: 0,
                  tags: "2024",
                  ispublic: 0,
                  isfriend: 0,
                  isfamily: 0,
                  media: "video",
                  media_status: "ready",
                },
                {
                  id: "12",
                  title: "Two",
                  datetaken: "2023-01-02 03:04:05",
                  datetakengranularity: "0",
                  tags: "2023",
                  ispublic: 1,
                  isfriend: 0,
                  isfamily: 0,
                  media: "photo",
                  media_status: "ready",
                },
              ],
            },
          })
        );
      }
      if (body.method === "flickr.photosets.getList") {
        return new Response(
          JSON.stringify({
            stat: "ok",
            photosets: {
              page: 1,
              pages: 1,
              photoset: [
                { id: "71", title: { _content: "Paris" }, date_create: 1714566896 },
                { id: "72", title: "Family", date_create: 1672628645 },
              ],
            },
          })
        );
      }
      throw new Error("Unexpected method " + body.method);
    }) as typeof fetch;
    const api = new LiveFlickr(mockAuth(), { fetchImpl: fakeFetch, restUrl: REST });
    const photos = await api.listPhotosSince(1700000000);
    expect(photos).toEqual([
      {
        id: "11",
        title: "One",
        datetaken: "2024-05-01 12:34:56",
        datetakengranularity: "0",
        tags: "2024",
        ispublic: "0",
        isfriend: "0",
        isfamily: "0",
        media: "video",
        mediaStatus: "ready",
      },
      {
        id: "12",
        title: "Two",
        datetaken: "2023-01-02 03:04:05",
        datetakengranularity: "0",
        tags: "2023",
        ispublic: "1",
        isfriend: "0",
        isfamily: "0",
        media: "photo",
        mediaStatus: "ready",
      },
    ]);
    const albums = await api.listAlbums();
    expect(albums).toEqual([
      { id: "71", title: "Paris", createdAt: new Date(1714566896 * 1000).toISOString() },
      { id: "72", title: "Family", createdAt: new Date(1672628645 * 1000).toISOString() },
    ]);
    expect(seen).toEqual(["flickr.people.getPhotos", "flickr.photosets.getList"]);
  });

  test("uploadPhoto sends signed multipart form and parses photoid", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    const fakeFetch = (async (url: any, init: any) => {
      captured = { url: String(url), init };
      return new Response('<rsp stat="ok"><photoid>123456789</photoid></rsp>', { status: 200 });
    }) as typeof fetch;
    const api = new LiveFlickr(mockAuth(), { fetchImpl: fakeFetch, restUrl: REST, uploadUrl: UPLOAD });
    const id = await api.uploadPhoto("/tmp/fake-photo.jpg", {
      title: "My title",
      description: "Desc",
      tags: ["2024"],
      isPublic: false,
      isFamily: false,
      isFriend: false,
    });
    expect(id).toBe("123456789");
    expect(captured).not.toBeNull();
    expect(captured!.url).toBe(UPLOAD);
    expect(captured!.init.method).toBe("POST");
    const form = captured!.init.body as FormData;
    expect(form instanceof FormData).toBe(true);
    const fields: Record<string, string> = {};
    for (const key of [
      "title",
      "description",
      "tags",
      "is_public",
      "is_friend",
      "is_family",
      "safety_level",
      "content_type",
      "hidden",
    ]) {
      fields[key] = String(form.get(key));
    }
    expect(fields).toMatchObject({
      title: "My title",
      description: "Desc",
      tags: "2024",
      is_public: "0",
      is_friend: "0",
      is_family: "0",
      safety_level: "1",
      content_type: "1",
      hidden: "2",
    });
    expect(form.get("photo")).toBeTruthy();
    const headers = captured!.init.headers as Record<string, string>;
    verifySignedRequest(headers.Authorization, "POST", UPLOAD, fields, "test-secret", "test-token-secret");
  });

  test("maps upload failures and Flickr API auth errors", async () => {
    const uploadFail = (async () =>
      new Response('<rsp stat="fail"><err code="98" msg="Invalid auth token"/></rsp>', { status: 200 })) as unknown as typeof fetch;
    const api1 = new LiveFlickr(mockAuth(), { fetchImpl: uploadFail, restUrl: REST, uploadUrl: UPLOAD });
    let uploadErr: unknown;
    try {
      await api1.uploadPhoto("/tmp/fake-photo.jpg", {
        title: "x",
        description: "",
        tags: [],
        isPublic: false,
        isFamily: false,
        isFriend: false,
      });
    } catch (e) {
      uploadErr = e;
    }
    expect(uploadErr).toBeInstanceOf(FlickrError);
    expect((uploadErr as FlickrError).code).toBe(98);
    expect(isAuthError(uploadErr)).toBe(true);

    const restFail = (async () =>
      new Response(JSON.stringify({ stat: "fail", code: 96, message: "Invalid API Key" }), { status: 200 })) as unknown as typeof fetch;
    const api2 = new LiveFlickr(mockAuth(), { fetchImpl: restFail, restUrl: REST, uploadUrl: UPLOAD });
    let restErr: unknown;
    try {
      await api2.setDates("42", new Date(Date.UTC(2024, 4, 1, 12, 34, 56)));
    } catch (e) {
      restErr = e;
    }
    expect(restErr).toBeInstanceOf(FlickrError);
    expect((restErr as FlickrError).code).toBe(96);
    expect((restErr as Error).message).toContain("authentication error");
    expect((restErr as Error).message).toContain("Invalid API Key");
  });

  test("sends signed, expected parameters for metadata, album and permission mutations", async () => {
    const calls: Array<{ body: Record<string, string>; auth: string }> = [];
    const fakeFetch = (async (_url: any, init: any) => {
      const body = Object.fromEntries(new URLSearchParams(String(init.body)));
      const headers = init.headers as Record<string, string>;
      calls.push({ body, auth: headers.Authorization });
      if (body.method === "flickr.photosets.create") {
        return new Response(JSON.stringify({ stat: "ok", photoset: { id: "717171", title: "Paris" } }));
      }
      return new Response(JSON.stringify({ stat: "ok" }));
    }) as unknown as typeof fetch;
    const api = new LiveFlickr(mockAuth(), { fetchImpl: fakeFetch, restUrl: REST });
    const date = new Date(Date.UTC(2024, 4, 1, 12, 34, 56));
    await api.setDates("123", date);
    await api.setPerms("123", false);
    await api.addTags("123", ["2024"]);
    const albumId = await api.createAlbum("Paris", "Transferred from Google Photos", "123");
    expect(albumId).toBe("717171");
    await api.addPhotoToAlbum(albumId, "124");
    await api.setLocation("123", 48.8566, 2.3522);

    const bodies = calls.map((c) => c.body);
    for (const c of calls) {
      verifySignedRequest(c.auth, "POST", REST, c.body, "test-secret", "test-token-secret");
      expect(c.body.authorization).toBeUndefined(); // OAuth lives in the Authorization header
      expect(c.body.format).toBe("json");
      expect(c.body.nojsoncallback).toBe("1");
      expect(String(c.body.method).toLowerCase()).not.toContain("delete");
    }
    expect(bodies.map((c) => c.method)).toEqual([
      "flickr.photos.setDates",
      "flickr.photos.setPerms",
      "flickr.photos.setTags",
      "flickr.photosets.create",
      "flickr.photosets.addPhoto",
      "flickr.photos.geo.setLocation",
    ]);
    expect(bodies[0]).toMatchObject({
      photo_id: "123",
      date_taken: "2024-05-01 12:34:56",
      date_taken_granularity: "0",
    });
    expect(bodies[1]).toMatchObject({
      photo_id: "123",
      is_public: "0",
      is_friend: "0",
      is_family: "0",
      perm_comment: "0",
      perm_addmeta: "0",
    });
    expect(bodies[2]).toMatchObject({ photo_id: "123", tags: "2024" });
    expect(bodies[3]).toMatchObject({
      title: "Paris",
      description: "Transferred from Google Photos",
      primary_photo_id: "123",
    });
    expect(bodies[4]).toMatchObject({ photoset_id: "717171", photo_id: "124" });
    expect(bodies[5]).toMatchObject({
      photo_id: "123",
      lat: "48.8566",
      lon: "2.3522",
      accuracy: "16",
    });
  });

  test("detects HTTP 429 as a rate limit", async () => {
    const rateLimited = (async () => new Response("Too Many Requests", { status: 429 })) as unknown as typeof fetch;
    const api = new LiveFlickr(mockAuth(), {
      fetchImpl: rateLimited,
      restUrl: REST,
      uploadUrl: UPLOAD,
      limiter: { wait: async () => {}, noteRateLimit: () => 0, pauseUntil: 0 } as any,
    });
    // Avoid the real 5-minute limiter pause: call uploadPhoto which does not
    // route through call()'s retry loop.
    let err: unknown;
    try {
      await api.uploadPhoto("/tmp/fake-photo.jpg", {
        title: "x",
        description: "",
        tags: [],
        isPublic: false,
        isFamily: false,
        isFriend: false,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(isRateLimit(err)).toBe(true);
  });
});
