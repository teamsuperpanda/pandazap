import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface CommandLike {
  id: string;
  name: string;
  checkCallback?: (checking: boolean) => boolean;
}

const {
  requestUrl,
  notices,
  openSyncModal,
  commands,
  statusBarState,
  statusItem,
  confirmResult,
  confirmOptions,
  confirmGate,
} = vi.hoisted(() => {
  const statusBarState = {
    text: '',
    attributes: {} as Record<string, string>,
    classes: new Set<string>(),
    created: 0,
  };
  const statusItem = {
    setText(value: string) {
      statusBarState.text = value;
    },
    setAttribute(name: string, value: string) {
      statusBarState.attributes[name] = value;
    },
    addClass(name: string) {
      statusBarState.classes.add(name);
    },
  };
  return {
    requestUrl: vi.fn(),
    notices: [] as string[],
    openSyncModal: vi.fn(),
    commands: [] as CommandLike[],
    statusBarState,
    statusItem,
    confirmResult: { value: true },
    confirmOptions: [] as Array<{ title: string; message: string; items?: readonly string[] }>,
    /** Holds the deletion confirmation open while a test interleaves other work. */
    confirmGate: { promise: null as Promise<void> | null },
  };
});

vi.mock('obsidian', () => ({
  Plugin: class {
    async loadData() {
      return null;
    }
    async saveData() {
      return undefined;
    }
    addRibbonIcon() {
      return undefined;
    }
    addCommand(command: CommandLike) {
      commands.push(command);
    }
    addSettingTab() {
      return undefined;
    }
    registerMarkdownPostProcessor() {
      return undefined;
    }
    registerEvent() {
      return undefined;
    }
    addStatusBarItem() {
      statusBarState.created += 1;
      return statusItem;
    }
  },
  MarkdownView: class {},
  TFile: class {},
  Modal: class {},
  Notice: class {
    constructor(message: string) {
      notices.push(message);
    }
  },
  requestUrl,
}));

vi.mock('../src/dialogs/SyncModal', () => ({
  SyncModal: class {
    open() {
      openSyncModal();
    }
  },
}));
vi.mock('../src/dialogs/SettingsTab', () => ({ PandaZapSettingTab: class {} }));
vi.mock('../src/dialogs/ConfirmModal', () => ({
  ConfirmModal: class {
    constructor(_app: unknown, options: { title: string; message: string; items?: string[] }) {
      confirmOptions.push(options);
    }
    async confirm(): Promise<boolean> {
      if (confirmGate.promise) await confirmGate.promise;
      return confirmResult.value;
    }
  },
}));

import PandaZapPlugin from '../src/main';
import { MarkdownView, TFile } from 'obsidian';
import type { Menu, TAbstractFile } from 'obsidian';
import { AnkiConnector } from '../src/sync/AnkiConnector';
import { pluginNoteQuery } from '../src/sync/ankiSearch';
import { legacySourceTag, sourceTag } from '../src/sync/sourceTags';
import {
  DEFAULT_SETTINGS,
  createSyncContext,
  type PandaZapSettings,
  type SyncRunOptions,
} from '../src/sync/types';
import { SYNC_ON_SAVE_DEBOUNCE_MS } from '../src/constants';
import { installFakeAnki, type FakeAnkiState } from './fakeAnki';
import { deletionCandidate as deletion } from './deletionCandidate';

/** The abort token a sync run is given; the cast keeps the nested matcher typed. */
const expectedAbort = expect.objectContaining({ cancelled: false }) as SyncRunOptions['abort'];

type VaultHandler = (file: TAbstractFile) => void;
type FileMenuHandler = (menu: unknown, file: TAbstractFile) => void;

const newPlugin = () => new (PandaZapPlugin as unknown as new () => PandaZapPlugin)();
const newMarkdownView = () => new (MarkdownView as unknown as new () => MarkdownView)();

interface MenuEntry {
  title: string;
  onClick?: () => void;
}

interface Harness {
  plugin: PandaZapPlugin;
  file: (path: string) => TFile;
  setActiveView: (view: unknown) => void;
  vaultHandlers: Map<string, VaultHandler>;
  workspaceHandlers: Map<string, FileMenuHandler>;
  selectFiles: (...files: TFile[]) => void;
}

function markdownView(path: string, content: string): MarkdownView {
  return Object.assign(newMarkdownView(), {
    file: { path },
    editor: { getValue: () => content },
  });
}

