/**
 * Google Drive Sync for Boardpond.
 *
 * Sign in with your Google account and your boards are kept in a file in your own
 * Google Drive (the hidden app-data folder, invisible in the Drive UI and to other apps).
 * Install it on several computers with the same Google account to keep them in sync.
 */
import type { PluginContext } from '../types/boardpond';
import { Drive, refresh, revoke, signIn, type Account, type OAuthClient, type Tokens } from './google';
import { SyncEngine, type SyncMemory, type SyncOutcome } from './sync';

const AUTO_DELAY_MS = 20_000; // after the last edit
const POLL_MS = 5 * 60_000; // look for changes from other computers

interface State {
  client?: OAuthClient;
  tokens?: Tokens;
  account?: Account;
  memory: SyncMemory;
  autoSync: boolean;
  status: 'idle' | 'signing-in' | 'syncing' | 'conflict' | 'error';
  message?: string;
}

export function activate(ctx: PluginContext) {
  const s = ctx.storage;
  const state: State = {
    client: s.get<OAuthClient>('client'),
    tokens: s.get<Tokens>('tokens'),
    account: s.get<Account>('account'),
    memory: s.get<SyncMemory>('memory') ?? {},
    autoSync: s.get<boolean>('autoSync') ?? true,
    status: s.get<boolean>('conflict') ? 'conflict' : 'idle',
  };
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((fn) => fn());
  const set = (patch: Partial<State>) => {
    Object.assign(state, patch);
    changed();
  };

  /* ------------------------------ auth & drive ----------------------------- */

  const accessToken = async () => {
    if (!state.client || !state.tokens) throw new Error('Not signed in');
    if (state.tokens.expiresAt - Date.now() < 60_000) {
      try {
        state.tokens = await refresh(state.client, state.tokens);
      } catch (err) {
        // Refresh token revoked/expired: sign out so the user can sign in again.
        await signOut(false);
        throw new Error(`Please sign in to Google again (${(err as Error).message})`);
      }
      await s.set('tokens', state.tokens);
    }
    return state.tokens.accessToken;
  };

  const engine = new SyncEngine(
    ctx,
    new Drive(accessToken),
    () => state.memory,
    async (m) => {
      state.memory = m;
      await s.set('memory', m);
    },
  );

  async function doSignIn() {
    if (!state.client) return;
    set({ status: 'signing-in', message: 'Finish signing in in your browser…' });
    try {
      const { tokens, account } = await signIn(ctx, state.client);
      await s.set('tokens', tokens);
      await s.set('account', account);
      set({ tokens, account, status: 'idle', message: undefined });
      ctx.ui.toast(`Signed in as ${account.email}`);
      await runSync();
    } catch (err) {
      set({ status: 'error', message: (err as Error).message });
    }
  }

  async function signOut(revokeAccess = true) {
    if (revokeAccess && state.tokens) await revoke(state.tokens);
    await s.delete('tokens');
    await s.delete('account');
    await s.delete('conflict');
    // Forget the sync baseline: the next account may hold different boards.
    await s.set('memory', {});
    set({ tokens: undefined, account: undefined, memory: {}, status: 'idle', message: undefined });
  }

  /* ---------------------------------- sync --------------------------------- */

  const describe: Record<SyncOutcome, string> = {
    uploaded: 'Uploaded your boards to Google Drive',
    downloaded: 'Downloaded the latest boards from Google Drive',
    'up-to-date': 'Everything is up to date',
    conflict: 'Both this computer and Google Drive changed since the last sync',
  };

  async function runSync(force?: 'upload' | 'download', quiet = false) {
    if (!state.tokens || engine.running) return;
    set({ status: 'syncing', message: undefined });
    try {
      const outcome = await engine.sync(force);
      await s.set('conflict', outcome === 'conflict');
      set({ status: outcome === 'conflict' ? 'conflict' : 'idle', message: describe[outcome] });
      if (outcome === 'downloaded' || (!quiet && outcome !== 'up-to-date')) ctx.ui.toast(`Google Drive: ${describe[outcome]}`, outcome === 'conflict' ? 'error' : 'info');
    } catch (err) {
      set({ status: 'error', message: (err as Error).message });
      if (!quiet) ctx.ui.toast((err as Error).message, 'error');
    }
  }

  // Auto sync: shortly after edits, on a timer, and at start-up.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const autoAllowed = () => state.autoSync && !!state.tokens && state.status !== 'conflict';
  const unsubscribe = ctx.app.store.subscribe((st, prev) => {
    if (st.data === prev.data || !autoAllowed()) return;
    // Only board changes matter, not UI settings.
    const d = st.data, p = prev.data;
    if (d.projects === p.projects && d.stories === p.stories && d.epics === p.epics && d.notes === p.notes) return;
    clearTimeout(timer);
    timer = setTimeout(() => void runSync(undefined, true), AUTO_DELAY_MS);
  });
  const poll = setInterval(() => autoAllowed() && void runSync(undefined, true), POLL_MS);
  const startup = setTimeout(() => autoAllowed() && void runSync(undefined, true), 3000);
  ctx.onDispose(() => {
    unsubscribe();
    clearTimeout(timer);
    clearTimeout(startup);
    clearInterval(poll);
  });

  /* ---------------------------------- view --------------------------------- */

  ctx.ui.registerView({
    id: 'settings',
    title: 'Google Drive Sync',
    icon: '☁️',
    mount(el) {
      const render = () => el.replaceChildren(view());
      listeners.add(render);
      render();
      const tick = setInterval(render, 30_000); // keep "synced x min ago" fresh
      return () => {
        listeners.delete(render);
        clearInterval(tick);
      };
    },
  });

  function view(): HTMLElement {
    const root = h('div', { class: 'gs' });
    root.append(style());
    root.append(
      h('h1', {}, '☁️ Google Drive Sync'),
      h(
        'p',
        { class: 'gs-muted' },
        'Keeps your projects, stories, epics and notes in your own Google Drive, in a hidden app folder that only Boardpond can see. Sign in with the same Google account on other computers to keep them in sync.',
      ),
    );

    if (ctx.host.platform !== 'desktop')
      root.append(card(h('b', {}, 'Desktop app only'), h('p', { class: 'gs-muted' }, 'Signing in with Google needs the Boardpond desktop app.')));

    if (!state.client) {
      root.append(setupCard());
      return root;
    }

    if (!state.tokens) {
      const btn = button('Sign in with Google', 'btn primary', () => void doSignIn());
      if (state.status === 'signing-in' || ctx.host.platform !== 'desktop') btn.disabled = true;
      root.append(card(h('b', {}, 'Connect your Google account'), h('p', { class: 'gs-muted' }, 'Your browser opens so you can sign in. Boardpond only asks to use its own hidden folder in your Drive.'), btn, statusLine()));
      root.append(clientDetails());
      return root;
    }

    // Signed in
    const acc = state.account;
    const who = h('div', { class: 'gs-account' });
    if (acc?.picture) who.append(h('img', { src: acc.picture, alt: '', referrerpolicy: 'no-referrer' }));
    who.append(h('div', {}, h('b', {}, acc?.name ?? acc?.email ?? 'Google account'), h('div', { class: 'gs-muted' }, acc?.email ?? '')));
    who.append(button('Sign out', 'btn sm', async () => {
      if (await ctx.ui.confirm({ title: 'Sign out of Google?', message: 'Syncing stops. Your boards on this computer and in Google Drive are kept.', confirmLabel: 'Sign out' })) await signOut();
    }));

    const syncBtn = button(state.status === 'syncing' ? 'Syncing…' : 'Sync now', 'btn primary', () => void runSync());
    syncBtn.disabled = state.status === 'syncing';
    const auto = h('label', { class: 'gs-check' });
    const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
    box.checked = state.autoSync;
    box.onchange = async () => {
      await s.set('autoSync', box.checked);
      set({ autoSync: box.checked });
    };
    auto.append(box, ' Sync automatically (after changes and every 5 minutes)');

    root.append(card(who, h('div', { class: 'gs-row' }, syncBtn, auto), statusLine()));

    if (state.status === 'conflict') {
      root.append(
        card(
          h('b', {}, '⚠️ Choose which version to keep'),
          h('p', { class: 'gs-muted' }, 'Your boards changed on this computer and in Google Drive (probably on another computer) since the last sync. Automatic sync is paused until you choose.'),
          h(
            'div',
            { class: 'gs-row' },
            button('Keep this computer’s boards', 'btn', () => void forceUpload()),
            button('Use the Google Drive version', 'btn', () => void forceDownload()),
          ),
        ),
      );
    }

    const adv = h('details', { class: 'gs-card' });
    adv.append(
      h('summary', {}, 'Advanced'),
      h('p', { class: 'gs-muted' }, 'Replace one side with the other, whatever changed.'),
      h('div', { class: 'gs-row' }, button('Upload (overwrite Drive)', 'btn sm', () => void forceUpload()), button('Download (replace this computer)', 'btn sm', () => void forceDownload())),
    );
    root.append(adv, clientDetails());
    return root;
  }

  async function forceUpload() {
    if (await ctx.ui.confirm({ title: 'Upload this computer’s boards?', message: 'The copy in Google Drive is replaced with the boards on this computer.', confirmLabel: 'Upload' })) await runSync('upload');
  }
  async function forceDownload() {
    if (await ctx.ui.confirm({ title: 'Replace this computer’s boards?', message: 'All projects, stories, epics and notes on this computer are replaced with the copy from Google Drive. Tip: export a backup first (Settings → Export).', confirmLabel: 'Replace', danger: true })) await runSync('download');
  }

  function statusLine() {
    const m = state.memory.lastSyncAt ? `Last synced ${ago(state.memory.lastSyncAt)}.` : 'Not synced yet.';
    const cls = state.status === 'error' ? 'gs-status error' : 'gs-status';
    return h('div', { class: cls }, state.message ? `${state.message}. ` : '', state.tokens ? m : '');
  }

  function setupCard() {
    const id = h('input', { class: 'gs-input', placeholder: 'Client ID (…apps.googleusercontent.com)' }) as HTMLInputElement;
    const secret = h('input', { class: 'gs-input', placeholder: 'Client secret (GOCSPX-…)', type: 'password' }) as HTMLInputElement;
    id.value = state.client?.clientId ?? '';
    secret.value = state.client?.clientSecret ?? '';
    const save = button('Save', 'btn primary', async () => {
      const client = { clientId: id.value.trim(), clientSecret: secret.value.trim() };
      if (!client.clientId.endsWith('.apps.googleusercontent.com')) return ctx.ui.toast('That does not look like a Google OAuth client ID', 'error');
      await s.set('client', client);
      set({ client });
    });
    const steps = h('ol', { class: 'gs-steps' });
    for (const [text, link] of [
      ['Open Google Cloud Console and create (or pick) a project.', 'https://console.cloud.google.com/projectcreate'],
      ['Enable the Google Drive API.', 'https://console.cloud.google.com/apis/library/drive.googleapis.com'],
      ['Set up the OAuth consent screen (External, add yourself as a test user).', 'https://console.cloud.google.com/auth/overview'],
      ['Create credentials → OAuth client ID → Application type “Desktop app”.', 'https://console.cloud.google.com/auth/clients'],
      ['Copy the Client ID and Client secret here.', ''],
    ] as const) {
      const li = h('li', {}, text + ' ');
      if (link) {
        const a = h('a', { href: '#' }, 'Open ↗');
        a.onclick = (e) => {
          e.preventDefault();
          void ctx.host.openExternal(link);
        };
        li.append(a);
      }
      steps.append(li);
    }
    return card(h('b', {}, 'One-time setup: your Google OAuth client'), h('p', { class: 'gs-muted' }, 'Boardpond has no server, so you sign in with your own (free) Google Cloud OAuth client. It only needs to be done once.'), steps, id, secret, h('div', { class: 'gs-row' }, save));
  }

  function clientDetails() {
    const d = h('details', { class: 'gs-card' });
    d.append(
      h('summary', {}, 'OAuth client'),
      h('p', { class: 'gs-muted' }, `Client ID: ${state.client?.clientId ?? '—'}`),
      button('Change client', 'btn sm', async () => {
        await signOut(false);
        await s.delete('client');
        set({ client: undefined });
      }),
    );
    return d;
  }
}

/* ---------------------------------- DOM ----------------------------------- */

function h(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

function button(label: string, cls: string, onClick: () => void | Promise<void>) {
  const b = h('button', { class: cls, type: 'button' }, label) as HTMLButtonElement;
  b.onclick = () => void onClick();
  return b;
}

function card(...children: (Node | string)[]) {
  return h('div', { class: 'gs-card' }, ...children);
}

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  return new Date(t).toLocaleString();
}

function style() {
  return h(
    'style',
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
.gs-steps a{color:var(--accent-text)}`,
  );
}
