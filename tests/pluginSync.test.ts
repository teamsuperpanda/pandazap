import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requestUrl, notices, openSyncModal } = vi.hoisted(() => ({
  requestUrl: vi.fn(),
  notices: [] as string[],
  openSyncModal: vi.fn(),
}));

vi.mock('obsidian', () => ({
  Plugin: class {},
  MarkdownView: class {},
  TFile: class {},
  Modal: class {},
  setIcon: () => undefined,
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

import PandaZapPlugin from '../src/main';
import { SyncModal } from '../src/dialogs/SyncModal';
import { SyncModalController } from '../src/dialogs/SyncModalController';
import { AnkiConnector } from '../src/sync/AnkiConnector';
import { legacySourceTag, sourceTag } from '../src/sync/sourceTags';
import { stableHash } from '../src/sync/hashUtils';
import { SYNC_HASH_TAG_PREFIX } from '../src/constants';
import {
  DEFAULT_SETTINGS,
  createBatchSyncContext,
  createSyncContext,
  describeSyncResultNotice,
  type PandaZapSettings,
  type SyncRunOptions,
} from '../src/sync/types';
import { TFile } from 'obsidian';
import { installFakeAnki } from './fakeAnki';
import { deletionCandidate as deletion } from './deletionCandidate';

function connectorStub() {
  return {
    updateSettings: vi.fn(),
    testConnection: vi.fn().mockResolvedValue({ status: 'ok', version: 6 }),
    syncCards: vi.fn().mockResolvedValue({ cards: [] }),
    invalidateCache: vi.fn(),
  };
}

function createPlugin(
  connector: ReturnType<typeof connectorStub>,
  notes: Record<string, string> = {},
  unreadablePaths: readonly string[] = []
): PandaZapPlugin {
  const plugin = Object.create(PandaZapPlugin.prototype) as PandaZapPlugin;
  const files = new Map(
    Object.entries(notes).map(([path, content]) => [path, { content, file: new TFile() }])
  );
  const unreadable = new Set(unreadablePaths);
  const internals = plugin as unknown as {
    settings: PandaZapSettings;
    ankiConnector: ReturnType<typeof connectorStub>;
    tagMigrationQueue: Promise<void>;
    noteHasCardsCache: Map<string, boolean>;
    app: {
      vault: {
        getAbstractFileByPath: (path: string) => unknown;
        read: (file: TFile) => Promise<string>;
      };
    };
  };
  internals.settings = DEFAULT_SETTINGS;
  internals.ankiConnector = connector;
  internals.tagMigrationQueue = Promise.resolve();
  internals.noteHasCardsCache = new Map();
  internals.app = {
    vault: {
      getAbstractFileByPath: (path: string) => files.get(path)?.file ?? null,
      read: async (file: TFile) => {
        for (const [path, entry] of files) {
          if (entry.file !== file) continue;
          if (unreadable.has(path)) throw new Error(`could not read ${path}`);
          return entry.content;
        }
        return '';
      },
    },
  };
  return plugin;
}

describe('plugin sync cache invalidation', () => {
  it('invalidates once after a batch sync, not once per note', async () => {
    const connector = connectorStub();
    const plugin = createPlugin(connector);
    const bContext = createBatchSyncContext(
      new Map([
        ['one.md', createSyncContext([{ question: 'Q', answer: 'A' }], 'one.md')],
        ['two.md', createSyncContext([{ question: 'Q', answer: 'A' }], 'two.md')],
        ['three.md', createSyncContext([{ question: 'Q', answer: 'A' }], 'three.md')],
      ])
    );

    await plugin.syncBatchCards(bContext);

    expect(connector.syncCards).toHaveBeenCalledTimes(3);
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });

  it('invalidates after a batch sync that throws', async () => {
    const connector = connectorStub();
    connector.syncCards.mockRejectedValueOnce(new Error('batch failed'));
    const plugin = createPlugin(connector);
    const bContext = createBatchSyncContext(
      new Map([['one.md', createSyncContext([{ question: 'Q', answer: 'A' }], 'one.md')]])
    );

    await expect(plugin.syncBatchCards(bContext)).rejects.toThrow('batch failed');
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });

  it('invalidates once after a single-note sync', async () => {
    const connector = connectorStub();
    const plugin = createPlugin(connector);

    await plugin.syncCardsToAnki(
      false,
      createSyncContext([{ question: 'Q', answer: 'A' }], 'mine.md')
    );

    expect(connector.syncCards).toHaveBeenCalledTimes(1);
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });

  it('invalidates after a single-note sync that throws', async () => {
    const connector = connectorStub();
    connector.syncCards.mockRejectedValueOnce(new Error('sync failed'));
    const plugin = createPlugin(connector);

    await expect(
      plugin.syncCardsToAnki(false, createSyncContext([{ question: 'Q', answer: 'A' }], 'mine.md'))
    ).rejects.toThrow('sync failed');
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });
});

describe('batch sync of an emptied note', () => {
  it('sends the empty card list and its confirmed deletion snapshots to the connector', async () => {
    const connector = connectorStub();
    const plugin = createPlugin(connector);
    const bContext = createBatchSyncContext(
      new Map([['one.md', createSyncContext([], 'one.md', '')]])
    );

    const confirmed = [deletion(11, 'one.md')];
    await plugin.syncBatchCards(bContext, true, new Map([['one.md', confirmed]]));

    expect(connector.syncCards).toHaveBeenCalledWith(
      [],
      'one.md',
      '',
      true,
      confirmed,
      true,
      undefined
    );
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });

  it('sends an empty list for a note that has no confirmed deletions', async () => {
    const connector = connectorStub();
    const plugin = createPlugin(connector);
    const bContext = createBatchSyncContext(
      new Map([
        ['one.md', createSyncContext([], 'one.md', '')],
        ['two.md', createSyncContext([], 'two.md', '')],
      ])
    );

    const confirmed = [deletion(22, 'two.md')];
    await plugin.syncBatchCards(bContext, true, new Map([['two.md', confirmed]]));

    expect(connector.syncCards).toHaveBeenNthCalledWith(
      1,
      [],
      'one.md',
      '',
      true,
      [],
      true,
      undefined
    );
    expect(connector.syncCards).toHaveBeenNthCalledWith(
      2,
      [],
      'two.md',
      '',
      true,
      confirmed,
      true,
      undefined
    );
  });

  it('does not delete notes that were not confirmed in the batch', async () => {
    requestUrl.mockReset();
    const connector = new AnkiConnector({ ...DEFAULT_SETTINGS, useNoteBased: false }, {} as never);
    const noteTag = sourceTag('one.md');
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = JSON.parse(options.body) as { action: string };
      if (request.action === 'version') return { status: 200, json: { result: 6, error: null } };
      // Anything else would mean the connector re-analysed an unconfirmed note.
      if (request.action === 'findNotes')
        return { status: 200, json: { result: [11], error: null } };
      if (request.action === 'notesInfo') {
        return {
          status: 200,
          json: {
            result: [
              {
                noteId: 11,
                fields: { Front: { value: 'Stale' }, Back: { value: 'answer' } },
                tags: [noteTag],
              },
            ],
            error: null,
          },
        };
      }
      if (request.action === 'deleteNotes') {
        return { status: 200, json: { result: null, error: null } };
      }
      throw new Error(`Unexpected action: ${request.action}`);
    });
    const plugin = createPlugin(connectorStub());
    (plugin as unknown as { ankiConnector: AnkiConnector }).ankiConnector = connector;
    const bContext = createBatchSyncContext(
      new Map([['one.md', createSyncContext([], 'one.md', '')]])
    );

    // The map only confirms deletions for another note.
    await plugin.syncBatchCards(
      bContext,
      true,
      new Map([['other.md', [deletion(99, 'other.md')]]])
    );

    const actions = requestUrl.mock.calls.map(
      (call) => (JSON.parse((call[0] as { body: string }).body) as { action: string }).action
    );
    expect(actions).toEqual(['version']);
    expect(actions).not.toContain('deleteNotes');
  });
});

describe('batch capture of empty notes', () => {
  const notes = { 'empty.md': '# Nothing to sync', 'cards.md': 'Q: Q\nA: A' };

  it('keeps a selected note that has no cards so it can clean up', async () => {
    const plugin = createPlugin(connectorStub(), notes);

    const bContext = await plugin.captureBatchSyncContext(['empty.md', 'cards.md']);

    expect([...bContext.contexts.keys()]).toEqual(['empty.md', 'cards.md']);
    expect(bContext.contexts.get('empty.md')?.cards).toEqual([]);
    expect(bContext.totalCards).toBe(1);
  });

  it('skips a note with no cards for sync-all', async () => {
    const plugin = createPlugin(connectorStub(), notes);

    const bContext = await plugin.captureBatchSyncContext(['empty.md', 'cards.md'], false);

    expect([...bContext.contexts.keys()]).toEqual(['cards.md']);
    expect(bContext.totalCards).toBe(1);
  });
});

describe('sync dialog single instance', () => {
  beforeEach(() => {
    notices.length = 0;
    openSyncModal.mockReset();
  });

  it('reuses the open dialog instead of opening a second one', () => {
    const plugin = createPlugin(connectorStub());
    const open = vi.fn();
    plugin.showSyncModal({ open } as unknown as SyncModal);

    plugin.openSyncDialog();

    expect(open).toHaveBeenCalledTimes(1);
    expect(openSyncModal).not.toHaveBeenCalled();
    expect(notices).toContain(
      'A sync dialog is already open. Cancel the running sync or close the dialog.'
    );
  });

  it('does not keep a modal that failed to open', () => {
    const plugin = createPlugin(connectorStub());
    const broken = {
      open: () => {
        throw new Error('open failed');
      },
    } as unknown as SyncModal;

    expect(() => plugin.showSyncModal(broken)).toThrow('open failed');

    plugin.openSyncDialog();
    expect(openSyncModal).toHaveBeenCalledTimes(1);
  });

  it('opens a new dialog after the active modal closed', () => {
    const plugin = createPlugin(connectorStub());
    const closed = { open: vi.fn() } as unknown as SyncModal;
    plugin.showSyncModal(closed);
    plugin.clearActiveSyncModal(closed);

    plugin.openSyncDialog();

    expect(openSyncModal).toHaveBeenCalledTimes(1);
  });

  it('keeps the active modal when a different modal is cleared', () => {
    const plugin = createPlugin(connectorStub());
    const active = { open: vi.fn() } as unknown as SyncModal;
    plugin.showSyncModal(active);

    plugin.clearActiveSyncModal({ open: vi.fn() } as unknown as SyncModal);
    plugin.openSyncDialog();

    expect(openSyncModal).not.toHaveBeenCalled();
  });
});

describe('batch sync progress and cancellation', () => {
  function threeNotes() {
    return createBatchSyncContext(
      new Map(
        ['one.md', 'two.md', 'three.md'].map((path) => [
          path,
          createSyncContext([{ question: 'Q', answer: 'A' }], path),
        ])
      )
    );
  }

  it('reports progress across the whole batch', async () => {
    const connector = connectorStub();
    connector.syncCards.mockImplementation(async (...args: unknown[]) => {
      const runOptions = args[6] as SyncRunOptions | undefined;
      runOptions?.onProgress?.(1, 1);
      return { cards: [] };
    });
    const plugin = createPlugin(connector);
    const progress: Array<[number, number]> = [];

    await plugin.syncBatchCards(threeNotes(), false, undefined, {
      onProgress: (done, total) => progress.push([done, total]),
    });

    expect(progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  it('stops before the next note when cancelled', async () => {
    const connector = connectorStub();
    connector.syncCards.mockImplementation(async (...args: unknown[]) => {
      const runOptions = args[6] as SyncRunOptions | undefined;
      if (runOptions?.abort) runOptions.abort.cancelled = true;
      return { cards: [] };
    });
    const plugin = createPlugin(connector);

    await plugin.syncBatchCards(threeNotes(), false, undefined, {
      abort: { cancelled: false },
    });

    expect(connector.syncCards).toHaveBeenCalledTimes(1);
    expect(connector.invalidateCache).toHaveBeenCalledTimes(1);
  });
});

describe('batch deletion in a shared default deck', () => {
  const oneContent = 'Q: One question\nA: One answer';
  const twoContent = 'Q: Two question\nA: Two answer';

  function sharedDeckPlugin() {
    const settings: PandaZapSettings = {
      ...DEFAULT_SETTINGS,
      useNoteBased: false,
      defaultDeck: 'Default',
    };
    const oneTag = sourceTag('one.md');
    const twoTag = sourceTag('two.md');
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 11,
          front: 'One question',
          back: 'One answer',
          tags: ['panda-zap', oneTag],
          cards: [110],
        },
        // Both notes keep a stale card with the same Front, so only the source
        // tag can decide which note owns which deletion.
        {
          noteId: 12,
          front: 'Stale question',
          back: 'old',
          tags: ['panda-zap', oneTag],
          cards: [120],
        },
        {
          noteId: 21,
          front: 'Two question',
          back: 'Two answer',
          tags: ['panda-zap', twoTag],
          cards: [210],
        },
        {
          noteId: 22,
          front: 'Stale question',
          back: 'old',
          tags: ['panda-zap', twoTag],
          cards: [220],
        },
      ],
      cards: [
        { cardId: 110, note: 11, deckName: 'Default' },
        { cardId: 120, note: 12, deckName: 'Default' },
        { cardId: 210, note: 21, deckName: 'Default' },
        { cardId: 220, note: 22, deckName: 'Default' },
      ],
    });
    const connector = new AnkiConnector(settings, {} as never);
    const plugin = createPlugin(connector as never, {
      'one.md': oneContent,
      'two.md': twoContent,
    });
    plugin.settings = settings;
    (plugin as unknown as { ankiConnector: AnkiConnector }).ankiConnector = connector;
    return { plugin, anki };
  }

  it('deletes only its own stale notes and leaves the other card alone', async () => {
    const { plugin, anki } = sharedDeckPlugin();
    const bContext = createBatchSyncContext(
      new Map([
        [
          'one.md',
          createSyncContext(
            [{ question: 'One question', answer: 'One answer' }],
            'one.md',
            oneContent
          ),
        ],
        [
          'two.md',
          createSyncContext(
            [{ question: 'Two question', answer: 'Two answer' }],
            'two.md',
            twoContent
          ),
        ],
      ])
    );

    const analysis = await plugin.analyzeBatchSyncOperation(bContext);

    expect(analysis.cardsToDelete.map((card) => [card.notePath, card.existingCardId])).toEqual([
      ['one.md', 12],
      ['two.md', 22],
    ]);

    const confirmed = new Map(analysis.cardsToDelete.map((card) => [card.notePath, [card]]));
    await plugin.syncBatchCards(bContext, true, confirmed);

    const deletions = anki.requests
      .filter((request) => request.action === 'deleteNotes')
      .map((request) => request.params?.notes);
    expect(deletions).toEqual([[12], [22]]);
    expect(anki.notes.map((note) => note.noteId).sort()).toEqual([11, 21]);
    expect(anki.cards.map((card) => card.cardId).sort()).toEqual([110, 210]);
  });

  it('requires a fresh single-note preview after an edit made after confirmation', async () => {
    const { plugin, anki } = sharedDeckPlugin();
    const context = createSyncContext(
      [{ question: 'One question', answer: 'One answer' }],
      'one.md',
      oneContent
    );
    const changed = anki.notes[1];
    changed.tags.push(`${SYNC_HASH_TAG_PREFIX}${stableHash(`${changed.front}\n${changed.back}`)}`);
    anki.notes.push({
      noteId: 13,
      front: 'Another removed card',
      back: 'Old',
      tags: ['panda-zap', sourceTag('one.md')],
      cards: [130],
    });
    anki.cards.push({ cardId: 130, note: 13, deckName: 'Default' });
    const confirmDeletion = vi.fn().mockResolvedValue(true);
    const controller = new SyncModalController({
      context,
      confirmDeletion,
      operations: {
        testConnection: () => plugin.testAnkiConnectionStatus(),
        analyzeSingle: () => plugin.analyzeSyncOperation(context),
        analyzeBatch: vi.fn(),
        syncBatch: vi.fn(),
        syncSingle: ({ deleteConfirmed, confirmedDeletions, runOptions }) => {
          // The controller has already awaited confirmation when this runs.
          changed.back = 'Edited after confirmation';
          return plugin.syncCardsToAnki(deleteConfirmed, context, confirmedDeletions, runOptions);
        },
      },
    });

    await controller.connect();
    await controller.runSync();

    expect(confirmDeletion).toHaveBeenNthCalledWith(1, {
      count: 2,
      noteCount: undefined,
      editedCount: 0,
    });
    expect(controller.result?.deletion).toMatchObject({ deletedIds: [13], staleCount: 1 });
    expect(anki.notes.map((note) => note.noteId)).toContain(12);
    expect(anki.notes.map((note) => note.noteId)).not.toContain(13);
    expect(await controller.runSync()).toEqual({
      status: 'unavailable',
      reason: 'stale-deletions',
    });
    expect(confirmDeletion).toHaveBeenCalledTimes(1);

    await controller.retryAnalysis();
    await controller.runSync();
    expect(confirmDeletion).toHaveBeenNthCalledWith(2, {
      count: 1,
      noteCount: undefined,
      editedCount: 1,
    });
    expect(controller.result?.deletion).toMatchObject({ deletedIds: [12] });
    expect(anki.notes.map((note) => note.noteId)).not.toContain(12);
  });
  it('keeps only the failed source note’s confirmed deletions', async () => {
    const { plugin, anki } = sharedDeckPlugin();
    const bContext = createBatchSyncContext(
      new Map([
        [
          'one.md',
          createSyncContext([{ question: 'One question', answer: 'Updated answer' }], 'one.md'),
        ],
        [
          'two.md',
          createSyncContext(
            [{ question: 'Two question', answer: 'Two answer' }],
            'two.md',
            twoContent
          ),
        ],
      ])
    );
    const analysis = await plugin.analyzeBatchSyncOperation(bContext);
    const confirmed = new Map(analysis.cardsToDelete.map((card) => [card.notePath, [card]]));
    anki.failActions.add('updateNoteFields');

    const result = await plugin.syncBatchCards(bContext, true, confirmed);

    expect(result.cards.map(({ status }) => status)).toEqual(['failed', 'skipped-identical']);
    expect(result.withheldDeletionIds).toEqual([12]);
    expect(result.deletion).toMatchObject({ deletedCount: 1, failed: false });
    expect(describeSyncResultNotice(result)).toContain(
      '1 deleted. Withheld 1 confirmed deletion because a card could not be saved.'
    );
    expect(
      anki.requests
        .filter(({ action }) => action === 'deleteNotes')
        .map(({ params }) => params?.notes)
    ).toEqual([[22]]);
    expect(anki.notes.map(({ noteId }) => noteId)).toEqual([11, 12, 21]);
  });
});