async function createHarness(notes: Record<string, string> = {}): Promise<Harness> {
  const files = new Map<string, TFile>();
  const contents = new Map<string, string>(Object.entries(notes));
  const vaultHandlers = new Map<string, VaultHandler>();
  const workspaceHandlers = new Map<string, FileMenuHandler>();
  let activeView: object | null = null;
  const selected: TFile[] = [];

  const file = (path: string): TFile => {
    const existing = files.get(path);
    if (existing) return existing;
    const created = Object.assign(new TFile(), {
      path,
      extension: path.slice(path.lastIndexOf('.') + 1),
    });
    files.set(path, created);
    return created;
  };
  for (const path of Object.keys(notes)) file(path);

  const vault = {
    on: (event: string, handler: VaultHandler) => {
      vaultHandlers.set(event, handler);
      return {};
    },
    getAbstractFileByPath: (path: string) => files.get(path) ?? null,
    read: async (target: TFile) => {
      for (const [path, entry] of files) {
        if (entry === target) return contents.get(path) ?? '';
      }
      return '';
    },
    getMarkdownFiles: () => [...files.values()],
  };
  const workspace = {
    getActiveViewOfType: (type: new (...args: never[]) => object) =>
      activeView instanceof type ? activeView : null,
    on: (event: string, handler: FileMenuHandler) => {
      workspaceHandlers.set(event, handler);
      return {};
    },
    getLeavesOfType: (_type: string) =>
      selected.length > 0 ? [{ view: { getSelectedFiles: () => new Set(selected) } }] : [],
  };

  const plugin = newPlugin();
  (plugin as unknown as { app: unknown }).app = { vault, workspace };
  await plugin.onload();

  return {
    plugin,
    file,
    setActiveView: (view) => {
      activeView = view ?? null;
    },
    vaultHandlers,
    workspaceHandlers,
    selectFiles: (...next) => {
      selected.splice(0, selected.length, ...next);
    },
  };
}

function stubConnector(overrides: Record<string, unknown> = {}) {
  return {
    updateSettings: vi.fn(),
    invalidateCache: vi.fn(),
    testConnection: vi.fn().mockResolvedValue({ status: 'ok', version: 6 }),
    hasNotesForSourceTag: vi.fn().mockResolvedValue(false),
    migrateSourceTag: vi.fn().mockResolvedValue({ migrated: 0, unresolvedLegacy: false }),
    analyzeSyncOperation: vi.fn().mockResolvedValue({
      cardsToAdd: [],
      cardsToUpdate: [],
      cardsToDelete: [],
      cardsInConflict: [],
      totalCards: 0,
    }),
    syncCards: vi.fn().mockResolvedValue({ cards: [] }),
    ...overrides,
  };
}

function useConnector(plugin: PandaZapPlugin, connector: ReturnType<typeof stubConnector>): void {
  (plugin as unknown as { ankiConnector: unknown }).ankiConnector = connector;
}

function useSettings(plugin: PandaZapPlugin, overrides: Partial<PandaZapSettings> = {}): void {
  plugin.settings = { ...DEFAULT_SETTINGS, ...overrides };
}

