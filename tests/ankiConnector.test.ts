import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requestUrl, TFileMock } = vi.hoisted(() => ({ requestUrl: vi.fn(), TFileMock: class {} }));

vi.mock('obsidian', () => ({
  App: class {},
  TFile: TFileMock,
  arrayBufferToBase64: (buffer: ArrayBuffer) => Buffer.from(buffer).toString('base64'),
  requestUrl,
}));

import { TFile } from 'obsidian';
import { AnkiConnector } from '../src/sync/AnkiConnector';
import { pluginNoteQuery } from '../src/sync/ankiSearch';
import { legacySourceTag, sourceTag } from '../src/sync/sourceTags';
import {
  DEFAULT_SETTINGS,
  describeConnection,
  formatSyncResult,
  type AnkiNoteInfo,
} from '../src/sync/types';
import { REQUEST_TIMEOUT_MS, RETRY_BACKOFF_BASE_MS, SYNC_HASH_TAG_PREFIX } from '../src/constants';
import { sanitizeMediaFilename } from '../src/sync/imageUtils';
import { installFakeAnki } from './fakeAnki';
import { deletionCandidate } from './deletionCandidate';

const settings = { ...DEFAULT_SETTINGS, useNoteBased: true };
const deckSettings = { ...DEFAULT_SETTINGS, useNoteBased: false };
const app = appWithMarkdownPaths([]);

function appWithMarkdownPaths(paths: readonly string[]) {
  return {
    vault: { getMarkdownFiles: () => paths.map((path) => ({ path })) },
  } as ConstructorParameters<typeof AnkiConnector>[1];
}

function response(result: unknown, error: string | null = null, status = 200) {
  return { status, json: { result, error } };
}

function actionOf(call: unknown[]): string {
  return parseRequest((call[0] as { body: string }).body).action;
}

function parseRequest(body: string): { action: string; params?: Record<string, unknown> } {
  return JSON.parse(body) as { action: string; params?: Record<string, unknown> };
}

function requests(action: string) {
  return requestUrl.mock.calls
    .map((call) => parseRequest((call[0] as { body: string }).body))
    .filter((request) => request.action === action);
}

/** The findNotes query of a request, as the connector sent it. */
function queryOf(request: { params?: Record<string, unknown> }): string {
  const query = request.params?.query;
  return typeof query === 'string' ? query : '';
}

function deckLookups(deckName: string) {
  return requests('findNotes').filter(
    (request) => request.params?.query === pluginNoteQuery({ deckName })
  );
}

function never() {
  return new Promise<never>(() => {});
}

function note(noteId: number, front: string, back: string, tags: string[]): AnkiNoteInfo {
  return {
    noteId,
    fields: { Front: { value: front }, Back: { value: back } },
    tags,
  };
}

function localImage(markdownPaths: readonly string[] = []) {
  let contents = 'original image';
  const imageFile = Object.assign(new TFileMock(), {
    name: 'image.png',
    path: 'assets/topic/image.png',
    stat: { size: 100 },
  });
  const imageApp = {
    metadataCache: { getFirstLinkpathDest: vi.fn(() => imageFile) },
    vault: {
      readBinary: vi.fn(async () => new TextEncoder().encode(contents).buffer),
      getMarkdownFiles: () => markdownPaths.map((path) => ({ path })),
    },
  } as unknown as ConstructorParameters<typeof AnkiConnector>[1];
  return {
    app: imageApp,
    replace(bytes: string) {
      contents = bytes;
    },
  };
}

const imageCards = [{ question: 'Q', answer: 'A', image: 'image.png' }];

