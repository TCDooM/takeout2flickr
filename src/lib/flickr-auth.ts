import * as crypto from "node:crypto";
import * as http from "node:http";
import { AuthConfig, writeAuth } from "./auth";
import { openInBrowser } from "./ui";

const REQUEST_TOKEN_URL = "https://www.flickr.com/services/oauth/request_token";
const ACCESS_TOKEN_URL = "https://www.flickr.com/services/oauth/access_token";
const AUTHORIZE_URL = "https://www.flickr.com/services/oauth/authorize";

export const FLICKR_APP_CREATE_URL = "https://www.flickr.com/services/apps/create/apply/";
export const DEFAULT_CALLBACK_URL = "http://localhost:3000/flickr-callback";

function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function nonce(): string {
  return crypto.randomBytes(16).toString("hex");
}

function timestamp(): string {
  return Math.floor(Date.now() / 1000).toString();
}

function signatureBaseString(method: string, url: string, params: Record<string, string>): string {
  const sorted = Object.keys(params)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(params[key])}`)
    .join("&");
  return `${method.toUpperCase()}&${percentEncode(url)}&${percentEncode(sorted)}`;
}

function signature(base: string, consumerSecret: string, tokenSecret = ""): string {
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return crypto.createHmac("sha1", key).update(base).digest("base64");
}

async function signedPost(
  url: string,
  params: Record<string, string>,
  consumerSecret: string,
  tokenSecret = ""
): Promise<URLSearchParams> {
  const withSig: Record<string, string> = {
    ...params,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: timestamp(),
    oauth_nonce: nonce(),
    oauth_version: "1.0",
  };
  const base = signatureBaseString("POST", url, withSig);
  withSig.oauth_signature = signature(base, consumerSecret, tokenSecret);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(withSig),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Flickr OAuth request failed (HTTP ${res.status}): ${text.slice(0, 500)}`);
  }
  const parsed = new URLSearchParams(text);
  if (parsed.get("oauth_problem")) {
    throw new Error(`Flickr OAuth error: ${parsed.get("oauth_problem")} ${parsed.get("oauth_problem_advice") || ""}`.trim());
  }
  return parsed;
}

export async function getRequestToken(
  apiKey: string,
  apiSecret: string,
  callbackUrl: string
): Promise<{ token: string; secret: string }> {
  const parsed = await signedPost(
    REQUEST_TOKEN_URL,
    {
      oauth_callback: callbackUrl,
      oauth_consumer_key: apiKey,
    },
    apiSecret
  );
  const token = parsed.get("oauth_token") || "";
  const secret = parsed.get("oauth_token_secret") || "";
  if (!token || !secret) {
    throw new Error(`Flickr did not return a request token. Check your API key and secret. Response: ${parsed.toString().slice(0, 300)}`);
  }
  return { token, secret };
}

export async function getAccessToken(
  apiKey: string,
  apiSecret: string,
  requestToken: string,
  requestTokenSecret: string,
  verifier: string
): Promise<{ token: string; secret: string; userId: string; username: string }> {
  const parsed = await signedPost(
    ACCESS_TOKEN_URL,
    {
      oauth_consumer_key: apiKey,
      oauth_token: requestToken,
      oauth_verifier: verifier,
    },
    apiSecret,
    requestTokenSecret
  );
  const token = parsed.get("oauth_token") || "";
  const secret = parsed.get("oauth_token_secret") || "";
  const userId = parsed.get("user_nsid") || "";
  const username = parsed.get("username") || "";
  if (!token || !secret) {
    throw new Error("Flickr did not return an access token. Authorization may have expired; please try again.");
  }
  return { token, secret, userId, username };
}

