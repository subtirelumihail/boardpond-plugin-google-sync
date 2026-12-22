/**
 * Google sign-in (OAuth 2.0 for desktop apps: loopback redirect + PKCE) and the few
 * Google Drive calls the sync needs. Everything goes to the user's own Drive, in the
 * hidden "appDataFolder" that only this app can see.
 */
import type { PluginContext } from '../types/boardpond';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const SCOPES = ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.appdata'];
export const FILE_NAME = 'boardpond-sync.json';
/** Its name before the rename to Boardpond: an existing file keeps it. */
export const LEGACY_FILE_NAME = 'projectboard-sync.json';

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** ms since epoch */
  expiresAt: number;
}

export interface Account {
  email: string;
  name?: string;
  picture?: string;
}

export interface OAuthClient {
  clientId: string;
  /** Google issues a secret for "Desktop app" clients too; it is not really secret (it ships in the app). */
  clientSecret: string;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function randomString(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function pkce() {
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

async function tokenRequest(params: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, string | number>;
  if (!res.ok) throw new Error(`Google sign-in failed: ${json.error_description ?? json.error ?? res.status}`);
  return json;
}

/** Full sign-in: opens the browser, waits for the redirect, exchanges the code. */
export async function signIn(ctx: PluginContext, client: OAuthClient): Promise<{ tokens: Tokens; account: Account }> {
  const loop = await ctx.host.oauthLoopback();
  const { verifier, challenge } = await pkce();
  const state = randomString(16);
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: loop.redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    access_type: 'offline', // ask for a refresh token
    prompt: 'consent', //      …every time, so we always get one
  }).toString();
  try {
    await ctx.host.openExternal(url.toString());
    const q = await loop.wait(300);
    if (q.error) throw new Error(q.error === 'access_denied' ? 'Sign-in was cancelled in the browser' : `Google: ${q.error}`);
    if (q.state !== state) throw new Error('Sign-in response did not match (state mismatch). Try again.');
    if (!q.code) throw new Error('Google did not return an authorization code');
    const t = await tokenRequest({
      code: q.code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: loop.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    });
    if (!t.refresh_token) throw new Error('Google did not return a refresh token');
    const tokens: Tokens = {
      accessToken: String(t.access_token),
      refreshToken: String(t.refresh_token),
      expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000,
    };
    return { tokens, account: await userInfo(tokens.accessToken) };
  } finally {
    loop.cancel();
  }
}

export async function refresh(client: OAuthClient, tokens: Tokens): Promise<Tokens> {
  const t = await tokenRequest({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: tokens.refreshToken,
    grant_type: 'refresh_token',
  });
  return {
    accessToken: String(t.access_token),
    refreshToken: t.refresh_token ? String(t.refresh_token) : tokens.refreshToken,
    expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1000,
  };
}

export async function revoke(tokens: Tokens) {
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokens.refreshToken)}`, { method: 'POST' }).catch(() => {});
}

async function userInfo(accessToken: string): Promise<Account> {
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return { email: 'Google account' };
  const j = (await res.json()) as { email?: string; name?: string; picture?: string };
  return { email: j.email ?? 'Google account', name: j.name, picture: j.picture };
}

/* --------------------------------- Drive --------------------------------- */

export interface RemoteFile {
  id: string;
  modifiedTime: string;
  size?: string;
}

/** Drive client that refreshes the access token when needed. */
export class Drive {
  constructor(private getToken: () => Promise<string>) {}

  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getToken();
    const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(`Google Drive: ${body?.error?.message ?? `${res.status} ${res.statusText}`}`);
    }
    return res;
  }

  async find(): Promise<RemoteFile | null> {
    const q = encodeURIComponent(`(name='${FILE_NAME}' or name='${LEGACY_FILE_NAME}') and trashed=false`);
    const res = await this.call(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime,size)&orderBy=modifiedTime desc`);
    const j = (await res.json()) as { files: RemoteFile[] };
    return j.files[0] ?? null;
  }

  async download(id: string): Promise<string> {
    return (await this.call(`${DRIVE}/files/${id}?alt=media`)).text();
  }

  /** Create or overwrite the sync file; returns its new metadata. */
  async upload(content: string, existingId?: string): Promise<RemoteFile> {
    if (existingId) {
      const res = await this.call(`${UPLOAD}/files/${existingId}?uploadType=media&fields=id,modifiedTime,size`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: content,
      });
      return res.json();
    }
    const boundary = 'pb' + randomString(12);
    const meta = JSON.stringify({ name: FILE_NAME, parents: ['appDataFolder'], mimeType: 'application/json' });
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${content}\r\n--${boundary}--`;
    const res = await this.call(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime,size`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return res.json();
  }
}