describe('AnkiConnector', () => {
  beforeEach(() => {
    requestUrl.mockReset();
    vi.unstubAllGlobals();
  });

  it('requires a valid successful version response', async () => {
    requestUrl.mockResolvedValueOnce(response(6, null, 500));
    expect(await new AnkiConnector(settings, app).testConnection()).toEqual({
      status: 'protocol-error',
    });

    requestUrl.mockResolvedValueOnce({ status: 200, json: { value: 6 } });
    expect(await new AnkiConnector(settings, app).testConnection()).toEqual({
      status: 'protocol-error',
    });

    requestUrl.mockResolvedValueOnce(response('6'));
    expect(await new AnkiConnector(settings, app).testConnection()).toEqual({
      status: 'protocol-error',
    });

    requestUrl.mockResolvedValueOnce(response(6));
    expect(await new AnkiConnector(settings, app).testConnection()).toEqual({
      status: 'ok',
      version: 6,
    });
  });

  it('reports an unreachable connection when the request fails at the network level', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockRejectedValue(new TypeError('Failed to fetch'));
      const status = new AnkiConnector(settings, app).testConnection();

      await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_BASE_MS * 8);

      expect(await status).toEqual({ status: 'unreachable' });
      expect(requestUrl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an unreachable connection when the version probe times out', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockImplementation(() => never());
      const connector = new AnkiConnector(settings, app);
      const status = connector.testConnection();

      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS * 3 + RETRY_BACKOFF_BASE_MS * 4);

      const connection = await status;
      expect(connection).toEqual({
        status: 'unreachable',
        detail: 'Timed out after 5000 ms.',
      });
      expect(describeConnection(connection, 6)).toContain('Timed out after 5000 ms.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an AnkiConnect version that is too old', async () => {
    requestUrl.mockResolvedValueOnce(response(5));
    expect(await new AnkiConnector(settings, app).testConnection()).toEqual({
      status: 'version-too-old',
      version: 5,
    });
  });

  it('propagates lookup failures instead of classifying the card as missing', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'findNotes') throw new Error('lookup failed');
      throw new Error(`Unexpected action: ${action}`);
    });

    const connector = new AnkiConnector(settings, app);
    await expect(
      connector.analyzeSyncOperation([{ question: 'Q', answer: 'A' }], 'one.md')
    ).rejects.toThrow('lookup failed');
  });

  it('rejects a findNotes result that is not numeric note IDs', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'findNotes') return response(['11']);
      throw new Error(`Unexpected action: ${action}`);
    });

    await expect(
      new AnkiConnector(settings, app).analyzeSyncOperation(
        [{ question: 'Q', answer: 'A' }],
        'one.md'
      )
    ).rejects.toThrow('Anki returned invalid note IDs');
  });

  it('rejects notesInfo entries shaped with a string note ID', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'findNotes') return response([11]);
      if (action === 'notesInfo') {
        return response([{ noteId: '11', fields: { Front: { value: 'Q' } } }]);
      }
      throw new Error(`Unexpected action: ${action}`);
    });

    await expect(
      new AnkiConnector(settings, app).analyzeSyncOperation(
        [{ question: 'Q', answer: 'A' }],
        'one.md'
      )
    ).rejects.toThrow('Anki returned invalid note information');
  });

  it('rejects an addNote result that is not a note ID', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([]);
      if (action === 'addNote') return response(null);
      throw new Error(`Unexpected action: ${action}`);
    });

    const result = await new AnkiConnector(settings, app).syncCards(
      [{ question: 'Q', answer: 'A' }],
      'mine.md',
      'Q: Q\nA: A',
      true,
      [deletionCandidate(11, 'mine.md')]
    );

    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'A' },
        status: 'failed',
        reason: 'Anki returned invalid note ID from addNote',
      },
    ]);
    expect(result.withheldDeletionIds).toEqual([11]);
    expect(requests('deleteNotes')).toEqual([]);
  });

  it('reports a failed deletion when deleteNotes does not return null', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'findNotes') return response([11]);
      if (action === 'notesInfo')
        return response([note(11, 'Old', 'A', ['panda-zap', sourceTag('mine.md')])]);
      if (action === 'deleteNotes') return response(true);
      throw new Error(`Unexpected action: ${action}`);
    });

    const connector = new AnkiConnector(settings, app);
    const analysis = await connector.analyzeSyncOperation([], 'mine.md');
    const result = await connector.syncCards(
      [],
      'mine.md',
      'Q: Q\nA: A',
      true,
      analysis.cardsToDelete
    );

    expect(result.deletion).toEqual({
      deletedCount: 0,
      failed: true,
      reason: 'Anki returned invalid delete result',
    });
  });

  it('counts analysed input cards, including cards that need no change', async () => {
    const connector = new AnkiConnector(settings, app);
    const mineSourceTag = sourceTag('mine.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') {
        return response(
          queryOf(request).endsWith(pluginNoteQuery({ sourceTag: mineSourceTag })) ? [] : [11, 22]
        );
      }
      if (request.action === 'notesInfo') {
        return response([
          note(11, 'Same', 'A', [mineSourceTag]),
          note(22, 'Edited', 'old', [mineSourceTag, 'pandazap-sync:stale']),
        ]);
      }
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const analysis = await connector.analyzeSyncOperation(
      [
        { question: 'New', answer: 'A' },
        { question: 'Same', answer: 'A' },
        { question: 'Edited', answer: 'A' },
      ],
      'mine.md'
    );

    // The up-to-date card appears in no list, but it is still one of the cards
    // the analysis read and the progress denominator.
    expect(analysis.cardsToAdd).toHaveLength(1);
    expect(analysis.cardsToUpdate).toEqual([]);
    expect(analysis.cardsInConflict).toHaveLength(1);
    expect(analysis.totalCards).toBe(3);
    expect(
      analysis.cardsToAdd.length +
        analysis.cardsToUpdate.length +
        analysis.cardsToDelete.length +
        analysis.cardsInConflict.length
    ).toBeLessThan(analysis.totalCards);
  });

  it('does not add over or update a matching front owned by another source', async () => {
    const connector = new AnkiConnector(settings, app);
    const otherTag = sourceTag('other.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as { action: string };
      if (body.action === 'version') return response(6);
      if (body.action === 'createDeck') return response(1);
      if (body.action === 'findNotes') return response([11]);
      if (body.action === 'notesInfo') return response([note(11, 'Q', 'old', [otherTag])]);
      if (body.action === 'addNote') return response(22);
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'new' }], 'mine.md');

    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'new' },
        status: 'skipped-existing',
        deckName: 'mine',
        reason: 'matches a note from another source',
      },
    ]);
    expect(formatSyncResult(result)).toEqual([
      'Skipped (already exists): Q -> mine (matches a note from another source)',
    ]);
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('addNote');
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('updateNoteFields');
  });

  it('reports an explicit skip when Anki rejects an add as a duplicate', async () => {
    const connector = new AnkiConnector(settings, app);

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as { action: string };
      if (body.action === 'version') return response(6);
      if (body.action === 'createDeck') return response(1);
      if (body.action === 'findNotes') return response([]);
      if (body.action === 'addNote') {
        return response(null, 'cannot create note because it is a duplicate');
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'new' }], 'mine.md');

    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'new' },
        status: 'skipped-existing',
        deckName: 'mine',
        reason: 'Anki already has a note with this Front',
      },
    ]);
    expect(formatSyncResult(result)).toEqual([
      'Skipped (already exists): Q -> mine (Anki already has a note with this Front)',
    ]);
  });

  it('uses one selected cache entry for its ID, fields, and tags', async () => {
    const connector = new AnkiConnector(settings, app);
    const mineSourceTag = sourceTag('mine.md');
    const otherTag = sourceTag('other.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as {
        action: string;
        params?: { note?: { id?: string }; notes?: number[] };
      };
      if (body.action === 'version') return response(6);
      if (body.action === 'createDeck') return response(1);
      if (body.action === 'findNotes') return response([11, 22]);
      if (body.action === 'notesInfo') {
        const asked = body.params?.notes ?? [];
        const all = [note(11, 'Q', 'new', [otherTag]), note(22, 'Q', 'old', [mineSourceTag])];
        return response(all.filter((entry) => asked.includes(entry.noteId)));
      }
      if (body.action === 'updateNoteFields') {
        expect(body.params?.note?.id).toBe(22);
        return response(null);
      }
      if (body.action === 'updateNoteTags') return response(null);
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'new' }], 'mine.md');
    expect(result.cards).toEqual([
      { card: { question: 'Q', answer: 'new' }, status: 'updated', deckName: 'mine' },
    ]);
    expect(formatSyncResult(result)).toEqual(['Updated: Q -> mine']);
  });

  it('recognizes and migrates a legacy truncated source tag', async () => {
    const path = `${'long-folder/'.repeat(10)}mine.md`;
    const connector = new AnkiConnector(settings, appWithMarkdownPaths([path]));
    const legacyTag = legacySourceTag(path);
    const hashedTag = sourceTag(path);
    expect(hashedTag).toHaveLength(80);
    expect(hashedTag).not.toBe(legacyTag);

    const siblingPath = `${'long-folder/'.repeat(10)}other.md`;
    expect(legacySourceTag(siblingPath)).toBe(legacyTag);
    expect(sourceTag(siblingPath)).not.toBe(hashedTag);

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as {
        action: string;
        params?: { note?: number; tags?: string[] };
      };
      if (body.action === 'version') return response(6);
      if (body.action === 'createDeck') return response(1);
      if (body.action === 'findNotes') return response([42]);
      if (body.action === 'notesInfo') return response([note(42, 'Q', 'new', [legacyTag])]);
      if (body.action === 'updateNoteTags') {
        expect(body.params).toMatchObject({ note: 42 });
        expect(body.params?.tags).toContain(hashedTag);
        return response(null);
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'new' }], path);
    expect(result.cards[0]).toMatchObject({ status: 'skipped-identical' });
    expect(formatSyncResult(result)[0]).toMatch(/^Skipped \(already up-to-date\): Q/);
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('updateNoteFields');
  });

  it('does not claim a colliding legacy source tag in a shared overridden deck', async () => {
    const connector = new AnkiConnector(settings, app);
    const path = `${'long-folder/'.repeat(10)}mine.md`;
    const siblingPath = `${'long-folder/'.repeat(10)}other.md`;
    const overriddenDeck = path.replace(/\.md$/, '').replace(/\//g, '::');
    const legacyTag = legacySourceTag(path);
    expect(legacySourceTag(siblingPath)).toBe(legacyTag);

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as {
        action: string;
        params?: { query?: string };
      };
      if (body.action === 'version') return response(6);
      if (body.action === 'findNotes') {
        expect(queryOf(body).endsWith(pluginNoteQuery({ sourceTag: legacyTag }))).toBe(false);
        // The broad deck cache can see the sibling note, but source-specific
        // deletion lookup must not claim it.
        return response(
          body.params?.query === `deck:"${overriddenDeck}" tag:panda-zap` ? [42] : []
        );
      }
      if (body.action === 'notesInfo') {
        return response([note(42, 'Sibling question', 'answer', [legacyTag])]);
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const analysis = await connector.analyzeSyncOperation(
      [{ question: 'Mine', answer: 'answer' }],
      path,
      `Deck:: ${overriddenDeck}\nQ: Mine\nA: answer`
    );

    expect(analysis.cardsToAdd).toHaveLength(1);
    expect(analysis.cardsToUpdate).toEqual([]);
    expect(analysis.cardsToDelete).toEqual([]);
  });

  it('recognizes and migrates a lossless legacy tag in a shared overridden deck', async () => {
    const path = 'folder/mine.md';
    const connector = new AnkiConnector(settings, appWithMarkdownPaths([path]));
    const legacyTag = legacySourceTag(path);
    const hashedTag = sourceTag(path);

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const body = JSON.parse(options.body) as {
        action: string;
        params?: { note?: number; tags?: string[]; query?: string };
      };
      if (body.action === 'version') return response(6);
      if (body.action === 'createDeck') return response(1);
      if (body.action === 'findNotes') {
        return response(
          queryOf(body).endsWith(pluginNoteQuery({ sourceTag: hashedTag })) ? [] : [42]
        );
      }
      if (body.action === 'notesInfo')
        return response([note(42, 'Q', 'A', ['panda-zap', legacyTag])]);
      if (body.action === 'updateNoteTags') {
        expect(body.params).toMatchObject({ note: 42 });
        expect(body.params?.tags).toContain(hashedTag);
        return response(null);
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    const analysis = await connector.analyzeSyncOperation(
      [{ question: 'Other', answer: 'answer' }],
      path,
      'Deck:: Shared\nQ: Other\nA: answer'
    );
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([42]);

    const result = await connector.syncCards(
      [{ question: 'Q', answer: 'A' }],
      path,
      'Deck:: Shared\nQ: Q\nA: A'
    );

    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'A' },
        status: 'skipped-identical',
        deckName: 'Shared',
      },
    ]);
    expect(formatSyncResult(result)).toEqual(['Skipped (already up-to-date): Q -> Shared']);
    expect(requestUrl.mock.calls.map(actionOf)).toContain('updateNoteTags');
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('updateNoteFields');
  });

  describe('colliding legacy tags in a shared overridden deck', () => {
    const path = 'a b.md';
    const sibling = 'a_b.md';
    const legacy = legacySourceTag(path);
    const exact = sourceTag(path);
    const siblingTag = sourceTag(sibling);
    const content = 'Deck:: Shared\nQ: Same question\nA: Updated';
    const cards = [{ question: 'Same question', answer: 'Updated' }];

    function taggedNote(noteId: number, front: string, tags: string[]) {
      return {
        noteId,
        front,
        back: 'Original',
        tags: ['panda-zap', ...tags],
        cards: [noteId + 100],
      };
    }

    function sharedDeck(notes: ReturnType<typeof taggedNote>[]) {
      return installFakeAnki(requestUrl, {
        notes,
        cards: notes.map(({ noteId }) => ({
          cardId: noteId + 100,
          note: noteId,
          deckName: 'Shared',
        })),
      });
    }

    it('prefers and deletes exact matches without touching a sibling carrying both tags', async () => {
      expect(legacySourceTag(sibling)).toBe(legacy);
      expect(siblingTag).not.toBe(exact);
      const siblingMatch = taggedNote(11, 'Same question', [legacy, siblingTag]);
      const siblingStale = taggedNote(12, 'Sibling question', [legacy, siblingTag]);
      const anki = sharedDeck([
        siblingMatch,
        siblingStale,
        taggedNote(21, 'Same question', [exact]),
        taggedNote(22, 'Old question', [exact]),
      ]);
      const report = vi.fn();
      const connector = new AnkiConnector(settings, appWithMarkdownPaths([path, sibling]), report);

      const analysis = await connector.analyzeSyncOperation(cards, path, content);
      expect(analysis.cardsToUpdate.map(({ existingCardId }) => existingCardId)).toEqual([21]);
      expect(analysis.cardsToDelete.map(({ existingCardId }) => existingCardId)).toEqual([22]);
      const result = await connector.syncCards(cards, path, content, true, analysis.cardsToDelete);

      expect(result.cards[0]?.status).toBe('updated');
      expect(result.deletion?.deletedCount).toBe(1);
      expect(anki.notes.map(({ noteId }) => noteId)).toEqual([11, 12, 21]);
      for (const note of anki.notes.filter(({ noteId }) => noteId < 20)) {
        expect(note.tags).toEqual(['panda-zap', legacy, siblingTag]);
        expect(note.back).toBe('Original');
      }
      expect(report).not.toHaveBeenCalled();
    });

    it('warns and leaves ambiguous legacy-only matches and stale cards untouched', async () => {
      const anki = sharedDeck([
        taggedNote(11, 'Same question', [legacy]),
        taggedNote(12, 'Removed question', [legacy]),
      ]);
      const report = vi.fn();
      const connector = new AnkiConnector(settings, appWithMarkdownPaths([path, sibling]), report);

      const analysis = await connector.analyzeSyncOperation(cards, path, content);
      expect(analysis.cardsToAdd).toEqual([]);
      expect(analysis.cardsToUpdate).toEqual([]);
      expect(analysis.cardsToDelete).toEqual([]);
      expect(report).toHaveBeenCalledExactlyOnceWith(path);

      const result = await connector.syncCards(cards, path, content, true, []);
      expect(result.cards[0]).toMatchObject({
        status: 'skipped-existing',
        reason: 'uncertain source ownership',
      });
      expect(result.deletion).toBeUndefined();
      expect(anki.requests.map(({ action }) => action)).not.toContain('addNote');
      expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteFields');
      expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
      expect(anki.requests.map(({ action }) => action)).not.toContain('deleteNotes');
      // Analysis and sync are one user action, so the warning fires once.
      expect(report).toHaveBeenCalledTimes(1);

      connector.invalidateCache();
      await connector.analyzeSyncOperation(cards, path, content);
      expect(report).toHaveBeenCalledTimes(2);
    });

    it('does not use a sibling with both tags as a fallback or as proof of an earlier sync', async () => {
      const anki = sharedDeck([taggedNote(11, 'Same question', [legacy, siblingTag])]);
      const connector = new AnkiConnector(settings, appWithMarkdownPaths([path, sibling]));

      await expect(connector.hasNotesForSourceTag(path, content)).resolves.toBe(false);
      const analysis = await connector.analyzeSyncOperation(cards, path, content);
      expect(analysis.cardsToUpdate).toEqual([]);
      expect(analysis.cardsToAdd).toEqual([]);
      const result = await connector.syncCards(cards, path, content);

      expect(result.cards[0]).toMatchObject({
        status: 'skipped-existing',
        reason: 'matches a note from another source',
      });
      expect(anki.notes[0]).toEqual(taggedNote(11, 'Same question', [legacy, siblingTag]));
      expect(anki.requests.map(({ action }) => action)).not.toContain('addNote');
      expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteTags');
      expect(anki.requests.map(({ action }) => action)).not.toContain('updateNoteFields');
    });

    it('rechecks the ownership of a cached update target before writing', async () => {
      const anki = sharedDeck([
        taggedNote(11, 'Same question', [legacy]),
        taggedNote(12, 'Old question', [legacy]),
      ]);
      const connector = new AnkiConnector(settings, appWithMarkdownPaths([path]));
      const analysis = await connector.analyzeSyncOperation(cards, path, content);
      expect(analysis.cardsToUpdate.map(({ existingCardId }) => existingCardId)).toEqual([11]);
      expect(analysis.cardsToDelete.map(({ existingCardId }) => existingCardId)).toEqual([12]);
      for (const note of anki.notes) note.tags.push(siblingTag);

      const result = await connector.syncCards(cards, path, content);

      expect(result.cards[0]?.status).toBe('skipped-existing');
      expect(anki.notes).toEqual([
        taggedNote(11, 'Same question', [legacy, siblingTag]),
        taggedNote(12, 'Old question', [legacy, siblingTag]),
      ]);
    });

    it.each(['exact', 'legacy'] as const)(
      'checks for a new %s match before updating a cached legacy target',
      async (ownership) => {
        const anki = sharedDeck([taggedNote(11, 'Same question', [legacy])]);
        const connector = new AnkiConnector(settings, appWithMarkdownPaths([path]));
        const analysis = await connector.analyzeSyncOperation(cards, path, content);
        expect(analysis.cardsToUpdate.map(({ existingCardId }) => existingCardId)).toEqual([11]);

        anki.notes.push(taggedNote(12, 'Same question', [ownership === 'exact' ? exact : legacy]));
        anki.cards.push({ cardId: 112, note: 12, deckName: 'Shared' });
        const result = await connector.syncCards(cards, path, content);

        expect(anki.notes[0]).toEqual(taggedNote(11, 'Same question', [legacy]));
        expect(result.cards[0]?.status).toBe(
          ownership === 'exact' ? 'updated' : 'skipped-existing'
        );
        expect(anki.notes[1]?.back).toBe(ownership === 'exact' ? 'Updated' : 'Original');
      }
    );

    it('withholds a confirmed legacy deletion when a colliding path appears before the delete', async () => {
      const anki = sharedDeck([taggedNote(11, 'Removed question', [legacy])]);
      const paths = [path];
      const mutableApp = {
        vault: { getMarkdownFiles: () => paths.map((entry) => ({ path: entry })) },
      } as ConstructorParameters<typeof AnkiConnector>[1];
      const connector = new AnkiConnector(settings, mutableApp);
      const analysis = await connector.analyzeSyncOperation(cards, path, content);
      expect(analysis.cardsToDelete.map(({ existingCardId }) => existingCardId)).toEqual([11]);

      // The user creates a vault path with the same legacy tag while the dialog
      // is open, so the legacy tag no longer proves ownership.
      paths.push(sibling);
      const result = await connector.syncCards(cards, path, content, true, analysis.cardsToDelete);

      expect(result.deletion).toEqual({ deletedCount: 0, failed: false, staleCount: 1 });
      expect(requests('deleteNotes')).toEqual([]);
      expect(anki.notes.map(({ noteId }) => noteId)).toEqual([11, 12]);
    });
  });

  it('does not add over a foreign note that shares a question in the default deck', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const otherTag = sourceTag('other.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([11]);
      if (request.action === 'notesInfo') return response([note(11, 'Q', 'first', [otherTag])]);
      if (request.action === 'addNote') return response(22);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'second' }], 'mine.md');

    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'second' },
        status: 'skipped-existing',
        deckName: 'Default',
        reason: 'matches a note from another source',
      },
    ]);
    expect(requests('addNote')).toHaveLength(0);
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('updateNoteFields');
  });

  it('deletes only the default-deck notes owned by the synced note', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const mineTag = sourceTag('mine.md');
    const otherTag = sourceTag('other.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') {
        const query = queryOf(request);
        return response(query.endsWith(pluginNoteQuery({ sourceTag: mineTag })) ? [11] : [11, 22]);
      }
      if (request.action === 'notesInfo') {
        return response([
          note(11, 'Removed', 'answer', ['panda-zap', mineTag]),
          note(22, 'Kept', 'answer', [otherTag]),
        ]);
      }
      if (request.action === 'deleteNotes') return response(null);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const analysis = await connector.analyzeSyncOperation(
      [{ question: 'Kept', answer: 'answer' }],
      'mine.md'
    );
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([11]);
    expect(requests('findNotes').map((request) => request.params?.query)).toContain(
      pluginNoteQuery({ deckName: 'Default', sourceTag: mineTag })
    );

    const result = await connector.syncCards(
      [],
      'mine.md',
      undefined,
      true,
      analysis.cardsToDelete
    );
    expect(result.deletion).toEqual({ deletedCount: 1, failed: false, deletedIds: [11] });
    expect(requests('deleteNotes').map((request) => request.params?.notes)).toEqual([[11]]);
  });

  it('keeps analysis in the literal deck when a sibling deck matches its wildcards', async () => {
    const path = 'Folder/Topic (draft)_1.md';
    const deckName = 'Folder::Topic (draft)_1';
    const tag = sourceTag(path);
    installFakeAnki(requestUrl, {
      notes: [
        { noteId: 11, front: 'Old', back: 'answer', tags: ['panda-zap', tag], cards: [11] },
        { noteId: 22, front: 'New', back: 'answer', tags: ['panda-zap', tag], cards: [22] },
      ],
      cards: [
        { cardId: 11, note: 11, deckName: `${deckName}::Child` },
        { cardId: 22, note: 22, deckName: 'Folder::Topic (draft)X1' },
      ],
    });

    const card = { question: 'New', answer: 'answer' };
    const analysis = await new AnkiConnector(settings, app).analyzeSyncOperation([card], path);
    expect(analysis.cardsToAdd).toEqual([{ card, deckName }]);
    expect(analysis.cardsToDelete.map((entry) => entry.existingCardId)).toEqual([11]);
    expect(requests('notesInfo').map(({ params }) => params?.notes)).toEqual([[11], [11]]);
  });

  it('detects only exact source tags for sync on save and emptied notes', async () => {
    const path = 'Folder/Topic (draft)_1.md';
    const tag = sourceTag(path);
    const legacy = legacySourceTag(path);
    const anki = installFakeAnki(requestUrl, {
      notes: [
        { noteId: 11, front: 'Q', back: 'A', tags: ['panda-zap', tag, `${tag}::Child`], cards: [] },
        {
          noteId: 22,
          front: 'Q',
          back: 'A',
          tags: ['panda-zap', tag.replace(/_/g, 'X')],
          cards: [],
        },
        {
          noteId: 33,
          front: 'Q',
          back: 'A',
          tags: ['panda-zap', `${tag}::Child`, `${legacy}::Child`],
          cards: [],
        },
      ],
    });

    const connector = new AnkiConnector(settings, app);
    expect(await connector.hasNotesForSourceTag(path)).toBe(true);
    expect((await connector.analyzeSyncOperation([], path)).cardsToDelete).toMatchObject([
      { existingCardId: 11 },
    ]);
    expect(requests('notesInfo').map(({ params }) => params?.notes)).toEqual([
      [11, 33],
      [11, 33],
    ]);
    anki.notes.shift();
    expect(await connector.hasNotesForSourceTag(path)).toBe(false);
  });

  it('finds an emptied note by exact source tag after its deck override was removed', async () => {
    const connector = new AnkiConnector(settings, app);
    const hashedTag = sourceTag('mine.md');
    expect(legacySourceTag('mine.md')).not.toBe(hashedTag);

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([11]);
      if (request.action === 'notesInfo') {
        return response([note(11, 'Removed', 'answer', ['panda-zap', hashedTag])]);
      }
      if (request.action === 'deleteNotes') return response(null);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    // The note was synced in a note-based deck earlier; its Deck:: line is gone.
    const analysis = await connector.analyzeSyncOperation([], 'mine.md', 'Nothing left here');
    const queries = requests('findNotes').map(queryOf);
    // One exact-tag lookup: no deck filter and no shared legacy tag.
    expect(queries).toEqual([pluginNoteQuery({ sourceTag: hashedTag })]);
    expect(queries.join(' ')).not.toContain('deck:');
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([11]);

    const result = await connector.syncCards(
      [],
      'mine.md',
      'Nothing left here',
      true,
      analysis.cardsToDelete
    );
    expect(result.deletion).toEqual({ deletedCount: 1, failed: false, deletedIds: [11] });
    expect(requests('deleteNotes').map((request) => request.params?.notes)).toEqual([[11]]);
    // A deletion-only sync must not leave an empty deck behind.
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('createDeck');
  });

  it.each([undefined, []])(
    'does not re-analyse without confirmed deletion snapshots (%j)',
    async (confirmed) => {
      requestUrl.mockImplementation(async (options: { body: string }) => {
        const request = parseRequest(options.body);
        if (request.action === 'version') return response(6);
        throw new Error(`Unexpected action: ${request.action}`);
      });

      const result = await new AnkiConnector(settings, app).syncCards(
        [],
        'mine.md',
        'Nothing left here',
        true,
        confirmed
      );

      expect(result.deletion).toBeUndefined();
      expect(requestUrl.mock.calls.map(actionOf)).toEqual(['version']);
    }
  );

  it('does not delete a newly discovered candidate that was never confirmed', async () => {
    const connector = new AnkiConnector(settings, app);
    const notePath = 'mine.md';
    const tags = ['panda-zap', sourceTag(notePath)];
    const anki = installFakeAnki(requestUrl, {
      notes: [{ noteId: 11, front: 'Old', back: 'A', tags, cards: [] }],
    });
    const analysis = await connector.analyzeSyncOperation([], notePath);
    const confirmed = Object.freeze(analysis.cardsToDelete);
    anki.notes.push({ noteId: 22, front: 'New', back: 'A', tags, cards: [] });

    const result = await connector.syncCards([], notePath, undefined, true, confirmed);

    expect(result.deletion).toEqual({ deletedCount: 1, failed: false, deletedIds: [11] });
    expect(formatSyncResult(result)).toContain('Deleted 1 notes from Anki');
    expect(anki.notes.map((entry) => entry.noteId)).toEqual([22]);
    expect(anki.requests.slice(-2)).toEqual([
      expect.objectContaining({ action: 'notesInfo', params: { notes: [11] } }),
      expect.objectContaining({ action: 'deleteNotes', params: { notes: [11] } }),
    ]);
  });

  it('deletes only confirmed candidates that still pass fresh ownership checks', async () => {
    const connector = new AnkiConnector(settings, app);
    const mineSourceTag = sourceTag('mine.md');
    const otherTag = sourceTag('other.md');
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 11,
          front: 'Retagged',
          back: 'A',
          tags: ['panda-zap', mineSourceTag],
          cards: [21],
        },
        { noteId: 12, front: 'Stale', back: 'A', tags: ['panda-zap', mineSourceTag], cards: [22] },
        { noteId: 13, front: 'Q', back: 'A', tags: ['panda-zap', mineSourceTag], cards: [23] },
      ],
      cards: [
        { cardId: 21, note: 11, deckName: 'mine' },
        { cardId: 22, note: 12, deckName: 'mine' },
        { cardId: 23, note: 13, deckName: 'mine' },
      ],
    });
    const cards = [{ question: 'Q', answer: 'A' }];

    const analysis = await connector.analyzeSyncOperation(cards, 'mine.md');
    expect(analysis.cardsToDelete.map((card) => card.existingCardId)).toEqual([11, 12]);
    const confirmed = Object.freeze(analysis.cardsToDelete);
    // A confirmed note is retagged in Anki while the dialog sits open.
    anki.notes[0].tags = ['panda-zap', otherTag];

    const result = await connector.syncCards(cards, 'mine.md', 'Q: Q\nA: A', true, confirmed);

    expect(result.deletion).toEqual({
      deletedCount: 1,
      failed: false,
      staleCount: 1,
      deletedIds: [12],
    });
    expect(formatSyncResult(result)).toContain('Deleted 1 notes from Anki');
    expect(confirmed.map((card) => card.existingCardId)).toEqual([11, 12]);
    expect(requests('deleteNotes').map((request) => request.params?.notes)).toEqual([[12]]);
  });

  it('reports a failed deletion instead of a silent success', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'findNotes') return response([11]);
      if (action === 'notesInfo')
        return response([note(11, 'Old', 'A', ['panda-zap', sourceTag('mine.md')])]);
      if (action === 'deleteNotes') return response(null, 'delete failed');
      throw new Error(`Unexpected action: ${action}`);
    });

    const connector = new AnkiConnector(settings, app);
    const analysis = await connector.analyzeSyncOperation([], 'mine.md');
    const result = await connector.syncCards(
      [],
      'mine.md',
      'Q: Q\nA: A',
      true,
      analysis.cardsToDelete
    );

    expect(result.deletion).toEqual({ deletedCount: 0, failed: true, reason: 'delete failed' });
    expect(formatSyncResult(result)).toEqual(['Failed to delete notes: delete failed']);
  });

  it('does not add after an update operation fails', async () => {
    const connector = new AnkiConnector(settings, app);
    const mineSourceTag = sourceTag('mine.md');

    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([11]);
      if (action === 'notesInfo') return response([note(11, 'Q', 'old', [mineSourceTag])]);
      if (action === 'updateNoteFields') return response(null, 'update failed');
      throw new Error(`Unexpected action: ${action}`);
    });

    const result = await connector.syncCards([{ question: 'Q', answer: 'new' }], 'mine.md');
    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'new' },
        status: 'failed',
        reason: 'update failed',
      },
    ]);
    expect(formatSyncResult(result)).toEqual(['Failed: Q - update failed']);
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('addNote');
  });

  it('aborts a card when its image cannot be uploaded', async () => {
    const connector = new AnkiConnector(settings, localImage().app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([]);
      if (action === 'storeMediaFile') return response(null, 'media failed');
      throw new Error(`Unexpected action: ${action}`);
    });

    const result = await connector.syncCards(imageCards, 'mine.md');
    expect(result.cards).toEqual([
      {
        card: { question: 'Q', answer: 'A', image: 'image.png' },
        status: 'image-failed',
        reason: 'media failed',
      },
    ]);
    expect(formatSyncResult(result)).toEqual(['Image failed (image.png): media failed']);
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('addNote');
    expect(requestUrl.mock.calls.map(actionOf)).not.toContain('updateNoteFields');
  });

  it('keeps the old Anki note when a renamed question cannot upload its image', async () => {
    const path = 'mine.md';
    const image = Object.assign(new TFile(), {
      name: 'image.png',
      path: 'image.png',
      stat: { size: 1 },
    });
    const imageApp = {
      metadataCache: { getFirstLinkpathDest: () => image },
      vault: { readBinary: async () => new ArrayBuffer(1) },
    } as unknown as ConstructorParameters<typeof AnkiConnector>[1];
    const connector = new AnkiConnector(deckSettings, imageApp);
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 11,
          front: 'Original question',
          back: 'Answer',
          tags: ['panda-zap', sourceTag(path)],
          cards: [110],
        },
      ],
      cards: [{ cardId: 110, note: 11, deckName: 'Default' }],
    });
    const replacement = { question: 'Renamed question', answer: 'Answer', image: 'image.png' };
    const analysis = await connector.analyzeSyncOperation([replacement], path);
    expect(analysis.cardsToAdd.map(({ card }) => card)).toEqual([replacement]);
    const confirmed = analysis.cardsToDelete;
    expect(confirmed.map(({ existingCardId }) => existingCardId)).toEqual([11]);

    anki.failActions.add('storeMediaFile');
    const result = await connector.syncCards([replacement], path, undefined, true, confirmed);

    expect(result.cards).toEqual([
      { card: replacement, status: 'image-failed', reason: 'storeMediaFile failed' },
    ]);
    expect(result.withheldDeletionIds).toEqual([11]);
    expect(result.deletion).toBeUndefined();
    expect(formatSyncResult(result)).toContain(
      'Withheld 1 confirmed deletion because a card could not be saved.'
    );
    expect(requests('storeMediaFile')).toHaveLength(1);
    expect(requests('deleteNotes')).toEqual([]);
    expect(anki.notes.map(({ noteId }) => noteId)).toEqual([11]);
    expect(anki.cards.map(({ cardId }) => cardId)).toEqual([110]);
  });

  it('previews and updates changed bytes at the same path without overwriting the old image', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
    const [originalFilename] = anki.media;
    const originalBack = anki.notes[0].back;
    anki.notes.push({ noteId: 99, front: 'A copy', back: originalBack, tags: [], cards: [] });
    connector.invalidateCache();

    image.replace('replacement image');
    const analysis = await connector.analyzeSyncOperation(imageCards, 'mine.md');
    expect(analysis.cardsToUpdate).toHaveLength(1);
    expect(requests('storeMediaFile')).toHaveLength(1); // Only the original add wrote media.

    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('updated');
    const [, replacementFilename] = anki.media;
    expect(replacementFilename).toMatch(/^pandazap_v2_[a-f0-9]{32}_image\.png$/);
    expect(replacementFilename).not.toBe(originalFilename);
    expect(requests('storeMediaFile').map((request) => request.params)).toEqual([
      {
        filename: originalFilename,
        data: Buffer.from('original image').toString('base64'),
        deleteExisting: false,
      },
      {
        filename: replacementFilename,
        data: Buffer.from('replacement image').toString('base64'),
        deleteExisting: false,
      },
    ]);
    expect(anki.notes[0].back).toBe(`A<br><img src="${replacementFilename}">`);
    expect(anki.notes[1].back).toBe(originalBack);
    expect(await connector.filterUnreferencedMedia([originalFilename])).toEqual([]);

    connector.invalidateCache();
    expect((await connector.analyzeSyncOperation(imageCards, 'mine.md')).cardsToUpdate).toEqual([]);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe(
      'skipped-identical'
    );
    expect(requests('storeMediaFile')).toHaveLength(2);
    expect(requests('updateNoteFields')).toHaveLength(1);

    anki.media = [originalFilename];
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe(
      'skipped-identical'
    );
    expect(anki.media).toEqual([originalFilename, replacementFilename]);
    expect(requests('updateNoteFields')).toHaveLength(1);
  });

  it.each(['manual', 'silent'])(
    'does not write changed image bytes on a protected %s sync',
    async (mode) => {
      const image = localImage();
      const connector = new AnkiConnector(
        { ...deckSettings, overwriteAnkiEdits: mode === 'silent' },
        image.app
      );
      const anki = installFakeAnki(requestUrl);
      expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
      connector.invalidateCache();

      image.replace('replacement image');
      const analysis = await connector.analyzeSyncOperation(imageCards, 'mine.md');
      expect(analysis.cardsToUpdate).toHaveLength(1);
      // Edit after the preview so a stale cached note cannot miss the conflict.
      const note = anki.notes[0];
      note.back = `Edited in Anki<br>${note.back}`;
      const editedBack = note.back;
      const tags = [...note.tags];
      const files = [...anki.media];
      anki.requests.length = 0;

      const result = await connector.syncCards(
        imageCards,
        'mine.md',
        undefined,
        false,
        undefined,
        false,
        {
          skipConflicts: mode === 'silent',
        }
      );
      expect(result.cards[0].status).toBe('conflict');
      expect(anki.requests.map(({ action }) => action)).toEqual(['version', 'notesInfo']);
      expect(anki.media).toEqual(files);
      expect(note.back).toBe(editedBack);
      expect(note.tags).toEqual(tags);
      if (mode === 'manual') {
        connector.invalidateCache();
        expect(
          (await connector.analyzeSyncOperation(imageCards, 'mine.md')).cardsInConflict
        ).toHaveLength(1);
      }
    }
  );

  it('protects an edit made while uploading a replacement image', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
    connector.invalidateCache();

    const note = anki.notes[0];
    const editedBack = `Edited in Anki<br>${note.back}`;
    const originalTags = [...note.tags];
    const [originalFilename] = anki.media;
    image.replace('replacement image');
    anki.onStoreMediaFile = () => {
      note.back = editedBack;
    };

    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('conflict');
    expect(note.back).toBe(editedBack);
    expect(note.tags).toEqual(originalTags);
    expect(requests('updateNoteFields')).toHaveLength(0);
    const [, unusedFilename] = anki.media;
    expect(unusedFilename).not.toBe(originalFilename);
    expect(await connector.filterUnreferencedMedia(anki.media)).toEqual([unusedFilename]);
  });

  it('reports a conflict when a matched note is deleted while its image uploads', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
    connector.invalidateCache();

    const note = anki.notes[0];
    image.replace('replacement image');
    anki.onStoreMediaFile = () => {
      anki.notes = anki.notes.filter((entry) => entry.noteId !== note.noteId);
      anki.cards = anki.cards.filter((card) => card.note !== note.noteId);
    };
    requestUrl.mockClear();

    const result = await connector.syncCards(imageCards, 'mine.md');

    expect(result.cards).toEqual([
      {
        card: imageCards[0],
        status: 'conflict',
        deckName: 'Default',
        reason: 'changed in Anki',
      },
    ]);
    expect(anki.notes).toEqual([]);
    expect(requests('addNote')).toHaveLength(0);
    expect(requests('updateNoteFields')).toHaveLength(0);
  });

  it('protects a legacy note edited while its image uploads without a fingerprint', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
    connector.invalidateCache();

    const note = anki.notes[0];
    note.tags = note.tags.filter((tag) => !tag.startsWith(SYNC_HASH_TAG_PREFIX));
    const originalTags = [...note.tags];
    const editedBack = `Edited in Anki<br>${note.back}`;
    image.replace('replacement image');
    anki.onStoreMediaFile = () => {
      note.back = editedBack;
    };

    const result = await connector.syncCards(imageCards, 'mine.md');

    expect(result.cards).toEqual([
      {
        card: imageCards[0],
        status: 'conflict',
        deckName: 'Default',
        reason: 'changed in Anki',
      },
    ]);
    expect(note.back).toBe(editedBack);
    expect(note.tags).toEqual(originalTags);
    expect(requests('updateNoteFields')).toHaveLength(0);
    expect(requests('updateNoteTags')).toHaveLength(0);
  });

  it('fails closed when a note is retagged to another source during its upload', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('added');
    connector.invalidateCache();

    const note = anki.notes[0];
    const foreignTag = sourceTag('other.md');
    const editedBack = note.back;
    image.replace('replacement image');
    anki.onStoreMediaFile = () => {
      note.tags = ['panda-zap', foreignTag];
    };

    const result = await connector.syncCards(imageCards, 'mine.md');

    expect(result.cards).toEqual([
      {
        card: imageCards[0],
        status: 'skipped-existing',
        deckName: 'Default',
        reason: 'matches a note from another source',
      },
    ]);
    expect(note.tags).toEqual(['panda-zap', foreignTag]);
    expect(note.back).toBe(editedBack);
    expect(requests('updateNoteFields')).toHaveLength(0);
    expect(requests('updateNoteTags')).toHaveLength(0);
  });

  it('fails closed when a legacy note becomes ambiguous during its upload', async () => {
    const image = localImage(['mine.md']);
    const connector = new AnkiConnector(deckSettings, image.app);
    const legacy = legacySourceTag('mine.md');
    const anki = installFakeAnki(requestUrl, {
      notes: [{ noteId: 11, front: 'Q', back: 'A', tags: ['panda-zap', legacy], cards: [11] }],
      cards: [{ cardId: 11, note: 11, deckName: 'Default' }],
    });
    anki.onStoreMediaFile = () => {
      connector.updateSettings({
        ...deckSettings,
        unresolvedLegacyTags: [legacy.toLowerCase()],
      });
    };

    const result = await connector.syncCards(imageCards, 'mine.md');

    expect(result.cards).toEqual([
      {
        card: imageCards[0],
        status: 'skipped-existing',
        deckName: 'Default',
        reason: 'uncertain source ownership',
      },
    ]);
    expect(anki.notes[0].tags).toEqual(['panda-zap', legacy]);
    expect(anki.notes[0].back).toBe('A');
    expect(requests('updateNoteFields')).toHaveLength(0);
    expect(requests('updateNoteTags')).toHaveLength(0);
  });

  it('keeps edited media and uses the actual filename Anki returns for a shared image', async () => {
    const image = localImage();
    const connector = new AnkiConnector(deckSettings, image.app);
    const anki = installFakeAnki(requestUrl);
    const cards = [
      { question: 'Q1', answer: 'A1', image: 'image.png' },
      { question: 'Q2', answer: 'A2', image: 'image.png' },
    ];
    expect((await connector.syncCards(cards, 'mine.md')).cards.map((card) => card.status)).toEqual([
      'added',
      'added',
    ]);
    connector.invalidateCache();

    image.replace('replacement image');
    const replacementData = Buffer.from('replacement image').toString('base64');
    const requested = sanitizeMediaFilename(
      'image.png',
      'mine.md',
      'assets/topic/image.png',
      replacementData
    );
    const editedData = Buffer.from('edited in Anki').toString('base64');
    anki.media.push(requested);
    anki.mediaContents.set(requested, editedData);
    requestUrl.mockClear();

    const result = await connector.syncCards(cards, 'mine.md');

    expect(result.cards.map((card) => card.status)).toEqual(['updated', 'updated']);
    const stores = requests('storeMediaFile');
    expect(stores).toHaveLength(2);
    expect(stores.every((request) => request.params?.deleteExisting === false)).toBe(true);
    const dot = requested.lastIndexOf('.');
    const sha1 = createHash('sha1').update(Buffer.from(replacementData, 'base64')).digest('hex');
    const actual = `${requested.slice(0, dot)}-${sha1}${requested.slice(dot)}`;
    expect(anki.media).toContain(actual);
    expect(anki.mediaContents.get(requested)).toBe(editedData);
    for (const note of anki.notes) expect(note.back).toContain(`src="${actual}"`);
    expect(await connector.filterUnreferencedMedia([requested, actual])).toEqual([requested]);

    connector.invalidateCache();
    expect((await connector.analyzeSyncOperation(cards, 'mine.md')).cardsToUpdate).toEqual([]);
    const updatedBefore = requests('updateNoteFields').length;
    expect((await connector.syncCards(cards, 'mine.md')).cards.map((card) => card.status)).toEqual([
      'skipped-identical',
      'skipped-identical',
    ]);
    expect(requests('storeMediaFile')).toHaveLength(2);
    expect(requests('updateNoteFields')).toHaveLength(updatedBefore);
  });

  it('migrates a legacy image reference without rewriting or deleting its path-only file', async () => {
    const connector = new AnkiConnector(deckSettings, localImage().app);
    const legacyFilename = 'pandazap_00000010000002_image.png';
    const anki = installFakeAnki(requestUrl, {
      notes: [
        {
          noteId: 11,
          front: 'Q',
          back: `A<br><img src="${legacyFilename}">`,
          tags: ['panda-zap', sourceTag('mine.md')],
          cards: [12],
        },
      ],
      cards: [{ cardId: 12, note: 11, deckName: 'Default' }],
      media: [legacyFilename],
    });

    expect(
      (await connector.analyzeSyncOperation(imageCards, 'mine.md')).cardsToUpdate
    ).toHaveLength(1);
    expect((await connector.syncCards(imageCards, 'mine.md')).cards[0].status).toBe('updated');
    const [, newFilename] = anki.media;
    expect(anki.notes[0].back).toBe(`A<br><img src="${newFilename}">`);
    expect(await connector.getPluginMediaFiles()).toEqual([legacyFilename, newFilename]);
    expect(await connector.filterUnreferencedMedia([legacyFilename, newFilename])).toEqual([
      legacyFilename,
    ]);
  });

  it('reuses the analysis deck cache during sync', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const mineSourceTag = sourceTag('mine.md');
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') {
        // The source-scoped deletion lookup sees nothing to delete here, so the
        // deck cache stays the only notesInfo lookup.
        const query = queryOf(request);
        return response(query.endsWith(pluginNoteQuery({ sourceTag: mineSourceTag })) ? [] : [11]);
      }
      if (request.action === 'notesInfo') return response([note(11, 'Q', 'A', [mineSourceTag])]);
      if (request.action === 'updateNoteTags') return response(null);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.analyzeSyncOperation(cards, 'mine.md');
    const result = await connector.syncCards(cards, 'mine.md');

    expect(formatSyncResult(result)).toEqual(['Skipped (already up-to-date): Q -> Default']);
    expect(deckLookups('Default')).toHaveLength(1);
    // The deck read is reused, plus one targeted re-read of the matched note.
    expect(requests('notesInfo')).toHaveLength(2);
  });

  it('refreshes the cached deck when the connection port changes', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([]);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.analyzeSyncOperation(cards, 'mine.md');
    connector.updateSettings({ ...deckSettings, ankiConnectPort: 8766 });
    await connector.analyzeSyncOperation(cards, 'mine.md');

    expect(deckLookups('Default')).toHaveLength(2);
  });

  it('refreshes the cached deck when deck settings change', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([]);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.analyzeSyncOperation(cards, 'mine.md');
    connector.updateSettings({ ...deckSettings, defaultDeck: 'Renamed' });
    await connector.analyzeSyncOperation(cards, 'mine.md');

    expect(deckLookups('Default')).toHaveLength(1);
    expect(deckLookups('Renamed')).toHaveLength(1);
  });

  it('keeps the cached deck when unrelated settings change', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([]);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.analyzeSyncOperation(cards, 'mine.md');
    connector.updateSettings({ ...deckSettings, questionWord: 'Question' });
    await connector.analyzeSyncOperation(cards, 'mine.md');

    expect(deckLookups('Default')).toHaveLength(1);
  });

  it('refreshes the cached deck after an explicit invalidation', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([]);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.analyzeSyncOperation(cards, 'mine.md');
    connector.invalidateCache();
    await connector.analyzeSyncOperation(cards, 'mine.md');

    expect(deckLookups('Default')).toHaveLength(2);
  });

  it('re-queries Anki after the caller invalidates the cache following a sync run', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const mineSourceTag = sourceTag('mine.md');
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([11]);
      if (request.action === 'notesInfo') return response([note(11, 'Q', 'A', [mineSourceTag])]);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.syncCards(cards, 'mine.md');
    // main.ts clears the cache once after syncCardsToAnki returns.
    connector.invalidateCache();
    await connector.syncCards(cards, 'mine.md');

    expect(deckLookups('Default')).toHaveLength(2);
    // Two deck reads plus one targeted re-read per sync run.
    expect(requests('notesInfo')).toHaveLength(4);
  });

  it('keeps one deck lookup across a shared-deck batch', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const request = parseRequest(options.body);
      if (request.action === 'version') return response(6);
      if (request.action === 'findNotes') return response([]);
      if (request.action === 'addNote') return response(1);
      throw new Error(`Unexpected action: ${request.action}`);
    });

    const content = 'Deck:: Shared\nQ: Q\nA: A';
    const cards = [{ question: 'Q', answer: 'A' }];
    await connector.syncCards(cards, 'one.md', content);
    await connector.syncCards(cards, 'two.md', content);

    expect(deckLookups('Shared')).toHaveLength(1);
    expect(requests('addNote')).toHaveLength(2);
  });

  it('does not retry a non-idempotent request after a network error', async () => {
    requestUrl.mockRejectedValue(new TypeError('Failed to fetch'));
    const connector = new AnkiConnector(settings, app);
    const request = (
      connector as unknown as {
        ankiConnectRequest(action: string): Promise<unknown>;
      }
    ).ankiConnectRequest('addNote');

    await expect(request).rejects.toThrow('Failed to fetch');
    expect(requestUrl).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-idempotent request once the timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockImplementation(() => never());
      const connector = new AnkiConnector(settings, app);
      const request = (
        connector as unknown as {
          ankiConnectRequest(action: string): Promise<unknown>;
        }
      ).ankiConnectRequest('addNote');
      const rejection = expect(request).rejects.toThrow(
        /Anki Connect request "addNote" timed out after 5000 ms.*Anki is running/
      );

      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      await rejection;
      expect(requestUrl).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the request timeout timer after a successful response', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockResolvedValue(response(6));
      const connector = new AnkiConnector(settings, app);
      const result = await (
        connector as unknown as {
          ankiConnectRequest(action: string): Promise<unknown>;
        }
      ).ankiConnectRequest('version');

      expect(result).toBe(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries an idempotent read after a timeout', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockImplementationOnce(() => never()).mockResolvedValueOnce(response([1]));
      const connector = new AnkiConnector(settings, app);
      const request = (
        connector as unknown as {
          ankiConnectRequest(action: string, params?: Record<string, unknown>): Promise<unknown>;
        }
      ).ankiConnectRequest('findNotes', { query: 'deck:"Default"' });

      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_BASE_MS * 2);

      await expect(request).resolves.toEqual([1]);
      expect(requestUrl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports progress for every processed card', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([]);
      if (action === 'addNote') return response(1);
      throw new Error(`Unexpected action: ${action}`);
    });
    const cards = [1, 2, 3].map((n) => ({ question: `Q${n}`, answer: 'A' }));
    const progress: Array<[number, number]> = [];

    const result = await new AnkiConnector(settings, app).syncCards(
      cards,
      'mine.md',
      undefined,
      false,
      undefined,
      false,
      {
        onProgress: (done, total) => progress.push([done, total]),
      }
    );

    expect(progress).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(result.cards).toHaveLength(3);
  });

  it('stops before the next card when the run is cancelled', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([]);
      if (action === 'addNote') return response(1);
      throw new Error(`Unexpected action: ${action}`);
    });
    const cards = [1, 2, 3].map((n) => ({ question: `Q${n}`, answer: 'A' }));
    const abort = { cancelled: false };

    const result = await new AnkiConnector(settings, app).syncCards(
      cards,
      'mine.md',
      undefined,
      false,
      undefined,
      false,
      {
        abort,
        onProgress: (done) => {
          if (done === 1) abort.cancelled = true;
        },
      }
    );

    expect(requests('addNote')).toHaveLength(1);
    expect(result.cards).toEqual([{ card: cards[0], status: 'added', deckName: 'mine' }]);
  });

  it('does not delete notes when cancellation lands before the deletion', async () => {
    requestUrl.mockImplementation(async (options: { body: string }) => {
      const action = parseRequest(options.body).action;
      if (action === 'version') return response(6);
      if (action === 'createDeck') return response(1);
      if (action === 'findNotes') return response([]);
      if (action === 'addNote') return response(1);
      throw new Error(`Unexpected action: ${action}`);
    });
    const abort = { cancelled: false };
    const card = { question: 'Q', answer: 'A' };

    const result = await new AnkiConnector(settings, app).syncCards(
      [card],
      'mine.md',
      'Q: Q\nA: A',
      true,
      [deletionCandidate(11)],
      false,
      {
        abort,
        onProgress: (done, total) => {
          if (done === total) abort.cancelled = true;
        },
      }
    );

    expect(requests('deleteNotes')).toHaveLength(0);
    expect(result.deletion).toBeUndefined();
    expect(result.cards).toEqual([{ card, status: 'added', deckName: 'mine' }]);
  });

  it('detects an Anki edit made after the analysis instead of rewriting the stale snapshot', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const anki = installFakeAnki(requestUrl);
    const card = { question: 'Q', answer: 'A' };
    const content = 'Q: Q\nA: A';

    await connector.syncCards([card], 'mine.md', content);
    connector.invalidateCache();
    const note = anki.notes[0];

    // The dialog analyses the unchanged card, so nothing is reported to update.
    const analysis = await connector.analyzeSyncOperation([card], 'mine.md', content);
    expect(analysis.cardsToUpdate).toEqual([]);
    expect(analysis.cardsInConflict).toEqual([]);

    // The user then edits the note in Anki while the dialog sits open.
    note.back = 'Edited in Anki';
    note.tags = [
      ...note.tags.filter((tag) => !tag.startsWith(SYNC_HASH_TAG_PREFIX)),
      `${SYNC_HASH_TAG_PREFIX}edited`,
    ];
    const tagsBefore = [...note.tags];
    anki.requests.length = 0;

    const result = await connector.syncCards([card], 'mine.md', content);

    expect(result.cards).toEqual([
      { card, status: 'conflict', deckName: 'Default', reason: 'changed in Anki' },
    ]);
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteFields');
    expect(anki.requests.map((request) => request.action)).not.toContain('updateNoteTags');
    expect(note.back).toBe('Edited in Anki');
    expect(note.tags).toEqual(tagsBefore);
  });

  it('keeps a note cache per deck across an interleaved analysis and sync', async () => {
    const connector = new AnkiConnector(settings, app);
    const anki = installFakeAnki(requestUrl);
    const card = { question: 'Q', answer: 'A' };

    await connector.syncCards([card], 'a/one.md');
    await connector.syncCards([card], 'b/two.md');
    connector.invalidateCache();
    expect(anki.notes).toHaveLength(2);

    // Both notes are analysed before either is synced, as a batch would do.
    await connector.analyzeSyncOperation([card], 'a/one.md');
    await connector.analyzeSyncOperation([card], 'b/two.md');

    // One fresh deck read per analysis; the syncs must reuse both caches rather
    // than re-read a clobbered one and add a duplicate note.
    const oneReads = deckLookups('a::one').length;
    const twoReads = deckLookups('b::two').length;

    const [first, second] = await Promise.all([
      connector.syncCards([card], 'a/one.md'),
      connector.syncCards([card], 'b/two.md'),
    ]);

    expect(first.cards).toEqual([{ card, status: 'skipped-identical', deckName: 'a::one' }]);
    expect(second.cards).toEqual([{ card, status: 'skipped-identical', deckName: 'b::two' }]);

    const again = await connector.syncCards([card], 'a/one.md');
    expect(again.cards).toEqual([{ card, status: 'skipped-identical', deckName: 'a::one' }]);

    // Each deck stays cached, so no run re-reads it or adds a duplicate note.
    expect(deckLookups('a::one')).toHaveLength(oneReads);
    expect(deckLookups('b::two')).toHaveLength(twoReads);
    expect(requests('addNote')).toHaveLength(2);
    expect(anki.notes).toHaveLength(2);
  });

  it('creates the deck named by an override even when note-based decks are off', async () => {
    const connector = new AnkiConnector(deckSettings, app);
    const anki = installFakeAnki(requestUrl);
    const card = { question: 'Hola', answer: 'Hello' };

    const result = await connector.syncCards(
      [card],
      'mine.md',
      '---\ndeck: Spanish\n---\nQ: Hola\nA: Hello'
    );

    expect(result.cards).toEqual([{ card, status: 'added', deckName: 'Spanish' }]);
    expect(requests('createDeck').map((request) => request.params)).toEqual([{ deck: 'Spanish' }]);
    expect(requests('addNote')[0].params?.note).toMatchObject({ deckName: 'Spanish' });
    expect(anki.cards[0].deckName).toBe('Spanish');
  });

  it('reports a failed source-tag migration after the deck already moved', async () => {
    const connector = new AnkiConnector(settings, app);
    const oldTag = sourceTag('folder/note.md');
    const newTag = sourceTag('other/renamed.md');
    const anki = installFakeAnki(requestUrl, {
      notes: [{ noteId: 11, front: 'Q', back: 'A', tags: ['panda-zap', oldTag], cards: [11] }],
      cards: [{ cardId: 11, note: 11, deckName: 'folder::note' }],
    });
    anki.failActions.add('updateNoteTags');

    await expect(
      connector.migrateSourceTag('folder/note.md', 'other/renamed.md', 'Q: Q\nA: A')
    ).rejects.toThrow('updateNoteTags failed');

    // The deck move happened first, so a retry still finds the note by its old
    // tag; nothing claims the tags moved to the new path.
    expect(requests('changeDeck').map((request) => request.params)).toEqual([
      { cards: [11], deck: 'other::renamed' },
    ]);
    expect(anki.cards[0].deckName).toBe('other::renamed');
    expect(anki.notes[0].tags).toEqual(['panda-zap', oldTag]);
    expect(anki.notes[0].tags).not.toContain(newTag);
  });

  it('migrates literal hashed and legacy tags without matching a wildcard lookalike', async () => {
    const path = 'Topic (draft)_1.md';
    const deckName = 'Topic (draft)_1';
    const hashed = sourceTag(path);
    const legacy = legacySourceTag(path);
    const lookalike = hashed.replace(/_/g, 'X');
    const renamed = 'renamed.md';
    const tags = [hashed, legacy, lookalike, legacy];
    const anki = installFakeAnki(requestUrl, {
      notes: tags.map((tag, index) => ({
        noteId: index + 1,
        tags: ['panda-zap', tag],
        front: 'Q',
        back: 'A',
        cards: [index + 1],
      })),
      cards: [deckName, deckName, deckName, 'Topic (draft)X1'].map((name, index) => ({
        cardId: index + 1,
        note: index + 1,
        deckName: name,
      })),
    });

    const connector = new AnkiConnector(settings, appWithMarkdownPaths([renamed]));
    // The lookalike tag and deck are never matched. Both legacy notes share
    // the same Front, so the cross-deck legacy search cannot prove either one
    // and leaves them in Anki as possible orphans.
    expect(await connector.migrateSourceTag(path, renamed, 'Q: Q\nA: A')).toEqual({
      migrated: 1,
      unresolvedLegacy: true,
    });
    expect(anki.notes.map(({ tags }) => tags)).toEqual(
      [sourceTag(renamed), legacy, lookalike, legacy].map((tag) => ['panda-zap', tag])
    );
    expect(anki.cards.map(({ deckName }) => deckName)).toEqual([
      'renamed',
      deckName,
      deckName,
      'Topic (draft)X1',
    ]);
  });

  it('does not retag or move a note with only descendant source tags', async () => {
    const path = 'Topic (draft)_1.md';
    const tags = ['panda-zap', `${sourceTag(path)}::Child`, `${legacySourceTag(path)}::Child`];
    const anki = installFakeAnki(requestUrl, {
      notes: [{ noteId: 11, front: 'Q', back: 'A', tags, cards: [11] }],
      cards: [{ cardId: 11, note: 11, deckName: 'Topic (draft)_1' }],
    });

    const connector = new AnkiConnector(settings, app);
    expect(await connector.migrateSourceTag(path, 'renamed.md', 'Q: Q\nA: A')).toEqual({
      migrated: 0,
      unresolvedLegacy: false,
    });
    expect(requests('notesInfo').map(({ params }) => params?.notes)).toEqual([[11]]);
    expect(requests('updateNoteTags')).toEqual([]);
    expect(requests('changeDeck')).toEqual([]);
    expect(anki.notes[0].tags).toEqual(tags);
  });
});