function callbackPage(success: boolean, message: string): string {
  const color = success ? "#12804a" : "#b42318";
  const title = success ? "Flickr connected" : "Flickr authorization failed";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
  <style>body{font-family:system-ui,Segoe UI,sans-serif;background:#f6f7f9;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
  .card{background:#fff;border-radius:16px;padding:36px 44px;box-shadow:0 12px 40px rgba(0,0,0,.08);text-align:center;max-width:520px}
  h1{color:${color};margin:0 0 12px;font-size:24px}p{color:#444;line-height:1.5}</style></head>
  <body><div class="card"><h1>${success ? "&#10003;" : "&#10007;"} ${title}</h1><p>${message}</p></div></body></html>`;
}

/**
 * Wait for the OAuth callback on a local HTTP server bound to loopback.
 * Returns the oauth_verifier value.
 */
function waitForCallback(redirectUri: string, timeoutMs = 10 * 60 * 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(redirectUri);
    } catch {
      return reject(new Error(`Invalid callback URL: ${redirectUri}`));
    }
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    const callbackPath = url.pathname || "/flickr-callback";
    let finished = false;

    const server = http.createServer((req, res) => {
      if (!req.url) return;
      const reqUrl = new URL(req.url, `http://127.0.0.1:${port}`);
      if (reqUrl.pathname !== callbackPath) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }
      const denied = reqUrl.searchParams.get("denied");
      const verifier = reqUrl.searchParams.get("oauth_verifier");
      if (denied) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(callbackPage(false, "Authorization was denied. You can close this tab and return to Takeout2Flickr."));
        finish(new Error("Flickr authorization was denied."));
        return;
      }
      if (verifier) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(callbackPage(true, "You can close this tab and return to the terminal. The transfer wizard will continue automatically."));
        finish(undefined, verifier);
        return;
      }
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing oauth_verifier");
    });

    const finish = (err?: Error, verifier?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      server.close();
      if (err) reject(err);
      else resolve(verifier || "");
    };

    const timer = setTimeout(
      () => finish(new Error("Timed out waiting for Flickr authorization (10 minutes). Run the wizard again to retry.")),
      timeoutMs
    );

    server.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        finish(
          new Error(
            `Port ${port} is already in use. Close the app using it (or change the callback URL in your Flickr app and auth.json) and try again.`
          )
        );
      } else {
        finish(err);
      }
    });

    server.listen(port, "127.0.0.1");
  });
}

export interface FlickrAuthOptions {
  apiKey: string;
  apiSecret: string;
  callbackUrl?: string;
  authFile: string;
  existing?: AuthConfig;
  onStatus?: (message: string) => void;
  openBrowser?: boolean;
}

export async function authorizeFlickr(opts: FlickrAuthOptions): Promise<AuthConfig> {
  const callbackUrl = opts.callbackUrl || DEFAULT_CALLBACK_URL;
  const status = opts.onStatus || (() => {});
  status("Requesting a temporary token from Flickr...");
  const request = await getRequestToken(opts.apiKey, opts.apiSecret, callbackUrl);
  const authUrl = `${AUTHORIZE_URL}?oauth_token=${encodeURIComponent(request.token)}&perms=write`;
  const serverPromise = waitForCallback(callbackUrl);
  // Avoid unhandled rejection if opening the browser throws before we await.
  serverPromise.catch(() => {});
  status("Opening Flickr in your browser to authorize read/write access (no delete permission)...");
  console.log("");
  console.log(`  If your browser does not open, visit:\n  ${authUrl}\n`);
  if (opts.openBrowser !== false) openInBrowser(authUrl);
  status("Waiting for you to click “OK, I'll authorize it” in Flickr...");
  const verifier = await serverPromise;
  status("Authorization received. Finishing login...");
  const access = await getAccessToken(
    opts.apiKey,
    opts.apiSecret,
    request.token,
    request.secret,
    verifier
  );
  const auth: AuthConfig = {
    ...(opts.existing || {}),
    flickrApiKey: opts.apiKey,
    flickrApiSecret: opts.apiSecret,
    flickrOAuthToken: access.token,
    flickrOAuthTokenSecret: access.secret,
    flickrUserId: access.userId,
    flickrUsername: access.username,
  };
  writeAuth(opts.authFile, auth);
  return auth;
}