/** The fingerprint the connector computes for a pushed Front and Back. */
function syncTagFor(connector: AnkiConnector, front: string, back: string): string {
  return (connector as unknown as { syncTagFor(f: string, b: string): string }).syncTagFor(
    front,
    back
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createMenu(): { entries: MenuEntry[]; menu: Menu } {
  const entries: MenuEntry[] = [];
  const menu = {
    addItem: (build: (item: unknown) => void) => {
      const entry: MenuEntry = { title: '' };
      const item = {
        setTitle(title: string) {
          entry.title = title;
          return item;
        },
        setIcon() {
          return item;
        },
        onClick(callback: () => void) {
          entry.onClick = callback;
          return item;
        },
      };
      build(item);
      entries.push(entry);
    },
  } as unknown as Menu;
  return { entries, menu };
}

beforeEach(() => {
  notices.length = 0;
  commands.length = 0;
  openSyncModal.mockReset();
  requestUrl.mockReset();
  statusBarState.text = '';
  statusBarState.attributes = {};
  statusBarState.classes.clear();
  statusBarState.created = 0;
  confirmOptions.length = 0;
  confirmResult.value = true;
  confirmGate.promise = null;
  (globalThis as unknown as { activeDocument: unknown }).activeDocument = {
    querySelectorAll: () => [],
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('sync current note command', () => {
  it('creates the status item during onload', async () => {
    await createHarness();

    expect(statusBarState.created).toBe(1);
    expect(statusBarState.classes.has('panda-zap-sync-status')).toBe(true);
  });

  it('is visible only for a Markdown file', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const command = commands.find((entry) => entry.id === 'sync-current-note');
    expect(command?.name).toBe('Sync current note to Anki');
    expect(command?.checkCallback).toBeTypeOf('function');

    expect(command?.checkCallback?.(true)).toBe(false);
    harness.setActiveView(newMarkdownView());
    expect(command?.checkCallback?.(true)).toBe(true);
    harness.setActiveView({ not: 'a markdown view' });
    expect(command?.checkCallback?.(true)).toBe(false);
  });

  it('runs the sync when checkCallback is invoked for execution', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const command = commands.find((entry) => entry.id === 'sync-current-note');
    const sync = vi.spyOn(harness.plugin, 'syncCurrentNote').mockResolvedValue();

    expect(command?.checkCallback?.(false)).toBe(false);
    harness.setActiveView(newMarkdownView());
    expect(command?.checkCallback?.(false)).toBe(true);

    expect(sync).toHaveBeenCalledTimes(1);
  });

  it('syncs the active note from the editor buffer without opening the dialog', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Saved\nA: Value' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [],
        cardsInConflict: [],
        totalCards: 1,
      }),
      syncCards: vi.fn().mockResolvedValue({
        cards: [{ card: { question: 'Buffered', answer: 'Value' }, status: 'updated' }],
      }),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Buffered\nA: Value'));

    await harness.plugin.syncCurrentNote();

    expect(openSyncModal).not.toHaveBeenCalled();
    expect(connector.syncCards).toHaveBeenCalledWith(
      [{ question: 'Buffered', answer: 'Value' }],
      'note.md',
      'Q: Buffered\nA: Value',
      false,
      undefined,
      true,
      expect.objectContaining({ abort: expectedAbort })
    );
    expect(notices[notices.length - 1]).toBe('Sync completed: 1 succeeded, 0 skipped');
  });

  it('asks once before deleting notes found by the analysis', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [deletion(1, 'note.md')],
        cardsInConflict: [],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Q\nA: A'));

    await harness.plugin.syncCurrentNote();

    expect(openSyncModal).not.toHaveBeenCalled();
    expect(confirmOptions).toHaveLength(1);
    expect(confirmOptions[0].message).toContain('delete 1 cards');
    expect(connector.syncCards).toHaveBeenCalledWith(
      [{ question: 'Q', answer: 'A' }],
      'note.md',
      'Q: Q\nA: A',
      true,
      [deletion(1, 'note.md')],
      true,
      expect.objectContaining({ abort: expectedAbort })
    );
  });

  it('does not sync when a dialog opens while the deletion confirmation is pending', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [deletion(1, 'note.md')],
        cardsInConflict: [],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Q\nA: A'));
    let release!: () => void;
    confirmGate.promise = new Promise<void>((resolve) => {
      release = resolve;
    });

    const run = harness.plugin.syncCurrentNote();
    await vi.waitFor(() => expect(confirmOptions).toHaveLength(1));
    harness.plugin.showSyncModal({ open: vi.fn() } as never);
    release();
    await run;

    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(notices).toContain(
      'A sync dialog is already open. Cancel the running sync or close the dialog.'
    );
  });

  it('does not start a second run while one is already in flight', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    let release!: (analysis: unknown) => void;
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      ),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Q\nA: A'));

    const first = harness.plugin.syncCurrentNote();
    await vi.waitFor(() => expect(connector.analyzeSyncOperation).toHaveBeenCalledTimes(1));
    await harness.plugin.syncCurrentNote();

    expect(notices).toContain('A sync for one of these notes is already running');
    expect(connector.analyzeSyncOperation).toHaveBeenCalledTimes(1);

    release({
      cardsToAdd: [],
      cardsToUpdate: [],
      cardsToDelete: [],
      cardsInConflict: [],
      totalCards: 1,
    });
    await first;
  });

  it('warns that externally edited cards are part of the delete set', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsInConflict: [],
        cardsToDelete: [deletion(1, 'note.md', true)],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Q\nA: A'));

    await harness.plugin.syncCurrentNote();

    expect(confirmOptions).toHaveLength(1);
    expect(confirmOptions[0].message).toContain('1 of these cards were changed in Anki');
  });

  it('bails when a silent run for the note is already in flight', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [],
        cardsInConflict: [],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    harness.setActiveView(markdownView('note.md', 'Q: Q\nA: A'));
    (harness.plugin as unknown as { syncInFlight: Set<string> }).syncInFlight.add('note.md');

    await harness.plugin.syncCurrentNote();

    expect(notices).toContain('A sync for one of these notes is already running');
    expect(connector.analyzeSyncOperation).not.toHaveBeenCalled();
  });
});

