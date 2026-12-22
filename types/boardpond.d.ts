/**
 * Boardpond plugin API: types for `activate(ctx: PluginContext)`.
 * Generated from the Boardpond sources by scripts/build-plugin-types.mjs. Do not edit;
 * copy a fresh version when Boardpond's plugin API changes.
 */

/* ----------------------------- data model ----------------------------- */

/**
 * Domain types. This package is platform-agnostic (no DOM, no React-DOM),
 * so it can be shared by the web/desktop app and a future React Native app.
 */

export type ColumnKind = 'backlog' | 'todo' | 'doing' | 'done';

export type ColumnSortBy = 'manual' | 'priority' | 'due' | 'created' | 'updated' | 'title' | 'number' | 'type';

/** How a column orders its stories. 'manual' (or none) = the order you drag them into. */
export interface ColumnSort {
  by: ColumnSortBy;
  /** Opposite of the natural direction (e.g. lowest priority first). */
  reverse?: boolean;
}

export interface Column {
  id: string;
  name: string;
  kind: ColumnKind;
  sort?: ColumnSort | null;
}

export interface Label {
  id: string;
  name: string;
  color: string; // hex
}

export interface Project {
  id: string;
  name: string;
  /** Short uppercase key used as story id prefix, e.g. WEB -> WEB-1 */
  key: string;
  color: string; // hex
  /** Next story number to hand out. Numbers are never reused. */
  nextNumber: number;
  columns: Column[];
  labels: Label[];
  order: number;
  createdAt: number;
  updatedAt: number;
}

export type StoryType = 'task' | 'bug' | 'feature' | 'improvement';

export type Priority = 'none' | 'low' | 'medium' | 'high' | 'urgent';

/** Rich text: editor blocks (BlockNote JSON on web, opaque to core) + plain-text mirror for search/previews. */
export interface RichText {
  blocks: unknown[];
  text: string;
}

export interface Epic {
  id: string;
  projectId: string;
  name: string;
  description: RichText;
  color: string;
  startDate: string | null; // YYYY-MM-DD
  dueDate: string | null; // YYYY-MM-DD (deadline)
  order: number;
  createdAt: number;
  updatedAt: number;
}

/** A file attached to a story. Only this description is in the data file; the bytes are stored next to it. */
export interface Attachment {
  id: string;
  name: string;
  /** MIME type, e.g. image/png ('' when unknown). */
  type: string;
  size: number;
  createdAt: number;
}

