/**
 * Sync = one JSON file in Drive holding the boards (projects, stories, epics, notes).
 * App settings (theme, open project…) stay per computer.
 *
 * We remember the Drive file's modifiedTime and a hash of the local data as of the last sync:
 *   only local changed  → upload       only Drive changed → download
 *   neither             → nothing      both changed       → conflict: the user picks a side
 */
import type { AppData, PluginContext } from '../types/boardpond';
import { Drive, type RemoteFile } from './google';

export interface SyncMemory {
  fileId?: string;
  remoteModified?: string;
  localHash?: string;
  lastSyncAt?: number;
}

export type SyncOutcome = 'uploaded' | 'downloaded' | 'up-to-date' | 'conflict';

interface SyncFile {
  /** `projectboard-sync` when written before the rename to Boardpond. */
  format: 'boardpond-sync' | 'projectboard-sync';
  version: 1;
  savedAt: string;
  data: Pick<AppData, 'projects' | 'stories' | 'epics' | 'notes'>;
}

const boards = (d: AppData): SyncFile['data'] => ({ projects: d.projects, stories: d.stories, epics: d.epics, notes: d.notes });

export async function hashData(d: AppData): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(boards(d)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export class SyncEngine {
  private busy = false;

  constructor(
    private ctx: PluginContext,
    private drive: Drive,
    private memory: () => SyncMemory,
    private remember: (m: SyncMemory) => Promise<void>,
  ) {}

  get running() {
    return this.busy;
  }

  /**
   * force: 'upload' overwrites Drive with this computer's boards, 'download' replaces this
   * computer's boards with Drive's. Without force, only the safe direction is taken.
   */
  async sync(force?: 'upload' | 'download'): Promise<SyncOutcome> {
    if (this.busy) return 'up-to-date';
    this.busy = true;
    try {
      const mem = this.memory();
      const data = this.ctx.app.store.getState().data;
      const localHash = await hashData(data);
      const remote = await this.drive.find();

      if (!remote) return await this.upload(data, localHash, undefined);
      if (force === 'upload') return await this.upload(data, localHash, remote.id);
      if (force === 'download') return await this.download(remote);

      const remoteChanged = remote.id !== mem.fileId || remote.modifiedTime !== mem.remoteModified;
      const localChanged = localHash !== mem.localHash;
      if (!remoteChanged && !localChanged) {
        await this.remember({ ...mem, lastSyncAt: Date.now() });
        return 'up-to-date';
      }
      if (!remoteChanged) return await this.upload(data, localHash, remote.id);
      // First sync on this computer with an existing Drive copy counts as a conflict, unless it's identical.
      const remoteText = await this.drive.download(remote.id);
      const remoteData = parse(remoteText).data;
      const remoteHash = await hashData({ ...data, ...remoteData });
      if (remoteHash === localHash) {
        await this.remember({ fileId: remote.id, remoteModified: remote.modifiedTime, localHash, lastSyncAt: Date.now() });
        return 'up-to-date';
      }
      if (!localChanged) return await this.apply(remote, remoteData);
      return 'conflict';
    } finally {
      this.busy = false;
    }
  }

  private async upload(data: AppData, localHash: string, fileId: string | undefined): Promise<SyncOutcome> {
    const file: SyncFile = { format: 'boardpond-sync', version: 1, savedAt: new Date().toISOString(), data: boards(data) };
    const meta = await this.drive.upload(JSON.stringify(file), fileId);
    await this.remember({ fileId: meta.id, remoteModified: meta.modifiedTime, localHash, lastSyncAt: Date.now() });
    return 'uploaded';
  }

  private async download(remote: RemoteFile): Promise<SyncOutcome> {
    return this.apply(remote, parse(await this.drive.download(remote.id)).data);
  }

  private async apply(remote: RemoteFile, remoteData: SyncFile['data']): Promise<SyncOutcome> {
    const store = this.ctx.app.store.getState();
    store.replaceData({ ...store.data, ...remoteData, version: 1, settings: store.data.settings });
    const localHash = await hashData(this.ctx.app.store.getState().data);
    await this.remember({ fileId: remote.id, remoteModified: remote.modifiedTime, localHash, lastSyncAt: Date.now() });
    return 'downloaded';
  }
}

function parse(text: string): SyncFile {
  let j: SyncFile;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('The file in Google Drive is not valid JSON');
  }
  if ((j?.format !== 'boardpond-sync' && j?.format !== 'projectboard-sync') || !j.data || !Array.isArray(j.data.projects)) throw new Error('The file in Google Drive is not a Boardpond sync file');
  return j;
}
