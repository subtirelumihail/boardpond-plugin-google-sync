// src/google.ts
var AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
var TOKEN_URL = "https://oauth2.googleapis.com/token";
var USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
var DRIVE = "https://www.googleapis.com/drive/v3";
var UPLOAD = "https://www.googleapis.com/upload/drive/v3";
var SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/drive.appdata"];
var FILE_NAME = "boardpond-sync.json";
var LEGACY_FILE_NAME = "projectboard-sync.json";
var b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function randomString(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function pkce() {
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}
async function tokenRequest(params) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google sign-in failed: ${json.error_description ?? json.error ?? res.status}`);
  return json;
}
async function signIn(ctx, client) {
  const loop = await ctx.host.oauthLoopback();
  const { verifier, challenge } = await pkce();
  const state = randomString(16);
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: loop.redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    access_type: "offline",
    // ask for a refresh token
    prompt: "consent"
    //      …every time, so we always get one
  }).toString();
  try {
    await ctx.host.openExternal(url.toString());
    const q = await loop.wait(300);
    if (q.error) throw new Error(q.error === "access_denied" ? "Sign-in was cancelled in the browser" : `Google: ${q.error}`);
    if (q.state !== state) throw new Error("Sign-in response did not match (state mismatch). Try again.");
    if (!q.code) throw new Error("Google did not return an authorization code");
    const t = await tokenRequest({
      code: q.code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: loop.redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier
    });
    if (!t.refresh_token) throw new Error("Google did not return a refresh token");
    const tokens = {
      accessToken: String(t.access_token),
      refreshToken: String(t.refresh_token),
      expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1e3
    };
    return { tokens, account: await userInfo(tokens.accessToken) };
  } finally {
    loop.cancel();
  }
}
async function refresh(client, tokens) {
  const t = await tokenRequest({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: tokens.refreshToken,
    grant_type: "refresh_token"
  });
  return {
    accessToken: String(t.access_token),
    refreshToken: t.refresh_token ? String(t.refresh_token) : tokens.refreshToken,
    expiresAt: Date.now() + Number(t.expires_in ?? 3600) * 1e3
  };
}
async function revoke(tokens) {
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokens.refreshToken)}`, { method: "POST" }).catch(() => {
  });
}
async function userInfo(accessToken) {
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return { email: "Google account" };
  const j = await res.json();
  return { email: j.email ?? "Google account", name: j.name, picture: j.picture };
}
var Drive = class {
  constructor(getToken) {
    this.getToken = getToken;
  }
  async call(url, init = {}) {
    const token = await this.getToken();
    const res = await fetch(url, { ...init, headers: { ...init.headers ?? {}, Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(`Google Drive: ${body?.error?.message ?? `${res.status} ${res.statusText}`}`);
    }
    return res;
  }
  async find() {
    const q = encodeURIComponent(`(name='${FILE_NAME}' or name='${LEGACY_FILE_NAME}') and trashed=false`);
    const res = await this.call(`${DRIVE}/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime,size)&orderBy=modifiedTime desc`);
    const j = await res.json();
    return j.files[0] ?? null;
  }
  async download(id) {
    return (await this.call(`${DRIVE}/files/${id}?alt=media`)).text();
  }
  /** Create or overwrite the sync file; returns its new metadata. */
  async upload(content, existingId) {
    if (existingId) {
      const res2 = await this.call(`${UPLOAD}/files/${existingId}?uploadType=media&fields=id,modifiedTime,size`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: content
      });
      return res2.json();
    }
    const boundary = "pb" + randomString(12);
    const meta = JSON.stringify({ name: FILE_NAME, parents: ["appDataFolder"], mimeType: "application/json" });
    const body = `--${boundary}\r
Content-Type: application/json; charset=UTF-8\r
\r
${meta}\r
--${boundary}\r
Content-Type: application/json\r
\r
${content}\r
--${boundary}--`;
    const res = await this.call(`${UPLOAD}/files?uploadType=multipart&fields=id,modifiedTime,size`, {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body
    });
    return res.json();
  }
};

// src/sync.ts
var boards = (d) => ({ projects: d.projects, stories: d.stories, epics: d.epics, notes: d.notes });
async function hashData(d) {
  const bytes = new TextEncoder().encode(JSON.stringify(boards(d)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
var SyncEngine = class {
  constructor(ctx, drive, memory, remember) {
    this.ctx = ctx;
    this.drive = drive;
    this.memory = memory;
    this.remember = remember;
  }
  busy = false;
  get running() {
    return this.busy;
  }
  /**
   * force: 'upload' overwrites Drive with this computer's boards, 'download' replaces this
   * computer's boards with Drive's. Without force, only the safe direction is taken.
   */
  async sync(force) {
    if (this.busy) return "up-to-date";
    this.busy = true;
    try {
      const mem = this.memory();
      const data = this.ctx.app.store.getState().data;
      const localHash = await hashData(data);
      const remote = await this.drive.find();
      if (!remote) return await this.upload(data, localHash, void 0);
      if (force === "upload") return await this.upload(data, localHash, remote.id);
      if (force === "download") return await this.download(remote);
      const remoteChanged = remote.id !== mem.fileId || remote.modifiedTime !== mem.remoteModified;
      const localChanged = localHash !== mem.localHash;
      if (!remoteChanged && !localChanged) {
        await this.remember({ ...mem, lastSyncAt: Date.now() });
        return "up-to-date";
      }
      if (!remoteChanged) return await this.upload(data, localHash, remote.id);
      const remoteText = await this.drive.download(remote.id);
      const remoteData = parse(remoteText).data;
      const remoteHash = await hashData({ ...data, ...remoteData });
      if (remoteHash === localHash) {
        await this.remember({ fileId: remote.id, remoteModified: remote.modifiedTime, localHash, lastSyncAt: Date.now() });
        return "up-to-date";
      }
      if (!localChanged) return await this.apply(remote, remoteData);
      return "conflict";
    } finally {
      this.busy = false;
    }
  }
  async upload(data, localHash, fileId) {
    const file = { format: "boardpond-sync", version: 1, savedAt: (/* @__PURE__ */ new Date()).toISOString(), data: boards(data) };
    const meta = await this.drive.upload(JSON.stringify(file), fileId);
    await this.remember({ fileId: meta.id, remoteModified: meta.modifiedTime, localHash, lastSyncAt: Date.now() });
    return "uploaded";
  }
  async download(remote) {
    return this.apply(remote, parse(await this.drive.download(remote.id)).data);
  }
  async apply(remote, remoteData) {
    const store = this.ctx.app.store.getState();
    store.replaceData({ ...store.data, ...remoteData, version: 1, settings: store.data.settings });
    const localHash = await hashData(this.ctx.app.store.getState().data);
    await this.remember({ fileId: remote.id, remoteModified: remote.modifiedTime, localHash, lastSyncAt: Date.now() });
    return "downloaded";
  }
};
function parse(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error("The file in Google Drive is not valid JSON");
  }
  if (j?.format !== "boardpond-sync" && j?.format !== "projectboard-sync" || !j.data || !Array.isArray(j.data.projects)) throw new Error("The file in Google Drive is not a Boardpond sync file");
  return j;
}

// src/main.ts
var AUTO_DELAY_MS = 2e4;
var POLL_MS = 5 * 6e4;
function activate(ctx) {
  const s = ctx.storage;
  const state = {
    client: s.get("client"),
    tokens: s.get("tokens"),
    account: s.get("account"),
    memory: s.get("memory") ?? {},
    autoSync: s.get("autoSync") ?? true,
    status: s.get("conflict") ? "conflict" : "idle"
  };
  const listeners = /* @__PURE__ */ new Set();
  const changed = () => listeners.forEach((fn) => fn());
  const set = (patch) => {
    Object.assign(state, patch);
    changed();
  };
  const accessToken = async () => {
    if (!state.client || !state.tokens) throw new Error("Not signed in");
    if (state.tokens.expiresAt - Date.now() < 6e4) {
      try {
        state.tokens = await refresh(state.client, state.tokens);
      } catch (err) {
        await signOut(false);
        throw new Error(`Please sign in to Google again (${err.message})`);
      }
      await s.set("tokens", state.tokens);
    }
    return state.tokens.accessToken;
  };
  const engine = new SyncEngine(
    ctx,
    new Drive(accessToken),
    () => state.memory,
    async (m) => {
      state.memory = m;
      await s.set("memory", m);
    }
  );
  async function doSignIn() {
    if (!state.client) return;
    set({ status: "signing-in", message: "Finish signing in in your browser\u2026" });
    try {
      const { tokens, account } = await signIn(ctx, state.client);
      await s.set("tokens", tokens);
      await s.set("account", account);
      set({ tokens, account, status: "idle", message: void 0 });
      ctx.ui.toast(`Signed in as ${account.email}`);
      await runSync();
    } catch (err) {
      set({ status: "error", message: err.message });
    }
  }
  async function signOut(revokeAccess = true) {
    if (revokeAccess && state.tokens) await revoke(state.tokens);
    await s.delete("tokens");
    await s.delete("account");
    await s.delete("conflict");
    await s.set("memory", {});
    set({ tokens: void 0, account: void 0, memory: {}, status: "idle", message: void 0 });
  }
  const describe = {
    uploaded: "Uploaded your boards to Google Drive",
    downloaded: "Downloaded the latest boards from Google Drive",
    "up-to-date": "Everything is up to date",
    conflict: "Both this computer and Google Drive changed since the last sync"
  };
  async function runSync(force, quiet = false) {
    if (!state.tokens || engine.running) return;
    set({ status: "syncing", message: void 0 });
    try {
      const outcome = await engine.sync(force);
      await s.set("conflict", outcome === "conflict");
      set({ status: outcome === "conflict" ? "conflict" : "idle", message: describe[outcome] });
      if (outcome === "downloaded" || !quiet && outcome !== "up-to-date") ctx.ui.toast(`Google Drive: ${describe[outcome]}`, outcome === "conflict" ? "error" : "info");
    } catch (err) {
      set({ status: "error", message: err.message });
      if (!quiet) ctx.ui.toast(err.message, "error");
    }
  }
  let timer;
  const autoAllowed = () => state.autoSync && !!state.tokens && state.status !== "conflict";
  const unsubscribe = ctx.app.store.subscribe((st, prev) => {
    if (st.data === prev.data || !autoAllowed()) return;
    const d = st.data, p = prev.data;
    if (d.projects === p.projects && d.stories === p.stories && d.epics === p.epics && d.notes === p.notes) return;
    clearTimeout(timer);
    timer = setTimeout(() => void runSync(void 0, true), AUTO_DELAY_MS);
  });
  const poll = setInterval(() => autoAllowed() && void runSync(void 0, true), POLL_MS);
  const startup = setTimeout(() => autoAllowed() && void runSync(void 0, true), 3e3);
  ctx.onDispose(() => {
    unsubscribe();
    clearTimeout(timer);
    clearTimeout(startup);
    clearInterval(poll);
  });
  ctx.ui.registerView({
    id: "settings",
    title: "Google Drive Sync",
    icon: "\u2601\uFE0F",
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 3e4);
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    }
  });
  function view() {
    const root = h("div", { class: "gs" });
    root.append(style());
    root.append(
      h("h1", {}, "\u2601\uFE0F Google Drive Sync"),
      h(
        "p",
        { class: "gs-muted" },
        "Keeps your projects, stories, epics and notes in your own Google Drive, in a hidden app folder that only Boardpond can see. Sign in with the same Google account on other computers to keep them in sync."
      )
    );
    if (ctx.host.platform !== "desktop")
      root.append(card(h("b", {}, "Desktop app only"), h("p", { class: "gs-muted" }, "Signing in with Google needs the Boardpond desktop app.")));
    if (!state.client) {
      root.append(setupCard());
      return root;
    }
    if (!state.tokens) {
      const btn = button("Sign in with Google", "btn primary", () => void doSignIn());
      if (state.status === "signing-in" || ctx.host.platform !== "desktop") btn.disabled = true;
      root.append(card(h("b", {}, "Connect your Google account"), h("p", { class: "gs-muted" }, "Your browser opens so you can sign in. Boardpond only asks to use its own hidden folder in your Drive."), btn, statusLine()));
      root.append(clientDetails());
      return root;
    }
    const acc = state.account;
    const who = h("div", { class: "gs-account" });
    if (acc?.picture) who.append(h("img", { src: acc.picture, alt: "", referrerpolicy: "no-referrer" }));
    who.append(h("div", {}, h("b", {}, acc?.name ?? acc?.email ?? "Google account"), h("div", { class: "gs-muted" }, acc?.email ?? "")));
    who.append(button("Sign out", "btn sm", async () => {
      if (await ctx.ui.confirm({ title: "Sign out of Google?", message: "Syncing stops. Your boards on this computer and in Google Drive are kept.", confirmLabel: "Sign out" })) await signOut();
    }));
    const syncBtn = button(state.status === "syncing" ? "Syncing\u2026" : "Sync now", "btn primary", () => void runSync());
    syncBtn.disabled = state.status === "syncing";
    const auto = h("label", { class: "gs-check" });
    const box = h("input", { type: "checkbox" });
    box.checked = state.autoSync;
    box.onchange = async () => {
      await s.set("autoSync", box.checked);
      set({ autoSync: box.checked });
    };
    auto.append(box, " Sync automatically (after changes and every 5 minutes)");
    root.append(card(who, h("div", { class: "gs-row" }, syncBtn, auto), statusLine()));
    if (state.status === "conflict") {
      root.append(
        card(
          h("b", {}, "\u26A0\uFE0F Choose which version to keep"),
          h("p", { class: "gs-muted" }, "Your boards changed on this computer and in Google Drive (probably on another computer) since the last sync. Automatic sync is paused until you choose."),
          h(
            "div",
            { class: "gs-row" },
            button("Keep this computer\u2019s boards", "btn", () => void forceUpload()),
            button("Use the Google Drive version", "btn", () => void forceDownload())
          )
        )
      );
    }
    const adv = h("details", { class: "gs-card" });
    adv.append(
      h("summary", {}, "Advanced"),
      h("p", { class: "gs-muted" }, "Replace one side with the other, whatever changed."),
      h("div", { class: "gs-row" }, button("Upload (overwrite Drive)", "btn sm", () => void forceUpload()), button("Download (replace this computer)", "btn sm", () => void forceDownload()))
    );
    root.append(adv, clientDetails());
    return root;
  }
  async function forceUpload() {
    if (await ctx.ui.confirm({ title: "Upload this computer\u2019s boards?", message: "The copy in Google Drive is replaced with the boards on this computer.", confirmLabel: "Upload" })) await runSync("upload");
  }
  async function forceDownload() {
    if (await ctx.ui.confirm({ title: "Replace this computer\u2019s boards?", message: "All projects, stories, epics and notes on this computer are replaced with the copy from Google Drive. Tip: export a backup first (Settings \u2192 Export).", confirmLabel: "Replace", danger: true })) await runSync("download");
  }
  function statusLine() {
    const m = state.memory.lastSyncAt ? `Last synced ${ago(state.memory.lastSyncAt)}.` : "Not synced yet.";
    const cls = state.status === "error" ? "gs-status error" : "gs-status";
    return h("div", { class: cls }, state.message ? `${state.message}. ` : "", state.tokens ? m : "");
  }
  function setupCard() {
    const id = h("input", { class: "gs-input", placeholder: "Client ID (\u2026apps.googleusercontent.com)" });
    const secret = h("input", { class: "gs-input", placeholder: "Client secret (GOCSPX-\u2026)", type: "password" });
    id.value = state.client?.clientId ?? "";
    secret.value = state.client?.clientSecret ?? "";
    const save = button("Save", "btn primary", async () => {
      const client = { clientId: id.value.trim(), clientSecret: secret.value.trim() };
      if (!client.clientId.endsWith(".apps.googleusercontent.com")) return ctx.ui.toast("That does not look like a Google OAuth client ID", "error");
      await s.set("client", client);
      set({ client });
    });
    const steps = h("ol", { class: "gs-steps" });
    for (const [text, link] of [
      ["Open Google Cloud Console and create (or pick) a project.", "https://console.cloud.google.com/projectcreate"],
      ["Enable the Google Drive API.", "https://console.cloud.google.com/apis/library/drive.googleapis.com"],
      ["Set up the OAuth consent screen (External, add yourself as a test user).", "https://console.cloud.google.com/auth/overview"],
      ["Create credentials \u2192 OAuth client ID \u2192 Application type \u201CDesktop app\u201D.", "https://console.cloud.google.com/auth/clients"],
      ["Copy the Client ID and Client secret here.", ""]
    ]) {
      const li = h("li", {}, text + " ");
      if (link) {
        const a = h("a", { href: "#" }, "Open \u2197");
        a.onclick = (e) => {
          e.preventDefault();
          void ctx.host.openExternal(link);
        };
        li.append(a);
      }
      steps.append(li);
    }
    return card(h("b", {}, "One-time setup: your Google OAuth client"), h("p", { class: "gs-muted" }, "Boardpond has no server, so you sign in with your own (free) Google Cloud OAuth client. It only needs to be done once."), steps, id, secret, h("div", { class: "gs-row" }, save));
  }
  function clientDetails() {
    const d = h("details", { class: "gs-card" });
    d.append(
      h("summary", {}, "OAuth client"),
      h("p", { class: "gs-muted" }, `Client ID: ${state.client?.clientId ?? "\u2014"}`),
      button("Change client", "btn sm", async () => {
        await signOut(false);
        await s.delete("client");
        set({ client: void 0 });
      })
    );
    return d;
  }
}
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}
function button(label, cls, onClick) {
  const b = h("button", { class: cls, type: "button" }, label);
  b.onclick = () => void onClick();
  return b;
}
function card(...children) {
  return h("div", { class: "gs-card" }, ...children);
}
function ago(t) {
  const s = Math.round((Date.now() - t) / 1e3);
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}
function style() {
  return h(
    "style",
    {},
    `.gs{padding:28px 32px 48px;max-width:720px;margin:0 auto}
.gs h1{font-size:22px;margin:0 0 6px;letter-spacing:-.02em}
.gs-muted{color:var(--muted);font-size:13.5px;margin:4px 0 10px}
.gs-card{border:1px solid var(--border);background:var(--surface);border-radius:12px;padding:16px;margin-top:14px;display:flex;flex-direction:column;gap:8px}
.gs-card summary{cursor:pointer;font-weight:600}
.gs-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.gs-account{display:flex;gap:12px;align-items:center}
.gs-account img{width:36px;height:36px;border-radius:50%}
.gs-account>div{flex:1;min-width:0}
.gs-account .gs-muted{margin:0}
.gs-check{display:flex;gap:6px;align-items:center;font-size:13px;color:var(--text-2)}
.gs-status{font-size:12.5px;color:var(--muted)}
.gs-status.error{color:var(--danger)}
.gs-input{height:34px;border:1px solid var(--border-strong);border-radius:8px;padding:0 10px;background:var(--page);color:var(--text);font:inherit;font-size:13px}
.gs-steps{margin:0 0 6px;padding-left:20px;font-size:13.5px;line-height:1.7}
.gs-steps a{color:var(--accent-text)}`
  );
}
export {
  activate
};
