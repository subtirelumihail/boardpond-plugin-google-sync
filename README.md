# Google Drive Sync for Boardpond

Sign in with Google and keep your Boardpond projects, stories, epics and notes in **your own Google Drive**. Install it on several computers with the same Google account to keep them in sync.

- Data goes to Drive's hidden **app-data folder** (`drive.appdata` scope). It's invisible in the Drive UI, and the plugin can't see any of your other files.
- No server in between: the app talks to Google directly with your own OAuth client.
- App settings (theme, open project, …) stay on each computer.

## Install

Build it (`npm install && npm run build`), then in Boardpond open **Plugins → Install from folder…** and pick this folder. Once it's published on GitHub, install it with `owner/boardpond-plugin-google-sync`.

## One-time Google setup

Boardpond has no backend, so you use your own free Google Cloud OAuth client:

1. [Create a Google Cloud project](https://console.cloud.google.com/projectcreate).
2. [Enable the Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com).
3. [Configure the OAuth consent screen](https://console.cloud.google.com/auth/overview): *External*, and add your Google account as a **test user**.
4. [Create an OAuth client ID](https://console.cloud.google.com/auth/clients) of type **Desktop app**.
5. Paste the Client ID and Client secret into **Plugins → ☁️ Google Drive Sync**, then click **Sign in with Google**.

The secret of a "Desktop app" client isn't really secret: Google expects it to ship inside apps, and the flow is protected by PKCE. Tokens are stored in the plugin's data file in Boardpond's app-data folder.

## How syncing works

The plugin keeps one file, `boardpond-sync.json`, in your Drive (`projectboard-sync.json` if it was created before the rename to Boardpond). It remembers the file's version and a hash of your boards from the last sync:

| Since the last sync | What happens |
| --- | --- |
| Only this computer changed | Upload |
| Only Google Drive changed (another computer) | Download (replaces this computer's boards) |
| Neither | Nothing |
| **Both** | **Conflict**: auto-sync pauses and you choose *Keep this computer's boards* or *Use the Google Drive version* |

With **Sync automatically** on, it syncs 20 s after your last change, every 5 minutes, and at start-up. **Advanced** lets you force an upload or download.

It syncs the whole board, not each story separately. If two computers edit at the same time, you get a conflict and pick a side. You don't get a merge.

## Develop

```bash
npm install
npm run dev     # rebuild on save → press ↻ on the plugin in Boardpond
npm run check   # typecheck + build + manifest check
```

`src/google.ts` handles OAuth (loopback + PKCE) and the Drive REST calls. `src/sync.ts` has the sync decisions. `src/main.ts` has the view and auto-sync.