describe('confirmed batch deletions with overlapping source claims', () => {
  it.each([true, false])(
    'keeps a shared legacy Anki note when a replacement fails (failed source first: %s)',
    async (failedFirst) => {
      const firstPath = 'folder/one.md';
      const secondPath = 'folder_one.md';
      const legacyTag = legacySourceTag(firstPath);
      expect(legacySourceTag(secondPath)).toBe(legacyTag);
      const anki = installFakeAnki(requestUrl, {
        notes: [
          {
            noteId: 11,
            front: 'Old question with review history',
            back: 'Answer',
            tags: ['panda-zap', legacyTag],
            cards: [110],
          },
          {
            noteId: 22,
            front: 'Unambiguously owned old question',
            back: 'Answer',
            tags: ['panda-zap', sourceTag(secondPath)],
            cards: [220],
          },
        ],
        cards: [
          { cardId: 110, note: 11, deckName: 'Default' },
          { cardId: 220, note: 22, deckName: 'Default' },
        ],
      });
      const app = {
        metadataCache: { getFirstLinkpathDest: () => null },
        vault: { getMarkdownFiles: () => [{ path: firstPath }, { path: secondPath }] },
      } as unknown as ConstructorParameters<typeof AnkiConnector>[1];
      const plugin = createPlugin(new AnkiConnector(DEFAULT_SETTINGS, app) as never);
      const failedSync = createSyncContext(
        [{ question: 'First replacement', answer: 'Answer', image: 'missing.png' }],
        firstPath,
        'Deck:: Default'
      );
      const successfulSync = createSyncContext(
        [{ question: 'Second replacement', answer: 'Answer' }],
        secondPath,
        'Deck:: Default'
      );
      const sources = [
        [firstPath, failedSync],
        [secondPath, successfulSync],
      ] as const;
      const batch = createBatchSyncContext(new Map(failedFirst ? sources : [...sources].reverse()));
      // Confirm both notes' deletion candidates directly, including a duplicate
      // ID. Execution must stay safe when notes claim the same Anki note.
      const firstAnalysis = await plugin.analyzeSyncOperation(failedSync);
      const secondAnalysis = await plugin.analyzeSyncOperation(successfulSync);
      // The colliding legacy tag makes note 11 unknown to either note, so
      // analysis offers it to neither. Confirm it for both anyway to exercise
      // the batch guard against overlapping claims from a stale confirmation.
      expect(firstAnalysis.cardsToDelete).toEqual([]);
      expect(secondAnalysis.cardsToDelete.map(({ existingCardId }) => existingCardId)).toEqual([
        22,
      ]);
      const duplicate22 = secondAnalysis.cardsToDelete.filter(
        (candidate) => candidate.existingCardId === 22
      );
      const confirmed = new Map([
        [firstPath, Object.freeze([deletion(11, firstPath)])],
        [
          secondPath,
          Object.freeze([
            deletion(11, secondPath),
            ...secondAnalysis.cardsToDelete,
            ...duplicate22,
          ]),
        ],
      ]);

      const result = await plugin.syncBatchCards(batch, true, confirmed);

      expect(result.cards.map(({ status }) => status)).toEqual(
        failedFirst ? ['image-failed', 'added'] : ['added', 'image-failed']
      );
      expect(result.ambiguousDeletionIds).toEqual([11]);
      expect(result.deletion).toMatchObject({ deletedCount: 1, failed: false });
      expect(describeSyncResultNotice(result)).toContain(
        '1 deleted. Withheld 1 confirmed deletion because multiple Obsidian notes claimed the same Anki note.'
      );
      expect(
        anki.requests
          .filter(({ action }) => action === 'deleteNotes')
          .map(({ params }) => params?.notes)
      ).toEqual([[22]]);
      expect(anki.notes.map(({ noteId }) => noteId)).toEqual([11, 23]);
      expect(anki.cards.map(({ cardId }) => cardId)).toContain(110);
    }
  );
});

describe('batch dialog capture failure', () => {
  it('shows the failure notice instead of opening a dialog', async () => {
    notices.length = 0;
    openSyncModal.mockReset();
    const plugin = createPlugin(connectorStub(), { 'broken.md': 'Q: Q\nA: A' }, ['broken.md']);

    await expect(plugin.openBatchSyncDialog(['broken.md'])).resolves.toBeUndefined();

    expect(openSyncModal).not.toHaveBeenCalled();
    expect(notices).toContain('Sync failed: could not read broken.md');
  });
});
