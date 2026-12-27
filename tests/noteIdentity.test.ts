import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requestUrl, notices, saveData, loadData, registerEvent } = vi.hoisted(() => ({
  requestUrl: vi.fn(),
  notices: [] as string[],
  saveData: vi.fn(),
  loadData: vi.fn(),
  registerEvent: vi.fn(),
}));

vi.mock('obsidian', () => ({
  Plugin: class {
    app: unknown;
    manifest: unknown;
    constructor(app: unknown, manifest: unknown) {
      this.app = app;
      this.manifest = manifest;
    }
    loadData = loadData;
    saveData = saveData;
    addRibbonIcon(): void {
      // no-op
    }
    addCommand(): void {
      // no-op
    }
    addSettingTab(): void {
      // no-op
    }
    registerMarkdownPostProcessor(): void {
      // no-op
    }
    registerEvent(eventRef: unknown): void {
      registerEvent(eventRef);
    }
    addStatusBarItem() {
      return {
        setText() {
          return undefined;
        },
        setAttribute() {
          return undefined;
        },
        addClass() {
          return undefined;
        },
      };
    }
  },
  MarkdownView: class {},
  TFile: class {
    path: string;
    extension: string;
    constructor(path = '') {
      this.path = path;
      this.extension = path.split('.').pop() ?? '';
    }
  },
  Notice: class {
    constructor(message: string) {
      notices.push(message);
    }
  },
  requestUrl,
}));

vi.mock('../src/dialogs/SyncModal', () => ({ SyncModal: class {} }));
vi.mock('../src/dialogs/SettingsTab', () => ({ PandaZapSettingTab: class {} }));
vi.mock('../src/dialogs/ConfirmModal', () => ({
  ConfirmModal: class {
    confirm(): Promise<boolean> {
      return Promise.resolve(true);
    }
  },
}));

import PandaZapPlugin from '../src/main';
import { TFile } from 'obsidian';
import { AnkiConnector } from '../src/sync/AnkiConnector';
import { pluginNoteQuery } from '../src/sync/ankiSearch';
import { legacySourceTag, sourceTag } from '../src/sync/sourceTags';
import { DEFAULT_SETTINGS, createSyncContext } from '../src/sync/types';
import { installFakeAnki, type FakeAnkiState } from './fakeAnki';

type RenameHandler = (file: unknown, oldPath: string) => unknown;

/** The test mock's TFile takes the path; the Obsidian type does not. */
function newFile(path: string): TFile {
  return new (TFile as unknown as new (path: string) => TFile)(path);
}

interface Harness {
  app: Record<string, unknown>;
  files: Map<string, { content: string; file: unknown }>;
  renameHandlers: RenameHandler[];
  deleteHandlers: Array<(file: unknown) => unknown>;
  /** Set to make the next vault reads fail, like a locked or vanished file. */
  state: { readError: Error | null };
}

function createHarness(notes: Record<string, string> = {}): Harness {
  const files = new Map<string, { content: string; file: unknown }>();
  for (const [path, content] of Object.entries(notes)) {
    files.set(path, { content, file: newFile(path) });
  }
  const renameHandlers: RenameHandler[] = [];
  const deleteHandlers: Array<(file: unknown) => unknown> = [];
  const state: { readError: Error | null } = { readError: null };
  const app = {
    vault: {
      on(event: string, handler: RenameHandler) {
        if (event === 'rename') renameHandlers.push(handler);
        if (event === 'delete') deleteHandlers.push((file) => handler(file, ''));
        return {};
      },
      getAbstractFileByPath(path: string) {
        return files.get(path)?.file ?? null;
      },
      async read(file: unknown) {
        if (state.readError) throw state.readError;
        for (const entry of files.values()) if (entry.file === file) return entry.content;
        return '';
      },
      getMarkdownFiles() {
        return [...files.values()].map((entry) => entry.file);
      },
    },
    workspace: {
      on() {
        return {};
      },
    },
    metadataCache: {},
  };
  return { app, files, renameHandlers, deleteHandlers, state };
}

async function loadPlugin(harness: Harness): Promise<PandaZapPlugin> {
  const plugin = new PandaZapPlugin(harness.app as never, {} as never);
  await plugin.onload();
  // The load-time flush is fire and forget; chaining a second flush behind it
  // makes the test wait for the first to finish.
  await plugin.flushPendingTagMigrations();
  return plugin;
}

async function renameTo(
  harness: Harness,
  plugin: PandaZapPlugin,
  fromPath: string,
  toPath: string,
  content = ''
): Promise<void> {
  harness.files.delete(fromPath);
  harness.files.set(toPath, { content, file: newFile(toPath) });
  const file = harness.files.get(toPath)?.file;
  for (const handler of harness.renameHandlers) handler(file, fromPath);
  // The event handler starts its own flush; chaining a second flush behind it
  // waits for the first one to settle.
  await plugin.flushPendingTagMigrations();
}

function connectorOf(plugin: PandaZapPlugin): AnkiConnector {
  return (plugin as unknown as { ankiConnector: AnkiConnector }).ankiConnector;
}