describe('file menu sync entry', () => {
  it('adds one entry for the clicked Markdown file', async () => {
    const harness = await createHarness({ 'one.md': '', 'two.md': '' });
    const { entries, menu } = createMenu();

    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('one.md'));

    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe('Sync note to Anki');
  });

  it('syncs one file directly without opening the dialog', async () => {
    const harness = await createHarness({ 'one.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [],
        cardsInConflict: [],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    const { entries, menu } = createMenu();

    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('one.md'));
    entries[0].onClick?.();

    await vi.waitFor(() => expect(connector.syncCards).toHaveBeenCalledTimes(1));
    expect(connector.syncCards.mock.calls[0][1]).toBe('one.md');
    expect(openSyncModal).not.toHaveBeenCalled();
    expect(confirmOptions).toHaveLength(0);
  });

  it('syncs all selected Markdown files with a counted label', async () => {
    const harness = await createHarness({ 'one.md': 'Q: Q\nA: A', 'two.md': 'Q: Q2\nA: A2' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn().mockResolvedValue({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [],
        cardsInConflict: [],
        totalCards: 1,
      }),
    });
    useConnector(harness.plugin, connector);
    harness.selectFiles(harness.file('one.md'), harness.file('two.md'));
    const { entries, menu } = createMenu();

    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('two.md'));
    expect(entries[0].title).toBe('Sync 2 notes to Anki');
    entries[0].onClick?.();

    await vi.waitFor(() => expect(connector.syncCards).toHaveBeenCalledTimes(2));
    expect(connector.syncCards.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      'one.md',
      'two.md',
    ]);
    expect(openSyncModal).not.toHaveBeenCalled();
  });

  it.each([undefined, 1])(
    'stops a direct batch when a note is deleted mid-run (stale: %s)',
    async (staleCount) => {
      const harness = await createHarness({ 'one.md': 'Q: Q\nA: A', 'two.md': 'Q: Q2\nA: A2' });
      let runs = 0;
      const connector = stubConnector({
        analyzeSyncOperation: vi.fn().mockResolvedValue({
          cardsToAdd: [],
          cardsToUpdate: [],
          cardsToDelete: [],
          cardsInConflict: [],
          totalCards: 1,
        }),
        syncCards: vi.fn(async () => {
          runs += 1;
          if (runs === 1) harness.vaultHandlers.get('delete')?.(harness.file('two.md'));
          return {
            cards: [],
            ...(staleCount ? { deletion: { deletedCount: 0, failed: false, staleCount } } : {}),
          };
        }),
      });
      useConnector(harness.plugin, connector);
      harness.selectFiles(harness.file('one.md'), harness.file('two.md'));
      const { entries, menu } = createMenu();

      harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('one.md'));
      entries[0].onClick?.();

      await vi.waitFor(() =>
        expect(notices).toContain(
          staleCount
            ? 'Sync cancelled. 1 Anki note no longer matches the deletion preview. Preview and confirm again before deleting.'
            : 'Sync cancelled'
        )
      );
      expect(connector.syncCards).toHaveBeenCalledTimes(1);
      expect(connector.syncCards.mock.calls[0][1]).toBe('one.md');
    }
  );

  it('confirms aggregated deletions once before a multi-note sync', async () => {
    const harness = await createHarness({ 'one.md': 'Q: Q\nA: A', 'two.md': 'Q: Q2\nA: A2' });
    const connector = stubConnector({
      analyzeSyncOperation: vi.fn(async (_cards: unknown, notePath: string) => ({
        cardsToAdd: [],
        cardsToUpdate: [],
        cardsToDelete: [deletion(notePath === 'one.md' ? 11 : 22, notePath)],
        cardsInConflict: [],
        totalCards: 1,
      })),
    });
    useConnector(harness.plugin, connector);
    harness.selectFiles(harness.file('one.md'), harness.file('two.md'));
    const { entries, menu } = createMenu();

    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('two.md'));
    entries[0].onClick?.();

    await vi.waitFor(() => expect(connector.syncCards).toHaveBeenCalledTimes(2));
    expect(openSyncModal).not.toHaveBeenCalled();
    expect(confirmOptions).toHaveLength(1);
    expect(confirmOptions[0].message).toContain('2 cards from 2 notes');
    expect(confirmOptions[0].items).toEqual([
      'one: Q: Removed question / A: Removed answer',
      'two: Q: Removed question / A: Removed answer',
    ]);
    expect(connector.syncCards.mock.calls[0][3]).toBe(true);
    expect(connector.syncCards.mock.calls[0][4]).toEqual([deletion(11, 'one.md')]);
    expect(connector.syncCards.mock.calls[1][3]).toBe(true);
    expect(connector.syncCards.mock.calls[1][4]).toEqual([deletion(22, 'two.md')]);
  });

  it('deletes only unchanged confirmed notes and previews refreshed fields on a direct retry', async () => {
    const harness = await createHarness({ 'one.md': 'Q: One\nA: A', 'two.md': '# Emptied' });
    useSettings(harness.plugin, { useNoteBased: false, defaultDeck: 'Default' });
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 1,
          front: 'One',
          back: 'A',
          tags: ['panda-zap', sourceTag('one.md')],
          cards: [10],
        },
        {
          noteId: 2,
          front: 'Removed',
          back: 'B',
          tags: ['panda-zap', sourceTag('one.md')],
          cards: [20],
        },
        {
          noteId: 3,
          front: 'Removed',
          back: 'C',
          tags: ['panda-zap', sourceTag('two.md')],
          cards: [30],
        },
        {
          noteId: 4,
          front: 'Also removed',
          back: 'D',
          tags: ['panda-zap', sourceTag('two.md')],
          cards: [40],
        },
      ],
      cards: [
        { cardId: 10, note: 1, deckName: 'Default' },
        { cardId: 20, note: 2, deckName: 'Default' },
        { cardId: 30, note: 3, deckName: 'Default' },
        { cardId: 40, note: 4, deckName: 'Default' },
      ],
    });
    const confirmation = deferred<void>();
    confirmGate.promise = confirmation.promise;
    harness.selectFiles(harness.file('one.md'), harness.file('two.md'));
    const { entries, menu } = createMenu();
    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('one.md'));

    entries[0].onClick?.();
    await vi.waitFor(() => expect(confirmOptions[0]?.message).toContain('3 cards from 2 notes'));
    expect(confirmOptions[0].items).toContain('two: Q: Also removed / A: D');
    anki.cards[1].deckName = 'Manual deck';
    anki.notes[3].back = 'Edited in Anki';
    confirmation.resolve();

    await vi.waitFor(() =>
      expect(notices).toContainEqual(
        expect.stringContaining('Preview and confirm again before deleting.')
      )
    );
    expect(notices[notices.length - 1]).toContain('1 deleted');
    expect(
      anki.requests
        .filter(({ action }) => action === 'deleteNotes')
        .map(({ params }) => params?.notes)
    ).toEqual([[3]]);
    expect(anki.notes.map(({ noteId }) => noteId)).toEqual([1, 2, 4]);

    confirmGate.promise = null;
    entries[0].onClick?.();
    await vi.waitFor(() =>
      expect(confirmOptions[1]?.items).toEqual(['two: Q: Also removed / A: Edited in Anki'])
    );
    await vi.waitFor(() => expect(anki.notes.map(({ noteId }) => noteId)).toEqual([1, 2]));
  });

  it('does not add an entry for a non-Markdown file', async () => {
    const harness = await createHarness({ 'image.png': '' });
    const { entries, menu } = createMenu();

    harness.workspaceHandlers.get('file-menu')?.(menu, harness.file('image.png'));

    expect(entries).toHaveLength(0);
  });
});