export interface Story {
  id: string;
  projectId: string;
  /** Sequential number within the project. Display id = `${project.key}-${number}` */
  number: number;
  title: string;
  description: RichText;
  epicId: string | null;
  /** Set on a sub task: the story it belongs to. Only one level deep (a sub task has no sub tasks). */
  parentId: string | null;
  columnId: string;
  order: number;
  type: StoryType;
  priority: Priority;
  labelIds: string[];
  dueDate: string | null; // YYYY-MM-DD
  /** Files attached to the story (images, documents…). */
  attachments: Attachment[];
  /** When set, the story is archived: hidden from the board but kept (and counted in epic progress). */
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Note {
  id: string;
  projectId: string;
  title: string;
  /** Editor document (BlockNote blocks JSON on web). Opaque to core. */
  content: unknown[];
  /** Plain-text excerpt for lists & search, produced by the editor host. */
  excerpt: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ThemePreference = 'system' | 'light' | 'dark';

export interface Settings {
  theme: ThemePreference;
  activeProjectId: string | null;
  sidebarProjectsExpanded: boolean;
  boardView: 'backlog' | 'board' | 'list' | 'archive';
}

export interface AppData {
  version: 1;
  projects: Project[];
  stories: Story[];
  epics: Epic[];
  notes: Note[];
  settings: Settings;
}

export interface StoryFilters {
  search: string;
  labelIds: string[];
  priorities: Priority[];
  types: StoryType[];
  /** Epic ids; the special value NO_EPIC matches stories without an epic. */
  epicIds: string[];
}

export interface EpicProgress {
  total: number;
  done: number;
  inProgress: number;
  percent: number;
}

/* ------------------------- store (AppState) ------------------------- */

/** Saving layer used by the store (opaque to plugins). */
export interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface NewProjectInput {
  name: string;
  key?: string;
  color?: string;
  withDefaultLabels?: boolean;
}

export type NewStoryInput = Partial<Omit<Story, 'id' | 'projectId' | 'number' | 'createdAt' | 'updatedAt'>> & {
  title: string;
};

export type NewEpicInput = Partial<Omit<Epic, 'id' | 'projectId' | 'createdAt' | 'updatedAt'>> & { name: string };

export type StoryPatch = Partial<Omit<Story, 'id' | 'projectId' | 'number' | 'createdAt'>>;

export interface AppState {
  hydrated: boolean;
  data: AppData;

  hydrate(seed?: (api: AppState) => void): Promise<void>;
  flush(): Promise<void>;
  replaceData(data: AppData): void;

  // settings
  updateSettings(patch: Partial<Settings>): void;
  setActiveProject(projectId: string | null): void;

  // projects
  isKeyAvailable(key: string, exceptProjectId?: string): boolean;
  createProject(input: NewProjectInput): Project;
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'key' | 'color'>>): void;
  deleteProject(id: string): void;

  // columns
  /** Adds a column; without an index it goes before the first Done column. */
  addColumn(projectId: string, name: string, kind?: ColumnKind, index?: number): Column;
  moveColumn(projectId: string, columnId: string, delta: number): void;
  /** Archives every (non-archived) story in a column; returns how many. */
  archiveColumn(projectId: string, columnId: string): number;
  updateColumn(projectId: string, columnId: string, patch: Partial<Omit<Column, 'id'>>): void;
  deleteColumn(projectId: string, columnId: string): void;

  // labels
  addLabel(projectId: string, input: Omit<Label, 'id'>): Label;
  updateLabel(projectId: string, labelId: string, patch: Partial<Omit<Label, 'id'>>): void;
  deleteLabel(projectId: string, labelId: string): void;

  // stories
  createStory(projectId: string, input: NewStoryInput): Story;
  updateStory(id: string, patch: StoryPatch): void;
  /** Why `parentId` can't be the parent of story `id` (null when it can). `id` may be omitted for a new story. */
  parentProblem(parentId: string, id?: string): string | null;
  /** Make a story a sub task of another (or a top-level story with null). Returns an error message or null. */
  setStoryParent(id: string, parentId: string | null): string | null;
  moveStory(id: string, columnId: string, index: number): void;
  deleteStory(id: string): void;

  // bulk story actions (multi-select)
  updateStories(ids: string[], patch: StoryPatch): void;
  moveStories(ids: string[], columnId: string): void;
  toggleLabelOnStories(ids: string[], labelId: string): void;
  deleteStories(ids: string[]): void;
  /**
   * Copy stories (all fields, description included), in their project or into another one. Returns the copies of
   * the stories asked for (not their copied sub tasks), in the same order. In the same project a copy lands right
   * after its original and is titled "… (copy)"; in another project it goes to the end of the matching column, and
   * labels and epics are matched by name (missing labels are created).
   */
  duplicateStories(ids: string[], opts?: DuplicateOptions): Story[];
  archiveStories(ids: string[]): void;
  unarchiveStories(ids: string[]): void;

  // epics
  createEpic(projectId: string, input: NewEpicInput): Epic;
  updateEpic(id: string, patch: Partial<Omit<Epic, 'id' | 'projectId' | 'createdAt'>>): void;
  deleteEpic(id: string): void;

  // notes
  createNote(projectId: string, input?: Partial<Pick<Note, 'title' | 'content' | 'excerpt'>>): Note;
  updateNote(id: string, patch: Partial<Pick<Note, 'title' | 'content' | 'excerpt'>>): void;
  setNotePinned(id: string, pinned: boolean): void;
  duplicateNote(id: string): Note | null;
  deleteNote(id: string): void;
}

/* ------------------------------ manifest ------------------------------ */

// Values (types only here): PLUGIN_API_VERSION, PLUGIN_MANIFEST_FILE, PLUGIN_GITHUB_TOPIC
export type PluginApiVersion = 1;

export interface PluginManifest {
  /** Unique, lowercase: letters, digits, dot, dash, underscore. e.g. "google-sync" or "acme.time-tracker" */
  id: string;
  name: string;
  /** Semver, e.g. 1.2.0 */
  version: string;
  /** Path (inside the plugin folder) of the bundled ES module that exports activate(). */
  main: string;
  /** Plugin API version the plugin was written for (currently 1). */
  apiVersion: number;
  description?: string;
  author?: string;
  homepage?: string;
  /** An emoji or 1–2 characters, shown in the plugin list. */
  icon?: string;
  minAppVersion?: string;
}

export type PluginSource =
  | { kind: 'local'; path: string }
  | { kind: 'github'; repo: string; ref: string }
  | { kind: 'upload' };

export interface InstalledPlugin {
  manifest: PluginManifest;
  /** The plugin's bundled JavaScript (ES module). Stored so plugins load offline. */
  code: string;
  enabled: boolean;
  source: PluginSource;
  installedAt: number;
  updatedAt: number;
}

/* ----------------------------- plugin API ----------------------------- */

/** Minimal zustand-style store: read, change, and listen. */
export interface ReadableStore<T> {
  getState(): T;
  setState(partial: Partial<T> | ((s: T) => Partial<T>)): void;
  subscribe(listener: (state: T, prev: T) => void): () => void;
}

export type Disposable = () => void;

export interface PluginViewProps {
  /** Id of the project open in the app, if any. */
  activeProjectId: string | null;
}

export interface PluginView {
  /** Unique within the plugin. */
  id: string;
  title: string;
  /** Emoji or short text shown with the view (defaults to the plugin icon). */
  icon?: string;
  /**
   * Render into `el` (plain DOM: use any framework you bundle, or none).
   * Return a function to clean up when the view is closed.
   */
  mount(el: HTMLElement, props: PluginViewProps): void | Disposable;
}

export interface StoryMenuItem {
  id: string;
  label: string;
  /** Called with the internal ids of the stories the menu acts on (the selection, or one story). */
  run(storyIds: string[]): void | Promise<void>;
}

export interface PluginStorage {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Everything this plugin stored. */
  all(): Record<string, unknown>;
}

export interface OAuthLoopback {
  /** e.g. http://127.0.0.1:53682 — register it (or http://127.0.0.1) as the redirect URI. */
  redirectUri: string;
  /** Wait for the browser to be sent back to redirectUri; resolves with the query parameters. */
  wait(timeoutSeconds?: number): Promise<Record<string, string>>;
  /** Stop listening without waiting. */
  cancel(): void;
}

export interface HostAPI {
  platform: 'desktop' | 'web';
  appVersion: string;
  /** Open a URL in the system browser (desktop) or a new tab (web). */
  openExternal(url: string): Promise<void>;
  /**
   * Desktop only: listen on a random localhost port for an OAuth redirect
   * ("loopback" flow, as recommended by Google, GitHub, Microsoft for desktop apps).
   */
  oauthLoopback(): Promise<OAuthLoopback>;
}

/** What a sync button shows. Push a new one with `SyncButton.update` whenever it changes. */
export interface SyncButtonState {
  /** Hide the button (e.g. not signed in, nothing linked). */
  hidden?: boolean;
  /** A sync is running: spinner, not clickable. */
  busy?: boolean;
  /** Changes made here that haven't been sent yet. */
  outgoing: number;
  /** Changes waiting on the other side (0 if unknown). */
  incoming: number;
  /** When the last sync finished (ms since epoch), or null. */
  lastSync: number | null;
  /** The last sync failed with this message. The button stays clickable, to retry. */
  error?: string | null;
  /** Extra lines for the tooltip, e.g. one per project. */
  details?: string[];
}

export interface SyncButtonSpec {
  /** Short name shown in the tooltip, e.g. "GitHub". */
  label: string;
  /** Called when the user presses the button (only while there's something to sync, or after an error). */
  onSync(): void | Promise<void>;
}

export interface SyncButton {
  update(state: SyncButtonState): void;
  /** Remove the button (also happens when the plugin is turned off). */
  dispose(): void;
}

/** A small icon shown next to a project's name (in the project switcher and its list). */
export interface ProjectBadge {
  projectId: string;
  /** One of the app's built-in icons. */
  icon: 'github' | 'cloud' | 'link';
  /** Tooltip, e.g. "Synced with GitHub · alice/web". */
  title: string;
}

export interface UiAPI {
  registerView(view: PluginView): Disposable;
  registerStoryMenuItem(item: StoryMenuItem): Disposable;
  /**
   * A Sync button in the sidebar, above Settings. It is enabled only when `outgoing` or `incoming` is above 0
   * (or after an error), and shows when the last sync finished. Starts hidden until the first `update`.
   */
  registerSyncButton(spec: SyncButtonSpec): SyncButton;
  /** Replace this plugin's project badges (pass [] to clear them). Cleared when the plugin is turned off. */
  setProjectBadges(badges: ProjectBadge[]): void;
  /** Switch the app to one of this plugin's views. */
  showView(viewId: string): void;
  openStory(storyId: string): void;
  toast(text: string, tone?: 'info' | 'error'): void;
  confirm(opts: { title: string; message: string; confirmLabel?: string; danger?: boolean }): Promise<boolean>;
}

/** Convert between the app's rich text (editor blocks, used by notes) and Markdown. */
export interface MarkdownAPI {
  /** Markdown for editor blocks (a note's `content`, a description's `blocks`). Lossy for colours/underline. */
  fromBlocks(blocks: unknown[]): string;
  /** Editor blocks for Markdown. */
  toBlocks(markdown: string): unknown[];
}

/** The bytes of story attachments (a story's `attachments` list only describes them). */
export interface AttachmentsAPI {
  /** The file of attachment `id`, or null if it isn't on this computer. */
  get(id: string, type?: string): Promise<Blob | null>;
  /** Store the file of attachment `id` (then list it in a story's `attachments`). */
  put(id: string, data: Blob): Promise<void>;
}

export interface PluginContext {
  manifest: PluginManifest;
  apiVersion: number;
  /**
   * Full access to the app's data store: `ctx.app.store.getState().data` is every project,
   * story, epic and note; the same object has all actions (createStory, updateStory,
   * moveStory, archiveStories, createEpic, replaceData, …). Changes are saved automatically.
   */
  app: {
    store: ReadableStore<AppState>;
    /** UI state (current view, open story, filters, selection). Changing it is allowed but unsupported. */
    ui: ReadableStore<Record<string, unknown>>;
    /** Helpers from @boardpond/core (storyKey, sortByOrder, epicProgress, …). */
    core: Record<string, unknown>;
  };
  ui: UiAPI;
  markdown: MarkdownAPI;
  attachments: AttachmentsAPI;
  storage: PluginStorage;
  host: HostAPI;
  /** Register clean-up that runs when the plugin is disabled, updated or removed. */
  onDispose(fn: Disposable): void;
  log(...args: unknown[]): void;
}

/** What the plugin's `main` module exports. */
export interface PluginModule {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}