function addAnkiNote(
  state: FakeAnkiState,
  noteId: number,
  tags: string[],
  deckName: string,
  front = 'Q'
): void {
  const cardId = noteId;
  state.notes.push({ noteId, front, back: 'A', tags, cards: [cardId] });
  state.cards.push({ cardId, note: cardId, deckName });
}

let anki: FakeAnkiState;

beforeEach(() => {
  notices.length = 0;
  requestUrl.mockReset();
  registerEvent.mockReset();
  saveData.mockReset();
  saveData.mockResolvedValue(undefined);
  loadData.mockReset();
  loadData.mockImplementation(async () => ({ ...DEFAULT_SETTINGS }));
  anki = installFakeAnki(requestUrl);
});

describe('note rename migration', () => {
  it('moves the source tag to the new path and keeps the other tags', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    const newTag = sourceTag('folder/renamed.md');
    addAnkiNote(anki, 11, ['panda-zap', 'obsidian', oldTag, 'keep-me'], 'Default');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(anki.notes[0].tags).not.toContain(oldTag);
    expect(anki.notes[0].tags).toContain(newTag);
    expect(anki.notes[0].tags).toContain('keep-me');
    expect(anki.notes[0].tags).toContain('obsidian');
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(saveData).toHaveBeenLastCalledWith(
      expect.objectContaining({ pendingTagMigrations: [] })
    );
  });

  it('moves the cards to the deck of the new path after a folder move', async () => {
    loadData.mockImplementation(async () => ({ ...DEFAULT_SETTINGS, useNoteBased: true }));
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'folder::note');

    await renameTo(harness, plugin, 'folder/note.md', 'other/renamed.md', 'Q: Q\nA: A');

    const deckMove = anki.requests.find((request) => request.action === 'changeDeck');
    expect(deckMove?.params).toEqual({ cards: [11], deck: 'other::renamed' });
    expect(anki.cards[0].deckName).toBe('other::renamed');
  });

  it('leaves the deck alone for a rename within the same folder and deck', async () => {
    loadData.mockImplementation(async () => ({ ...DEFAULT_SETTINGS, useNoteBased: false }));
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'Default');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(anki.requests.map((request) => request.action)).not.toContain('changeDeck');
  });

  it('drops the queue entry when no Anki note carries the old tag', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteTags');
    expect(notices).toEqual([]);
  });

  it('keeps an unmigrated rename queued and blocks the next sync', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'Default');
    anki.failActions.add('findNotes');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(plugin.settings.pendingTagMigrations).toEqual([
      { fromPath: 'folder/note.md', toPath: 'folder/renamed.md' },
    ]);
    expect(saveData).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingTagMigrations: [{ fromPath: 'folder/note.md', toPath: 'folder/renamed.md' }],
      })
    );

    const syncCards = vi.spyOn(connectorOf(plugin), 'syncCards');
    await expect(
      plugin.syncCardsToAnki(
        false,
        createSyncContext([{ question: 'Q', answer: 'A' }], 'folder/renamed.md', '')
      )
    ).rejects.toThrow('renamed note "folder/renamed.md"');

    expect(syncCards).not.toHaveBeenCalled();
    expect(notices).toContain(
      'Could not update Anki for renamed note "folder/renamed.md". Connect to Anki and retry the sync.'
    );
    expect(plugin.settings.pendingTagMigrations).toHaveLength(1);
  });

  it('flushes a queue persisted from a previous session on load', async () => {
    loadData.mockImplementation(async () => ({
      ...DEFAULT_SETTINGS,
      useNoteBased: true,
      pendingTagMigrations: [{ fromPath: 'folder/note.md', toPath: 'other/renamed.md' }],
    }));
    const harness = createHarness({ 'other/renamed.md': 'Q: Q\nA: A' });
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'folder::note');

    const plugin = await loadPlugin(harness);

    expect(anki.notes[0].tags).not.toContain(oldTag);
    expect(anki.notes[0].tags).toContain(sourceTag('other/renamed.md'));
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(anki.cards[0].deckName).toBe('other::renamed');
  });

  it('ignores renames of files that are not Markdown notes', async () => {
    const harness = createHarness({ 'notes.txt': 'plain' });
    await loadPlugin(harness);

    expect(harness.renameHandlers).toHaveLength(1);
    // rename, file-menu, sync-on-save and delete listeners.
    expect(registerEvent).toHaveBeenCalledTimes(4);
    await harness.renameHandlers[0](newFile('renamed.txt'), 'notes.txt');

    expect(notices).toEqual([]);
    expect(requestUrl).not.toHaveBeenCalled();
  });

  it('follows a rename chain and ends with a single source tag', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const firstTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', firstTag], 'Default');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/step.md', 'Q: Q\nA: A');
    await renameTo(harness, plugin, 'folder/step.md', 'folder/final.md', 'Q: Q\nA: A');

    const tags = anki.notes[0].tags;
    expect(tags).toContain(sourceTag('folder/final.md'));
    expect(tags).not.toContain(firstTag);
    expect(tags.filter((tag) => tag.startsWith('source:'))).toHaveLength(1);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
  });

  it('never migrates the same rename twice', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    addAnkiNote(anki, 11, ['panda-zap', sourceTag('folder/note.md')], 'Default');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');
    const tagsAfterFirstRun = [...anki.notes[0].tags];
    const writesAfterFirstRun = anki.requests.filter(
      (request) => request.action === 'updateNoteTags'
    ).length;

    await plugin.flushPendingTagMigrations();

    expect(anki.notes[0].tags).toEqual(tagsAfterFirstRun);
    expect(anki.requests.filter((request) => request.action === 'updateNoteTags')).toHaveLength(
      writesAfterFirstRun
    );
  });

  it('keeps a Deck:: override deck for a renamed note', async () => {
    const harness = createHarness({ 'folder/note.md': 'Deck::Spanish\n\nQ: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'Spanish');

    await renameTo(
      harness,
      plugin,
      'folder/note.md',
      'folder/renamed.md',
      'Deck::Spanish\n\nQ: Q\nA: A'
    );

    expect(anki.notes[0].tags).toContain(sourceTag('folder/renamed.md'));
    expect(anki.requests.map((request) => request.action)).not.toContain('changeDeck');
    expect(anki.cards[0].deckName).toBe('Spanish');
  });

  it('does not pull back a card the user moved to another deck', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    addAnkiNote(anki, 11, ['panda-zap', sourceTag('folder/note.md')], 'Custom');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(anki.requests.map((request) => request.action)).not.toContain('changeDeck');
    expect(anki.cards[0].deckName).toBe('Custom');
    expect(anki.notes[0].tags).toContain(sourceTag('folder/renamed.md'));
  });

  it('migrates a note that only carries the legacy source tag', async () => {
    const harness = createHarness({ 'note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const legacyOldTag = legacySourceTag('note.md');
    addAnkiNote(anki, 11, ['panda-zap', legacyOldTag], 'note');

    await renameTo(harness, plugin, 'note.md', 'renamed.md', 'Q: Q\nA: A');

    expect(anki.notes[0].tags).not.toContain(legacyOldTag);
    expect(anki.notes[0].tags).toContain(sourceTag('renamed.md'));
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    const write = anki.requests.find((request) => request.action === 'updateNoteTags');
    expect(write?.params?.note).toBe(11);
    expect(typeof write?.params?.note).toBe('number');
  });

  it('does not trust a truncated legacy tag when a Deck:: override is set', async () => {
    const deepFolder = `deep/${'a'.repeat(80)}`;
    const xPath = `${deepFolder}/x.md`;
    const content = 'Deck::Shared\n\nQ: X question\nA: X answer';
    const harness = createHarness({ [xPath]: content });
    const plugin = await loadPlugin(harness);
    const legacyOldTag = legacySourceTag(xPath);
    addAnkiNote(anki, 11, ['panda-zap', legacyOldTag], 'Shared', 'X question');

    await renameTo(harness, plugin, xPath, 'z.md', content);

    // A normal sync would not trust the truncated legacy tag with an override.
    expect(anki.notes[0].tags).toEqual(['panda-zap', legacyOldTag]);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteTags');
  });

  it('leaves a sibling holding its own hashed tag untouched', async () => {
    const deepFolder = `deep/${'c'.repeat(80)}`;
    const xPath = `${deepFolder}/x.md`;
    const yPath = `${deepFolder}/y.md`;
    const xContent = 'Q: X question\nA: X answer';
    const harness = createHarness({ [xPath]: xContent, [yPath]: 'Q: Y question\nA: Y answer' });
    const plugin = await loadPlugin(harness);
    const legacyOldTag = legacySourceTag(xPath);
    expect(legacySourceTag(yPath)).toBe(legacyOldTag);
    // The sibling's note sits in the old deck and its Front happens to match,
    // but its own hashed tag proves it belongs to another note.
    const siblingHashedTag = sourceTag(yPath);
    addAnkiNote(
      anki,
      11,
      ['panda-zap', sourceTag(xPath), legacyOldTag],
      `${deepFolder}::x`,
      'X question'
    );
    addAnkiNote(
      anki,
      12,
      ['panda-zap', siblingHashedTag, legacyOldTag],
      `${deepFolder}::x`,
      'X question'
    );

    await renameTo(harness, plugin, xPath, 'z.md', xContent);

    const ownNote = anki.notes.find((note) => note.noteId === 11);
    const siblingNote = anki.notes.find((note) => note.noteId === 12);
    expect(ownNote?.tags).toContain(sourceTag('z.md'));
    expect(ownNote?.tags).not.toContain(legacyOldTag);
    expect(siblingNote?.tags).toEqual(['panda-zap', siblingHashedTag, legacyOldTag]);
    expect(siblingNote?.tags).not.toContain(sourceTag('z.md'));
    expect(notices).toEqual([]);

    const analysis = await connectorOf(plugin).analyzeSyncOperation([], 'z.md', '');
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([11]);
  });

  it('does not migrate a legacy-only card if a vault sibling has the same source tag', async () => {
    const content = 'Deck:: Shared\nQ: Same question\nA: Answer';
    const fromPath = 'a b.md';
    const sibling = 'a_b.md';
    const harness = createHarness({ [fromPath]: content, [sibling]: content });
    const plugin = await loadPlugin(harness);
    const tag = legacySourceTag(fromPath);
    addAnkiNote(anki, 11, ['panda-zap', tag], 'Shared', 'Same question');
    addAnkiNote(anki, 12, ['panda-zap', tag], 'Shared', 'Removed question');

    await renameTo(harness, plugin, fromPath, 'renamed.md', content);

    expect(anki.notes[0]?.tags).toEqual(['panda-zap', tag]);
    expect(notices.join('\n')).toContain('Older Anki cards');
    expect(saveData).toHaveBeenLastCalledWith(
      expect.objectContaining({ unresolvedLegacyTags: [tag] })
    );

    loadData.mockResolvedValueOnce(saveData.mock.lastCall?.[0]);
    const reloaded = await loadPlugin(harness);
    const analysis = await reloaded.analyzeSyncOperation(
      createSyncContext([{ question: 'Same question', answer: 'New answer' }], sibling, content)
    );
    expect(analysis.cardsToUpdate).toEqual([]);
    expect(analysis.cardsToDelete).toEqual([]);
  });

  it('does not duplicate an unresolved legacy tag when a migration retries', async () => {
    const content = 'Deck:: Shared\nQ: Same question\nA: Answer';
    const fromPath = 'a b.md';
    const sibling = 'a_b.md';
    const tag = legacySourceTag(fromPath).toLowerCase();
    loadData.mockImplementation(async () => ({
      ...DEFAULT_SETTINGS,
      unresolvedLegacyTags: [tag],
    }));
    const harness = createHarness({ [fromPath]: content, [sibling]: content });
    const plugin = await loadPlugin(harness);
    addAnkiNote(anki, 11, ['panda-zap', tag], 'Shared', 'Same question');

    await renameTo(harness, plugin, fromPath, 'renamed.md', content);

    expect(plugin.settings.unresolvedLegacyTags).toEqual([tag]);
    expect(saveData).toHaveBeenLastCalledWith(
      expect.objectContaining({ unresolvedLegacyTags: [tag] })
    );
    expect(notices.join('\n')).toContain('Older Anki cards');
  });

  it('does not retag a legacy sibling that shares the Front of the renamed note', async () => {
    const deepFolder = `deep/${'d'.repeat(80)}`;
    const xPath = `${deepFolder}/x.md`;
    const xContent = 'Q: X question\nA: X answer';
    const harness = createHarness({ [xPath]: xContent });
    const plugin = await loadPlugin(harness);
    const legacyOldTag = legacySourceTag(xPath);
    const hashedOldTag = sourceTag(xPath);
    const oldDeck = `${deepFolder}::x`;
    // The note's own note holds both tags; the sibling is legacy-only and asks
    // the same question, so ownership is genuinely ambiguous.
    addAnkiNote(anki, 11, ['panda-zap', hashedOldTag, legacyOldTag], oldDeck, 'X question');
    addAnkiNote(anki, 12, ['panda-zap', legacyOldTag], oldDeck, 'X question');

    await renameTo(harness, plugin, xPath, 'z.md', xContent);

    const ownNote = anki.notes.find((note) => note.noteId === 11);
    const siblingNote = anki.notes.find((note) => note.noteId === 12);
    expect(ownNote?.tags).toContain(sourceTag('z.md'));
    expect(ownNote?.tags).not.toContain(legacyOldTag);
    expect(ownNote?.tags).not.toContain(hashedOldTag);
    expect(siblingNote?.tags).toEqual(['panda-zap', legacyOldTag]);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);

    const analysis = await connectorOf(plugin).analyzeSyncOperation([], 'z.md', '');
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([11]);
  });

  it('migrates the hashed notes and warns when legacy cards stay unresolved', async () => {
    const deepFolder = `deep/${'e'.repeat(80)}`;
    const xPath = `${deepFolder}/x.md`;
    const xContent = 'Q: New question\nA: New answer';
    const harness = createHarness({ [xPath]: xContent });
    const plugin = await loadPlugin(harness);
    const legacyOldTag = legacySourceTag(xPath);
    addAnkiNote(
      anki,
      11,
      ['panda-zap', sourceTag(xPath), legacyOldTag],
      `${deepFolder}::x`,
      'New question'
    );
    addAnkiNote(anki, 12, ['panda-zap', legacyOldTag], `${deepFolder}::x`, 'Old question');

    await renameTo(harness, plugin, xPath, 'z.md', xContent);

    expect(anki.notes[0].tags).toContain(sourceTag('z.md'));
    expect(anki.notes[0].tags).not.toContain(legacyOldTag);
    expect(anki.notes[1].tags).toEqual(['panda-zap', legacyOldTag]);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(notices).toContain(
      'Older Anki cards of renamed note "z.md" could not be identified and may remain in Anki as orphans.'
    );

    // The note is no longer blocked: its own cards are migrated.
    const syncCards = vi.spyOn(connectorOf(plugin), 'syncCards').mockResolvedValue({ cards: [] });
    await plugin.syncCardsToAnki(false, createSyncContext([], 'z.md', ''));
    expect(syncCards).toHaveBeenCalledTimes(1);
  });

  it('keeps the entry when the renamed note cannot be read', async () => {
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    harness.state.readError = new Error('read failed');

    await renameTo(harness, plugin, 'folder/note.md', 'folder/renamed.md', 'Q: Q\nA: A');

    expect(plugin.settings.pendingTagMigrations).toEqual([
      { fromPath: 'folder/note.md', toPath: 'folder/renamed.md' },
    ]);

    const syncCards = vi.spyOn(connectorOf(plugin), 'syncCards').mockResolvedValue({ cards: [] });
    await expect(
      plugin.syncCardsToAnki(false, createSyncContext([], 'folder/renamed.md', ''))
    ).rejects.toThrow('Could not update Anki for renamed note');
    await plugin.syncCardsToAnki(false, createSyncContext([], 'other.md', ''));
    expect(syncCards).toHaveBeenCalledTimes(1);

    harness.state.readError = null;
    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
  });

  it('keeps the rename queued when the deck moved but the tag write failed', async () => {
    loadData.mockImplementation(async () => ({ ...DEFAULT_SETTINGS, useNoteBased: true }));
    const harness = createHarness({ 'folder/note.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const oldTag = sourceTag('folder/note.md');
    addAnkiNote(anki, 11, ['panda-zap', oldTag], 'folder::note');
    anki.failActions.add('updateNoteTags');

    await renameTo(harness, plugin, 'folder/note.md', 'other/renamed.md', 'Q: Q\nA: A');

    // The deck move is already done, so the retry must keep the old tag or the
    // note would be lost for the next sync.
    expect(anki.cards[0].deckName).toBe('other::renamed');
    expect(anki.notes[0].tags).toEqual(['panda-zap', oldTag]);
    expect(plugin.settings.pendingTagMigrations).toEqual([
      { fromPath: 'folder/note.md', toPath: 'other/renamed.md' },
    ]);
    expect(saveData).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pendingTagMigrations: [{ fromPath: 'folder/note.md', toPath: 'other/renamed.md' }],
      })
    );

    // The queued entry still blocks a sync of the renamed note.
    const syncCards = vi.spyOn(connectorOf(plugin), 'syncCards');
    await expect(
      plugin.syncCardsToAnki(false, createSyncContext([], 'other/renamed.md', ''))
    ).rejects.toThrow('renamed note "other/renamed.md"');
    expect(syncCards).not.toHaveBeenCalled();
  });

  it('reloads the verified legacy IDs and retags the original note after a partial move', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const content = 'Q: Q\nA: A';
    const harness = createHarness({ [migration.toPath]: content });
    const plugin = await loadPlugin(harness);
    plugin.settings.pendingTagMigrations = [migration];
    const legacyTag = legacySourceTag(migration.fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacyTag, 'keep-me'], 'folder::note');
    anki.failActions.add('updateNoteTags');

    expect(await plugin.flushPendingTagMigrations()).toMatchObject([
      { ...migration, legacyCheckpoint: { notes: [{ noteId: 11, cardIds: [11] }] } },
    ]);
    expect(anki.cards[0].deckName).toBe('other::renamed');
    expect(anki.notes[0].tags).toContain(legacyTag);
    const saved: unknown = saveData.mock.lastCall?.[0];
    expect(saved).toMatchObject({
      pendingTagMigrations: [
        { ...migration, legacyCheckpoint: { notes: [{ noteId: 11, cardIds: [11] }] } },
      ],
    });
    expect(saveData.mock.invocationCallOrder[0]).toBeLessThan(
      requestUrl.mock.invocationCallOrder[
        anki.requests.findIndex((request) => request.action === 'changeDeck')
      ]
    );

    anki.failActions.clear();
    addAnkiNote(anki, 12, ['panda-zap', legacyTag], 'other::renamed');
    anki.requests.length = 0;
    loadData.mockResolvedValue(JSON.parse(JSON.stringify(saved)));
    const reloaded = await loadPlugin(harness);

    expect(
      anki.requests.filter((request) => request.action === 'notesInfo').map(({ params }) => params)
    ).toEqual([{ notes: [11] }]);
    expect(anki.requests.map((request) => request.action)).not.toContain('changeDeck');
    expect(anki.notes[0].tags).toEqual(['panda-zap', 'keep-me', sourceTag(migration.toPath)]);
    expect(anki.notes[1].tags).toEqual(['panda-zap', legacyTag]);
    expect(reloaded.settings.pendingTagMigrations).toEqual([]);
  });

  it('leaves checkpointed legacy cards alone when a colliding vault path appears', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const content = 'Q: Q\nA: A';
    const harness = createHarness({ [migration.toPath]: content });
    const plugin = await loadPlugin(harness);
    plugin.settings.pendingTagMigrations = [migration];
    const legacyTag = legacySourceTag(migration.fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacyTag], 'folder::note');
    anki.failActions.add('updateNoteTags');
    expect(await plugin.flushPendingTagMigrations()).toMatchObject([
      { ...migration, legacyCheckpoint: { notes: [{ noteId: 11 }] } },
    ]);

    const collision = 'folder_note.md';
    harness.files.set(collision, { content, file: newFile(collision) });
    anki.failActions.clear();
    anki.requests.length = 0;

    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
    expect(anki.notes[0].tags).toContain(legacyTag);
    expect(plugin.settings.unresolvedLegacyTags).toContain(legacyTag.toLowerCase());
  });

  it('persists and resumes a verified legacy note whose cards are not reported', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const content = 'Q: Q\nA: A';
    const harness = createHarness({ [migration.toPath]: content });
    const plugin = await loadPlugin(harness);
    plugin.settings.pendingTagMigrations = [migration];
    const legacyTag = legacySourceTag(migration.fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacyTag], 'folder::note');
    anki.omitNoteCards = true;
    anki.failActions.add('updateNoteTags');

    expect(await plugin.flushPendingTagMigrations()).toMatchObject([
      { ...migration, legacyCheckpoint: { notes: [{ noteId: 11, cardIds: [] }] } },
    ]);
    expect(plugin.settings.pendingTagMigrations).toMatchObject([
      { ...migration, legacyCheckpoint: { notes: [{ noteId: 11, cardIds: [] }] } },
    ]);
    expect(anki.notes[0].tags).toEqual(['panda-zap', legacyTag]);
    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    const saved: unknown = saveData.mock.lastCall?.[0];
    expect(saved).toMatchObject({
      pendingTagMigrations: [
        { ...migration, legacyCheckpoint: { notes: [{ noteId: 11, cardIds: [] }] } },
      ],
    });

    anki.failActions.clear();
    anki.requests.length = 0;
    loadData.mockResolvedValue(JSON.parse(JSON.stringify(saved)));
    const reloaded = await loadPlugin(harness);

    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    expect(anki.notes[0].tags).toEqual(['panda-zap', sourceTag(migration.toPath)]);
    expect(reloaded.settings.pendingTagMigrations).toEqual([]);
  });

  it('does not move legacy cards when saving their verified IDs fails', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
    plugin.settings.pendingTagMigrations = [migration];
    const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
    addAnkiNote(anki, 11, [...oldTags], 'folder::note');
    saveData.mockRejectedValue(new Error('disk write failed'));

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await plugin.flushPendingTagMigrations()).toEqual([migration]);
      expect(plugin.settings.pendingTagMigrations).toEqual([migration]);
    }
    expect(saveData).toHaveBeenCalledTimes(2);
    expect(anki.requests.map((request) => request.action)).not.toContain('changeDeck');
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteTags');
    expect(anki.cards[0].deckName).toBe('folder::note');
    expect(anki.notes[0].tags).toEqual(oldTags);

    saveData.mockResolvedValue(undefined);
    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(anki.cards[0].deckName).toBe('other::renamed');
    expect(anki.notes[0].tags).toContain(sourceTag(migration.toPath));
  });

  it('rechecks ownership after the checkpoint is saved and before any legacy write', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
    plugin.settings.pendingTagMigrations = [migration];
    const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
    addAnkiNote(anki, 11, [...oldTags], 'folder::note');
    const claimedTags = [...oldTags, sourceTag('sibling.md')];
    saveData.mockImplementationOnce(async () => {
      anki.notes[0].tags = [...claimedTags];
    });

    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(
      anki.requests.filter((request) => request.action === 'notesInfo').map(({ params }) => params)
    ).toEqual([{ notes: [11] }, { notes: [11] }]);
    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
    expect(anki.notes[0].tags).toEqual(claimedTags);
    expect(anki.cards[0].deckName).toBe('folder::note');
    expect(notices[0]).toContain('may remain in Anki as orphans');
  });

  it.each(['Front', 'card IDs'])(
    'does not resume a same-ID legacy note with different %s and no reported profile',
    async (difference) => {
      const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
      const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
      plugin.settings.pendingTagMigrations = [migration];
      const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
      addAnkiNote(anki, 11, [...oldTags], 'folder::note');
      anki.failActions.add('updateNoteTags');
      expect(await plugin.flushPendingTagMigrations()).toHaveLength(1);
      anki.failActions.clear();
      anki.requests.length = 0;
      anki.cards[0].deckName = 'folder::note';
      if (difference === 'Front') {
        anki.notes[0].front = 'Unrelated question';
      } else {
        anki.notes[0].cards = [12];
        anki.cards[0].cardId = 12;
      }

      expect(await plugin.flushPendingTagMigrations()).toEqual([]);
      expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
      expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
      expect(anki.notes[0].tags).toEqual(oldTags);
      expect(notices[0]).toContain('may remain in Anki as orphans');
    }
  );

  it('keeps the rename pending when an identical note is in a different reported profile', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
    plugin.settings.pendingTagMigrations = [migration];
    anki.profile = 'Original';
    const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
    addAnkiNote(anki, 11, [...oldTags], 'folder::note');
    anki.failActions.add('updateNoteTags');
    expect(await plugin.flushPendingTagMigrations()).toHaveLength(1);
    anki.failActions.clear();
    anki.requests.length = 0;
    anki.profile = 'Other';
    anki.cards[0].deckName = 'folder::note';

    expect(await plugin.flushPendingTagMigrations()).toHaveLength(1);
    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
    expect(anki.notes[0].tags).toEqual(oldTags);
  });

  it('revalidates the saved Front after the checkpoint is saved and before any write', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
    plugin.settings.pendingTagMigrations = [migration];
    const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
    addAnkiNote(anki, 11, [...oldTags], 'folder::note');
    saveData.mockImplementationOnce(async () => {
      anki.notes[0].front = 'Unrelated question';
    });

    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
    expect(anki.notes[0].tags).toEqual(oldTags);
    expect(anki.cards[0].deckName).toBe('folder::note');
    expect(notices[0]).toContain('may remain in Anki as orphans');
  });

  it('keeps the rename pending when the Anki profile changes during the checkpoint save', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const plugin = await loadPlugin(createHarness({ [migration.toPath]: 'Q: Q\nA: A' }));
    plugin.settings.pendingTagMigrations = [migration];
    anki.profile = 'Original';
    const oldTags = ['panda-zap', legacySourceTag(migration.fromPath)];
    addAnkiNote(anki, 11, [...oldTags], 'folder::note');
    saveData.mockImplementationOnce(async () => {
      anki.profile = 'Other';
    });

    expect(await plugin.flushPendingTagMigrations()).toMatchObject([
      { ...migration, legacyCheckpoint: { notes: [{ noteId: 11 }] } },
    ]);
    expect(anki.requests.map(({ action }) => action)).not.toContain('changeDeck');
    expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
    expect(anki.notes[0].tags).toEqual(oldTags);
    expect(anki.cards[0].deckName).toBe('folder::note');
    expect(plugin.settings.pendingTagMigrations).toHaveLength(1);
  });

  it('warns rather than retagging a checkpointed note now claimed by another path', async () => {
    const migration = { fromPath: 'folder/note.md', toPath: 'other/renamed.md' };
    const harness = createHarness({ [migration.toPath]: 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    plugin.settings.pendingTagMigrations = [migration];
    const legacyTag = legacySourceTag(migration.fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacyTag], 'folder::note');
    anki.failActions.add('updateNoteTags');
    await plugin.flushPendingTagMigrations();
    anki.failActions.clear();
    const claimedTags = ['panda-zap', legacyTag, sourceTag('sibling.md')];
    anki.notes[0].tags = [...claimedTags];

    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(anki.notes[0].tags).toEqual(claimedTags);
    expect(notices).toContain(
      'Older Anki cards of renamed note "other/renamed.md" could not be identified and may remain in Anki as orphans.'
    );
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
  });

  it('keeps draining other entries and blocks only the affected sync', async () => {
    const harness = createHarness({ 'a/new.md': 'Q: Q\nA: A', 'b/new.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const tagA = sourceTag('a/old.md');
    const tagB = sourceTag('b/old.md');
    addAnkiNote(anki, 11, ['panda-zap', tagA], 'Default');
    addAnkiNote(anki, 12, ['panda-zap', tagB], 'Default');
    plugin.settings.pendingTagMigrations = [
      { fromPath: 'a/old.md', toPath: 'a/new.md' },
      { fromPath: 'b/old.md', toPath: 'b/new.md' },
    ];
    anki.failFindNotes = (query) => query === pluginNoteQuery({ sourceTag: tagA });

    const failed = await plugin.flushPendingTagMigrations();

    expect(failed).toEqual([{ fromPath: 'a/old.md', toPath: 'a/new.md' }]);
    expect(anki.notes[0].tags).toContain(tagA);
    expect(anki.notes[1].tags).toContain(sourceTag('b/new.md'));
    expect(plugin.settings.pendingTagMigrations).toEqual([
      { fromPath: 'a/old.md', toPath: 'a/new.md' },
    ]);

    const syncCards = vi.spyOn(connectorOf(plugin), 'syncCards').mockResolvedValue({ cards: [] });
    await plugin.syncCardsToAnki(false, createSyncContext([], 'other.md', ''));
    expect(syncCards).toHaveBeenCalledTimes(1);

    await expect(
      plugin.syncCardsToAnki(false, createSyncContext([], 'a/new.md', ''))
    ).rejects.toThrow('renamed note "a/new.md"');
    expect(syncCards).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy cards ambiguous after one of two colliding notes is deleted', async () => {
    const path = 'a b.md';
    const sibling = 'a_b.md';
    const content = 'Deck:: Shared\nQ: Same question\nA: Updated';
    const harness = createHarness({ [path]: content, [sibling]: content });
    const plugin = await loadPlugin(harness);
    const legacy = legacySourceTag(path);
    expect(legacySourceTag(sibling)).toBe(legacy);
    addAnkiNote(anki, 11, ['panda-zap', legacy], 'Shared', 'Same question');

    const deletedFile = harness.files.get(path)?.file;
    harness.files.delete(path);
    for (const handler of harness.deleteHandlers) handler(deletedFile);

    await vi.waitFor(() =>
      expect(plugin.settings.unresolvedLegacyTags).toEqual([legacy.toLowerCase()])
    );
    expect(saveData).toHaveBeenLastCalledWith(
      expect.objectContaining({ unresolvedLegacyTags: [legacy.toLowerCase()] })
    );

    const analysis = await plugin.analyzeSyncOperation(
      createSyncContext([{ question: 'Same question', answer: 'Updated' }], sibling, content)
    );
    expect(analysis.cardsToUpdate).toEqual([]);
    expect(analysis.cardsToDelete).toEqual([]);
    const result = await connectorOf(plugin).syncCards(
      [{ question: 'Same question', answer: 'Updated' }],
      sibling,
      content
    );
    expect(result.cards[0]).toMatchObject({
      status: 'skipped-existing',
      reason: 'uncertain source ownership',
    });
    expect(anki.notes[0].tags).toEqual(['panda-zap', legacy]);
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteFields');
    expect(anki.requests.map((request) => request.action)).not.toContain('deleteNotes');
  });

  it('migrates legacy cards from an old shared deck after the override changed before rename', async () => {
    const fromPath = 'a b.md';
    const toPath = 'renamed.md';
    const oldContent = 'Deck:: Shared\n\nQ: Q\nA: A';
    const newContent = 'Q: Q\nA: A';
    const harness = createHarness({ [fromPath]: oldContent });
    const plugin = await loadPlugin(harness);
    const legacy = legacySourceTag(fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacy], 'Shared', 'Q');

    await renameTo(harness, plugin, fromPath, toPath, newContent);

    expect(anki.notes[0].tags).not.toContain(legacy);
    expect(anki.notes[0].tags).toContain(sourceTag(toPath));
    expect(notices).toEqual([]);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
    expect(plugin.settings.unresolvedLegacyTags).toEqual([]);
  });

  it('does not claim legacy cards when a broad search finds an unproven candidate', async () => {
    const fromPath = 'a b.md';
    const toPath = 'renamed.md';
    const content = 'Q: Q\nA: A';
    const harness = createHarness({ [fromPath]: content });
    const plugin = await loadPlugin(harness);
    const legacy = legacySourceTag(fromPath);
    addAnkiNote(anki, 11, ['panda-zap', legacy], 'Shared', 'Other question');
    addAnkiNote(anki, 12, ['panda-zap', legacy], 'Old', 'Q');

    await renameTo(harness, plugin, fromPath, toPath, content);

    expect(anki.notes[0].tags).toEqual(['panda-zap', legacy]);
    expect(anki.notes[1].tags).toEqual(['panda-zap', legacy]);
    expect(notices).toContain(
      'Older Anki cards of renamed note "renamed.md" could not be identified and may remain in Anki as orphans.'
    );
    expect(plugin.settings.unresolvedLegacyTags).toEqual([legacy.toLowerCase()]);
  });

  it('keeps a chained rename while the rename it depends on is pending', async () => {
    const harness = createHarness({ 'a/step.md': 'Q: Q\nA: A', 'a/final.md': 'Q: Q\nA: A' });
    const plugin = await loadPlugin(harness);
    const tagA = sourceTag('a/start.md');
    addAnkiNote(anki, 11, ['panda-zap', tagA], 'Default');
    plugin.settings.pendingTagMigrations = [
      { fromPath: 'a/start.md', toPath: 'a/step.md' },
      { fromPath: 'a/step.md', toPath: 'a/final.md' },
    ];
    anki.failFindNotes = (query) => query === pluginNoteQuery({ sourceTag: tagA });

    const failed = await plugin.flushPendingTagMigrations();

    expect(failed).toEqual([
      { fromPath: 'a/start.md', toPath: 'a/step.md' },
      { fromPath: 'a/step.md', toPath: 'a/final.md' },
    ]);
    expect(plugin.settings.pendingTagMigrations).toHaveLength(2);
    expect(anki.notes[0].tags).toContain(tagA);

    // Once the first rename can run, the chained entry drains behind it.
    anki.failFindNotes = undefined;
    expect(await plugin.flushPendingTagMigrations()).toEqual([]);
    expect(anki.notes[0].tags).toContain(sourceTag('a/final.md'));
    expect(anki.notes[0].tags.filter((tag) => tag.startsWith('source:'))).toHaveLength(1);
    expect(plugin.settings.pendingTagMigrations).toEqual([]);
  });
});