describe('sync on save', () => {
  it('does nothing while the setting is off', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector();
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: false });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.hasNotesForSourceTag).not.toHaveBeenCalled();
    expect(connector.syncCards).not.toHaveBeenCalled();
  });

  it('skips a note that has never been synced to Anki', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector();
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.hasNotesForSourceTag).toHaveBeenCalledWith('note.md', 'Q: Q\nA: A');
    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(statusBarState.text).toBe('');
    expect(notices).toHaveLength(0);
  });

  it('coalesces rapid writes into one sync per note', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    const modify = harness.vaultHandlers.get('modify');
    modify?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(500);
    modify?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS - 1);
    expect(connector.syncCards).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(connector.hasNotesForSourceTag).toHaveBeenCalledTimes(1);
    expect(connector.syncCards).toHaveBeenCalledTimes(1);
  });

  it('runs once more after a save that lands during an in-flight silent sync', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const firstRun = deferred<{ cards: [] }>();
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockReturnValueOnce(firstRun.promise).mockResolvedValue({ cards: [] }),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();
    const modify = harness.vaultHandlers.get('modify');

    modify?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(connector.syncCards).toHaveBeenCalledTimes(1);

    // The second save arrives while the first run is still waiting on Anki.
    modify?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(connector.syncCards).toHaveBeenCalledTimes(1);

    firstRun.resolve({ cards: [] });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.syncCards).toHaveBeenCalledTimes(2);
  });

  it('skips a silent sync while the note still has a queued rename migration', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const connector = stubConnector({
        hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
        migrateSourceTag: vi.fn().mockRejectedValue(new Error('Anki unreachable')),
      });
      useConnector(harness.plugin, connector);
      useSettings(harness.plugin, {
        syncOnSave: true,
        pendingTagMigrations: [{ fromPath: 'old.md', toPath: 'note.md' }],
      });
      vi.useFakeTimers();

      harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
      await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
      await vi.advanceTimersByTimeAsync(0);

      expect(connector.migrateSourceTag).toHaveBeenCalledWith(
        'old.md',
        'note.md',
        'Q: Q\nA: A',
        expect.objectContaining({ checkpoint: undefined })
      );
      expect(connector.hasNotesForSourceTag).not.toHaveBeenCalled();
      expect(connector.syncCards).not.toHaveBeenCalled();
      expect(notices).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('never deletes Anki notes in silent mode', async () => {
    const settings: PandaZapSettings = { ...DEFAULT_SETTINGS, useNoteBased: false };
    const connector = new AnkiConnector(settings, {} as never);
    const noteTag = sourceTag('note.md');
    const anki: FakeAnkiState = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 1,
          front: 'Q1',
          back: 'A1',
          tags: ['panda-zap', noteTag],
          cards: [10],
        },
        {
          // A stale card a confirmed sync would be allowed to remove.
          noteId: 2,
          front: 'Stale',
          back: 'Old answer',
          tags: ['panda-zap', noteTag],
          cards: [11],
        },
      ],
      cards: [
        { cardId: 10, note: 1, deckName: 'Default' },
        { cardId: 11, note: 2, deckName: 'Default' },
      ],
    });
    const harness = await createHarness({ 'note.md': 'Q: Q1\nA: A1' });
    useConnector(harness.plugin, connector as unknown as ReturnType<typeof stubConnector>);
    useSettings(harness.plugin, { useNoteBased: false, syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(anki.requests.some((request) => request.action === 'deleteNotes')).toBe(false);
    expect(anki.requests.some((request) => request.action === 'updateNoteFields')).toBe(false);
    expect(notices).toHaveLength(0);
    expect(statusBarState.text).toBe('Panda Zap: idle');
  });

  it('skips a card changed in Anki silently even when overwriting is enabled', async () => {
    const settings: PandaZapSettings = {
      ...DEFAULT_SETTINGS,
      useNoteBased: false,
      overwriteAnkiEdits: true,
    };
    const connector = new AnkiConnector(settings, {} as never);
    const noteTag = sourceTag('note.md');
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 1,
          front: 'Q1',
          back: 'Edited in Anki',
          tags: ['panda-zap', noteTag, syncTagFor(connector, 'Q1', 'A1')],
          cards: [10],
        },
      ],
      cards: [{ cardId: 10, note: 1, deckName: 'Default' }],
    });
    const harness = await createHarness({ 'note.md': 'Q: Q1\nA: A1' });
    useConnector(harness.plugin, connector as unknown as ReturnType<typeof stubConnector>);
    useSettings(harness.plugin, {
      useNoteBased: false,
      overwriteAnkiEdits: true,
      syncOnSave: true,
    });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(anki.requests.some((request) => request.action === 'updateNoteFields')).toBe(false);
    expect(anki.notes[0].back).toBe('Edited in Anki');
    expect(statusBarState.text).toBe('Panda Zap: 1 changed in Anki');
    expect(statusBarState.attributes.title).toContain('changed in Anki');
  });

  it('does not run while a sync dialog is open', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    harness.plugin.showSyncModal({ open: vi.fn() } as never);
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.hasNotesForSourceTag).not.toHaveBeenCalled();
    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(statusBarState.text).toBe('Panda Zap: paused');
  });

  it('reports a silent failure on the status item and clears it on success', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockRejectedValueOnce(new Error('Anki is down')),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(statusBarState.text).toBe('Panda Zap: sync failed - note');
    expect(statusBarState.attributes.title).toContain('Anki is down');
    expect(notices).toHaveLength(0);

    connector.syncCards.mockResolvedValue({ cards: [] });
    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(statusBarState.text).toBe('Panda Zap: idle');
  });

  it('keeps a repeated failure visible instead of leaving the syncing state', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockRejectedValue(new Error('Anki is down')),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(statusBarState.text).toBe('Panda Zap: sync failed - note');
  });

  it('pauses while media cleanup is active', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector();
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    (harness.plugin as unknown as { mediaCleanupActive: boolean }).mediaCleanupActive = true;
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.hasNotesForSourceTag).not.toHaveBeenCalled();
    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(statusBarState.text).toBe('Panda Zap: paused');
  });

  it('clears debounce timers on unload', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector();
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    harness.plugin.onunload();
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);

    expect(connector.hasNotesForSourceTag).not.toHaveBeenCalled();
    expect(
      (harness.plugin as unknown as { silentSyncTimers: Map<string, number> }).silentSyncTimers.size
    ).toBe(0);
  });

  it('stops a silent run that is waiting on the Anki probe when unloaded', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const probe = deferred<boolean>();
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn(() => probe.promise),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(connector.hasNotesForSourceTag).toHaveBeenCalled();

    harness.plugin.onunload();
    probe.resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(statusBarState.text).toBe('');
  });

  it.each([false, true])(
    'sends no writes when disabled during the Anki probe (re-enabled: %s)',
    async (reEnable) => {
      const harness = await createHarness({
        'note.md': 'Q: Existing\nA: Changed\n\nQ: New\nA: With image\nI: https://example.com/a.png',
      });
      const noteTag = sourceTag('note.md');
      installFakeAnki(requestUrl, {
        notes: [
          {
            noteId: 1,
            front: 'Existing',
            back: 'Old answer',
            tags: ['panda-zap', noteTag],
            cards: [10],
          },
        ],
        cards: [{ cardId: 10, note: 1, deckName: 'Default' }],
      });
      const lookup = deferred<{ status: number; json: { result: number[]; error: null } }>();
      requestUrl.mockImplementationOnce(() => lookup.promise);
      useSettings(harness.plugin, { useNoteBased: false, syncOnSave: true });
      vi.useFakeTimers();
      const status = vi.spyOn(statusItem, 'setText');

      try {
        harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
        await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
        expect(requestUrl).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            body: JSON.stringify({
              action: 'findNotes',
              version: 6,
              params: { query: pluginNoteQuery({ sourceTag: noteTag }) },
            }),
          })
        );

        harness.plugin.settings.syncOnSave = false;
        await harness.plugin.saveSettings();
        if (reEnable) {
          harness.plugin.settings.syncOnSave = true;
          await harness.plugin.saveSettings();
        }
        status.mockClear();

        lookup.resolve({ status: 200, json: { result: [1], error: null } });
        await vi.advanceTimersByTimeAsync(0);

        // The ownership lookup (findNotes then notesInfo) must be the only
        // requests, including no card or media writes after it returns.
        expect(requestUrl).toHaveBeenCalledTimes(2);
        expect(requestUrl).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            body: JSON.stringify({
              action: 'notesInfo',
              version: 6,
              params: { notes: [1] },
            }),
          })
        );
        expect(status).not.toHaveBeenCalled();
        expect(notices).toHaveLength(0);
      } finally {
        status.mockRestore();
      }
    }
  );

  it('does not report an ownership lookup failure after sync on save is disabled', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const lookup = deferred<void>();
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn(async () => {
        await lookup.promise;
        throw new Error('Anki is down');
      }),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    expect(connector.hasNotesForSourceTag).toHaveBeenCalledTimes(1);

    harness.plugin.settings.syncOnSave = false;
    await harness.plugin.saveSettings();
    lookup.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(connector.syncCards).not.toHaveBeenCalled();
    expect(statusBarState.text).toBe('');
    expect(notices).toHaveLength(0);
  });

  it('clears the error state when sync on save is turned off', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockRejectedValue(new Error('Anki is down')),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    expect(statusBarState.text).toBe('Panda Zap: sync failed - note');

    useSettings(harness.plugin, { syncOnSave: false });
    await harness.plugin.saveSettings();

    expect(statusBarState.text).toBe('');
  });

  it('clears the error state when the failing note is deleted', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockRejectedValue(new Error('Anki is down')),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    harness.vaultHandlers.get('modify')?.(harness.file('note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    expect(statusBarState.text).toBe('Panda Zap: sync failed - note');

    harness.vaultHandlers.get('delete')?.(harness.file('note.md'));

    expect(statusBarState.text).toBe('Panda Zap: idle');
  });

  it.each([
    { deletedPath: 'a/note.md', title: 'Syncing b/note.md to Anki' },
    { deletedPath: 'b/note.md', title: 'Sync on save is active' },
  ])('clears only status owned by $deletedPath', async ({ deletedPath, title }) => {
    const harness = await createHarness({
      'a/note.md': 'Q: Q1\nA: A1',
      'b/note.md': 'Q: Q2\nA: A2',
    });
    const first = deferred<{ cards: [] }>();
    const second = deferred<{ cards: [] }>();
    const connector = stubConnector({
      hasNotesForSourceTag: vi.fn().mockResolvedValue(true),
      syncCards: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise),
    });
    useConnector(harness.plugin, connector);
    useSettings(harness.plugin, { syncOnSave: true });
    vi.useFakeTimers();

    const modify = harness.vaultHandlers.get('modify');
    modify?.(harness.file('a/note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    modify?.(harness.file('b/note.md'));
    await vi.advanceTimersByTimeAsync(SYNC_ON_SAVE_DEBOUNCE_MS);
    expect(connector.syncCards).toHaveBeenCalledTimes(2);
    expect(statusBarState.attributes.title).toBe('Syncing b/note.md to Anki');

    harness.vaultHandlers.get('delete')?.(harness.file(deletedPath));
    const textAfterDelete =
      deletedPath === 'a/note.md' ? 'Panda Zap: syncing note' : 'Panda Zap: idle';
    expect(statusBarState.text).toBe(textAfterDelete);
    expect(statusBarState.attributes.title).toBe(title);

    const [deletedRun, otherRun] = deletedPath === 'a/note.md' ? [first, second] : [second, first];
    deletedRun.resolve({ cards: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(statusBarState.text).toBe(textAfterDelete);
    expect(statusBarState.attributes.title).toBe(title);

    otherRun.resolve({ cards: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(statusBarState.text).toBe('Panda Zap: idle');
  });

  it('refuses media cleanup while a sync is in flight', async () => {
    const harness = await createHarness();
    const mediaProbe = vi.fn();
    const connector = stubConnector({
      getPluginMediaFiles: mediaProbe,
      getReferencedMediaFiles: vi.fn(),
    });
    useConnector(harness.plugin, connector);
    (harness.plugin as unknown as { syncInFlight: Set<string> }).syncInFlight.add('note.md');

    await harness.plugin.cleanUpOrphanedMedia();

    expect(notices).toContain('Wait for the running sync to finish before cleaning up media');
    expect(mediaProbe).not.toHaveBeenCalled();
  });

  it('invalidates the per-path card cache after a manual sync', async () => {
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = stubConnector();
    useConnector(harness.plugin, connector);
    const cache = (harness.plugin as unknown as { noteHasCardsCache: Map<string, boolean> })
      .noteHasCardsCache;
    cache.set('note.md', false);

    await harness.plugin.syncCardsToAnki(
      false,
      createSyncContext([{ question: 'Q', answer: 'A' }], 'note.md', 'Q: Q\nA: A')
    );

    expect(cache.has('note.md')).toBe(false);
  });

  it('accepts notes carrying only the trusted legacy source tag', async () => {
    const settings: PandaZapSettings = { ...DEFAULT_SETTINGS, useNoteBased: true };
    const harness = await createHarness({ 'note.md': 'Q: Q\nA: A' });
    const connector = new AnkiConnector(settings, harness.plugin.app);
    const legacyTag = legacySourceTag('note.md');
    installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 1,
          front: 'Q',
          back: 'A',
          tags: ['panda-zap', legacyTag],
          cards: [10],
        },
      ],
      cards: [{ cardId: 10, note: 1, deckName: 'note' }],
    });

    await expect(connector.hasNotesForSourceTag('note.md', 'Q: Q\nA: A')).resolves.toBe(true);
  });
});
