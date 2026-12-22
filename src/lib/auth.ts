import * as fs from "node:fs";
import * as path from "node:path";
import { ensureDir } from "./paths";

export interface AuthConfig {
  flickrApiKey?: string;
  flickrApiSecret?: string;
  flickrOAuthToken?: string;
  flickrOAuthTokenSecret?: string;
  flickrUserId?: string;
  flickrUsername?: string;
}

export function readAuth(authFile: string): AuthConfig {
  try {
    if (!fs.existsSync(authFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(authFile, "utf8")) as AuthConfig;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeAuth(authFile: string, auth: AuthConfig): void {
  ensureDir(path.dirname(authFile));
  const tmp = authFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(auth, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Windows ignores POSIX modes; the file lives in the user's profile.
  }
  fs.renameSync(tmp, authFile);
}

export function clearFlickrSession(authFile: string): AuthConfig {
  const auth = readAuth(authFile);
  delete auth.flickrOAuthToken;
  delete auth.flickrOAuthTokenSecret;
  delete auth.flickrUserId;
  delete auth.flickrUsername;
  writeAuth(authFile, auth);
  return auth;
}

export function hasFlickrCredentials(auth: AuthConfig): boolean {
  return Boolean(auth.flickrApiKey && auth.flickrApiSecret);
}

export function hasFlickrSession(auth: AuthConfig): boolean {
  return Boolean(
    auth.flickrApiKey &&
      auth.flickrApiSecret &&
      auth.flickrOAuthToken &&
      auth.flickrOAuthTokenSecret
  );
}
