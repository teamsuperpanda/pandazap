import { App, TFile } from 'obsidian';
import {
  AnkiCard,
  PandaZapSettings,
  SyncAnalysis,
  CardSyncInfo,
  AnkiNoteInfo,
  AnkiCardInfo,
  NoteCacheEntry,
  AnkiConnectionState,
  SyncCardResult,
  SyncResult,
  SyncRunOptions,
  SourceTagMigrationResult,
  describeConnection,
} from './types';
import {
  ANKI_CONNECT_VERSION,
  PLUGIN_TAG,
  SYNC_HASH_TAG_PREFIX,
  MEDIA_FILENAME_PREFIX,
  REQUEST_TIMEOUT_MS,
} from '../constants';
import { buildAnkiConnectUrl } from '../settings';
import {
  parseCardsInfo,
  parseDeckId,
  parseMediaName,
  parseNoteId,
  parseNoteIds,
  parseNotesInfo,
  parseNullResult,
  parseStringArray,
  parseVersion,
} from './ankiResponses';
import { extractQACardsFromText } from './extractionUtils';
import { deckNameFromPath, resolveDeckName } from './deckNaming';
import {
  canUseLegacySourceTag,
  eligibleSourceTags,
  legacySourceTag,
  sourceTag,
  sourceTagOwnership,
  sourceTags,
  type SourceTagContext,
} from './sourceTags';
import { parseNoteHeader } from './noteHeader';
import { fieldsMatch, normalizeField, normalizeHtmlField } from './fieldComparison';
import { stableHash } from './hashUtils';
import { AnkiConnectClient, isNetworkError, isTimeoutError } from './AnkiConnectClient';
import {
  resolveImageSource,
  readImageFileToBase64,
  downloadImageToBase64,
  extractMediaFilenames,
  getStoredMediaFilename,
  getStoredMediaFilenameForSource,
} from './imageUtils';

export class AnkiConnector {
  private settings: PandaZapSettings;
  private app: App;
  private noteCaches = new Map<string, Map<string, NoteCacheEntry[]>>();
  private cacheKey: string;
  private client: AnkiConnectClient;
  private clientEndpoint: string;

  constructor(
    settings: PandaZapSettings,
    app: App,
    private readonly reportAmbiguousLegacy?: (notePath: string) => void
  ) {
    this.settings = settings;
    this.app = app;
    this.cacheKey = cacheKeyFor(settings);
    this.clientEndpoint = buildAnkiConnectUrl(settings);
    this.client = new AnkiConnectClient(this.clientEndpoint);
  }

  /**
   * Update settings, keeping cached notes unless the connection or deck
   * targeting changed. Callers that need a guaranteed fresh read use
   * {@link invalidateCache}.
   */
  updateSettings(newSettings: PandaZapSettings): void {
    const nextCacheKey = cacheKeyFor(newSettings);
    const cacheStillValid = nextCacheKey === this.cacheKey;
    this.settings = newSettings;
    this.cacheKey = nextCacheKey;
    if (!cacheStillValid) this.invalidateCache();
  }

  /** The transport keeps the endpoint it was built with, so follow the settings. */
  private clientForCurrentEndpoint(): AnkiConnectClient {
    const endpoint = buildAnkiConnectUrl(this.settings);
    if (endpoint !== this.clientEndpoint) {
      this.clientEndpoint = endpoint;
      this.client = new AnkiConnectClient(endpoint);
    }
    return this.client;
  }

  /** Drop cached notes so the next lookup re-reads Anki. */
  invalidateCache(): void {
    this.noteCaches.clear();
  }

  async testConnection(): Promise<AnkiConnectionState> {
    try {
      const version = await this.clientForCurrentEndpoint().request('version', undefined, {
        parse: parseVersion,
      });
      if (version < ANKI_CONNECT_VERSION) return { status: 'version-too-old', version };
      return { status: 'ok', version };
    } catch (e: unknown) {
      if (isTimeoutError(e)) {
        console.warn('PandaZap: connection test timed out', e);
        return { status: 'unreachable', detail: `Timed out after ${REQUEST_TIMEOUT_MS} ms.` };
      }
      if (isNetworkError(e)) return { status: 'unreachable' };
      console.warn('PandaZap: connection test failed', e);
      return { status: 'protocol-error' };
    }
  }

  /**
   * Every deck name Anki knows, for the settings picker. Read-only, so the
   * shared request helper retries it on a network error or timeout.
   */
  async listDeckNames(): Promise<string[]> {
    return this.listNames('deckNames', 'deck');
  }

  /** Every note type (model) name Anki knows, for the settings picker. */
  async listModelNames(): Promise<string[]> {
    return this.listNames('modelNames', 'note type');
  }

  private async listNames(action: 'deckNames' | 'modelNames', label: string): Promise<string[]> {
    return parseStringArray(await this.ankiConnectRequest(action), `${label} names`);
  }

  async analyzeSyncOperation(
    cards: readonly AnkiCard[],
    notePath?: string,
    noteContent?: string,
    skipConnectionTest: boolean = false
  ): Promise<SyncAnalysis> {
    const analysis: SyncAnalysis = {
      cardsToAdd: [],
      cardsToUpdate: [],
      cardsToDelete: [],
      cardsInConflict: [],
      totalCards: cards.length,
    };

    if (!skipConnectionTest) {
      const connection = await this.testConnection();
      if (connection.status !== 'ok') {
        throw new Error(describeConnection(connection, ANKI_CONNECT_VERSION));
      }
    }

    const deckName = this.getDeckName(notePath, noteContent);
    let legacyIsUnique: boolean | undefined;
    const isUniqueLegacyPath = (path: string) => (legacyIsUnique ??= this.isUniqueLegacyPath(path));
    let ambiguousLegacy = false;

    for (const card of cards) {
      await this.prefetchNotesForDeck(deckName);
      const existingEntry = this.selectCacheEntry(
        this.noteCaches.get(deckName)?.get(normalizeField(card.question)),
        deckName,
        notePath,
        noteContent,
        isUniqueLegacyPath
      );
      if (existingEntry === 'ambiguous') {
        ambiguousLegacy = true;
        continue;
      }
      // Another note already holds this Front. Real Anki rejects a second note
      // with the same Front, so never offer to add one or touch the foreign note.
      if (existingEntry === 'foreign') continue;

      if (existingEntry) {
        try {
          const ni = existingEntry.raw;
          const front = (ni?.fields?.Front?.value ?? '').trim();
          const back = (ni?.fields?.Back?.value ?? '').trim();
          const qTrim = (card.question || '').trim();

          let match = false;

          if (fieldsMatch(front, qTrim)) {
            if (card.image) {
              const storedFilename = notePath
                ? getStoredMediaFilename(this.app, card.image, notePath)
                : null;
              const expectedBack = storedFilename
                ? card.answer
                  ? `${card.answer}<br><img src="${storedFilename}">`
                  : `<img src="${storedFilename}">`
                : card.answer;
              match = Boolean(storedFilename) && fieldsMatch(back, expectedBack || '');
            } else {
              const aTrim = (card.answer || '').trim();
              if (fieldsMatch(back, aTrim)) {
                match = true;
              }
            }
          }

          if (match) {
            continue;
          } else {
            const cardSyncInfo: CardSyncInfo = {
              card,
              deckName,
              existingCardId: existingEntry.noteId,
            };
            if (
              this.isExternallyEdited(existingEntry, front, back) &&
              !this.settings.overwriteAnkiEdits
            ) {
              analysis.cardsInConflict.push(cardSyncInfo);
            } else {
              analysis.cardsToUpdate.push(cardSyncInfo);
            }
          }
        } catch (e: unknown) {
          console.warn('PandaZap: failed to compare note info', e);
          throw e;
        }
      } else {
        analysis.cardsToAdd.push({ card, deckName });
      }
    }

    // Deletion is scoped by the plugin tag and the note's source tag, so it
    // applies to the shared default deck as well as to note-based decks.
    if (notePath) {
      const deletion = await this.collectOwnedDeletionTargets(
        cards,
        notePath,
        deckName,
        noteContent,
        isUniqueLegacyPath
      );
      if (deletion.ambiguousLegacy) ambiguousLegacy = true;
      for (const target of deletion.targets) {
        const front = target.front;
        const back = target.back;
        const delCard = { question: front, answer: back };
        analysis.cardsToDelete.push({
          card: delCard,
          deckName,
          existingCardId: target.note.noteId,
          externallyEdited: this.isExternallyEdited(target.note, front, back),
        });
      }
      if (ambiguousLegacy) this.reportAmbiguousLegacy?.(notePath);
    }

    return analysis;
  }

  /**
   * Anki notes that are stale for this source note, after checking their
   * ownership again against the live collection. Used both by the preview and
   * by a confirmed deletion, so a note retagged between them is never deleted.
   */
  private async collectOwnedDeletionTargets(
    cards: readonly AnkiCard[],
    notePath: string,
    deckName: string,
    noteContent?: string,
    isUniqueLegacyPath = (path: string) => this.isUniqueLegacyPath(path)
  ): Promise<{
    targets: Array<{ note: AnkiNoteInfo; front: string; back: string }>;
    ambiguousLegacy: boolean;
  }> {
    const expectedTags = sourceTags(notePath);
    const allowLegacy =
      cards.length > 0 &&
      canUseLegacySourceTag(this.sourceTagContext(notePath, deckName, noteContent));
    const extractedQuestions = new Set(cards.map((c) => normalizeField(c.question || '')));
    const targets: Array<{ note: AnkiNoteInfo; front: string; back: string }> = [];
    let ambiguousLegacy = false;

    const findNotes = async (query: string): Promise<number[]> => {
      return parseNoteIds(await this.ankiConnectRequest('findNotes', { query }));
    };

    const tagsInPlay = allowLegacy ? expectedTags : [expectedTags[0]];
    const noteIds = new Set<number>();
    for (const tag of tagsInPlay) {
      // An emptied note may have lost its `Deck::` line or had the default deck
      // changed, so a deck filter would hide the notes it still owns. Its exact
      // source tag is unique per note and safe to match across decks; the
      // legacy tag can be shared, so it stays out of this path.
      const query =
        cards.length === 0
          ? `tag:${PLUGIN_TAG} tag:${tag}`
          : `deck:"${deckName}" tag:${PLUGIN_TAG} tag:${tag}`;
      for (const noteId of await findNotes(query)) noteIds.add(noteId);
    }

    if (noteIds.size > 0) {
      const notesInfo = parseNotesInfo(
        await this.ankiConnectRequest('notesInfo', { notes: [...noteIds] })
      );

      for (const ni of notesInfo) {
        try {
          const ownership = sourceTagOwnership(ni.tags, expectedTags);
          if (!ownership || (ownership === 'legacy' && !allowLegacy)) continue;
          if (ownership === 'legacy' && !isUniqueLegacyPath(notePath)) {
            ambiguousLegacy = true;
            continue;
          }
          const front = ni.fields?.Front?.value?.trim() ?? '';
          const back = ni.fields?.Back?.value?.trim() ?? '';
          if (front && !extractedQuestions.has(normalizeField(front))) {
            targets.push({ note: ni, front, back });
          }
        } catch (e: unknown) {
          console.warn('PandaZap: error processing note for deletion', e);
        }
      }
    }
    return { targets, ambiguousLegacy };
  }

  async syncCards(
    cards: readonly AnkiCard[],
    notePath?: string,
    noteContent?: string,
    deleteConfirmed: boolean = false,
    confirmedDeletionIds?: readonly number[],
    skipConnectionTest: boolean = false,
    runOptions?: SyncRunOptions
  ): Promise<SyncResult> {
    if (!skipConnectionTest) {
      const connection = await this.testConnection();
      if (connection.status !== 'ok') {
        throw new Error(describeConnection(connection, ANKI_CONNECT_VERSION));
      }
    }

    const results: SyncCardResult[] = [];
    const deckName = this.getDeckName(notePath, noteContent);
    const totalCards = cards.length;
    let processedCards = 0;
    let ambiguousLegacy = false;
    runOptions?.onProgress?.(processedCards, totalCards);

    const isCancelled = () => runOptions?.abort?.cancelled === true;
    // Silent sync never overwrites an edit made in Anki, even when the setting allows it.
    const skipConflicts = runOptions?.skipConflicts === true;

    // A note path or a header override can name a deck that does not exist yet,
    // and addNote refuses to create it, so make the target once per run. The
    // shared default deck is assumed to exist and is not created per note.
    const needsDeckCreation =
      this.settings.useNoteBased || this.deckOverrideFor(noteContent) !== undefined;
    if (needsDeckCreation && notePath && cards.length > 0 && !isCancelled()) {
      try {
        parseDeckId(
          await this.ankiConnectRequest('createDeck', {
            deck: deckName,
          })
        );
      } catch (e: unknown) {
        console.warn('PandaZap: deck creation error', e);
      }
    }

    for (const card of cards) {
      // Checked between cards so a cancel stops before the next Anki mutation.
      if (isCancelled()) break;
      try {
        if (!card.answer && !card.image) {
          results.push({ card, status: 'failed', reason: 'missing answer and image' });
          continue;
        }

        let finalBack = card.answer;
        if (card.image && notePath) {
          try {
            const storedFilename = await this.uploadImageToAnki(card.image, notePath);
            if (storedFilename) {
              if (finalBack) {
                finalBack += `<br><img src="${storedFilename}">`;
              } else {
                finalBack = `<img src="${storedFilename}">`;
              }
            }
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : 'Unknown error';
            results.push({ card, status: 'image-failed', reason: msg });
            continue;
          }
        }

        const updateStatus = await this.updateExistingCard(
          card,
          deckName,
          finalBack,
          notePath,
          noteContent,
          skipConflicts
        );

        if (updateStatus.status === 'updated') {
          results.push({ card, status: 'updated', deckName });
        } else if (updateStatus.status === 'identical') {
          results.push({ card, status: 'skipped-identical', deckName });
        } else if (updateStatus.status === 'conflict') {
          results.push({ card, status: 'conflict', deckName, reason: 'changed in Anki' });
        } else if (updateStatus.status === 'source-conflict') {
          ambiguousLegacy = true;
          results.push({
            card,
            status: 'skipped-existing',
            deckName,
            reason: 'uncertain source ownership',
          });
        } else if (updateStatus.status === 'foreign-match') {
          results.push({
            card,
            status: 'skipped-existing',
            deckName,
            reason: 'matches a note from another source',
          });
        } else {
          try {
            parseNoteId(
              await this.ankiConnectRequest('addNote', {
                note: {
                  deckName: deckName,
                  modelName: this.settings.noteType,
                  fields: {
                    Front: card.question,
                    Back: finalBack,
                  },
                  tags: [
                    'panda-zap',
                    'obsidian',
                    ...(notePath ? [sourceTag(notePath)] : []),
                    this.syncTagFor(card.question, finalBack),
                  ],
                },
              }),
              'note ID from addNote'
            );
            results.push({ card, status: 'added', deckName });
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message.toLowerCase() : '';
            if (msg.includes('duplicate') || msg.includes('cannot create note')) {
              results.push({
                card,
                status: 'skipped-existing',
                deckName,
                reason: 'Anki already has a note with this Front',
              });
            } else {
              throw err;
            }
          }
        }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'Unknown error';
        results.push({ card, status: 'failed', reason: msg });
      } finally {
        processedCards += 1;
        runOptions?.onProgress?.(processedCards, totalCards);
      }
    }

    const result: SyncResult = { cards: results };

    // A cancellation stops before a delete that has not started. Notes deleted
    // by an earlier note in a batch keep their result.
    if (deleteConfirmed && notePath && !isCancelled()) {
      try {
        let toDelete: number[] = [];
        if (confirmedDeletionIds) {
          const confirmed = [...new Set(confirmedDeletionIds)];
          if (confirmed.length > 0) {
            // Ownership can change while the dialog is open, so only delete
            // confirmed IDs that are still fresh, owned deletion candidates.
            const fresh = await this.collectOwnedDeletionTargets(
              cards,
              notePath,
              deckName,
              noteContent
            );
            if (fresh.ambiguousLegacy) ambiguousLegacy = true;
            const owned = new Set(fresh.targets.map(({ note }) => note.noteId));
            toDelete = confirmed.filter((id) => owned.has(id));
          }
        } else {
          const fresh = await this.collectOwnedDeletionTargets(
            cards,
            notePath,
            deckName,
            noteContent
          );
          if (fresh.ambiguousLegacy) ambiguousLegacy = true;
          toDelete = fresh.targets.map(({ note }) => note.noteId);
        }
        if (toDelete.length > 0) {
          parseNullResult(
            await this.ankiConnectRequest('deleteNotes', { notes: toDelete }),
            'delete result'
          );
          result.deletion = { deletedCount: toDelete.length, failed: false };
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        result.deletion = { deletedCount: 0, failed: true, reason: msg };
      }
    }

    if (ambiguousLegacy && notePath) this.reportAmbiguousLegacy?.(notePath);
    return result;
  }

  private async updateExistingCard(
    card: AnkiCard,
    deckName: string,
    backContentOverride?: string,
    notePath?: string,
    noteContent?: string,
    skipConflicts = false
  ): Promise<{
    status: 'updated' | 'identical' | 'conflict' | 'source-conflict' | 'foreign-match' | 'missing';
  }> {
    await this.prefetchNotesForDeck(deckName);
    const frontKey = normalizeField(card.question);
    let cached = this.selectCacheEntry(
      this.noteCaches.get(deckName)?.get(frontKey),
      deckName,
      notePath,
      noteContent
    );
    if (cached === 'ambiguous') return { status: 'source-conflict' };
    if (cached === 'foreign') return { status: 'foreign-match' };
    if (
      cached &&
      notePath &&
      sourceTagOwnership(cached.raw.tags, sourceTags(notePath)) === 'legacy'
    ) {
      // The preview may be stale: a newer hashed match or another legacy
      // candidate changes which note, if any, we can safely update.
      const live = await this.loadDeckNotes(deckName);
      cached = this.selectCacheEntry(live.get(frontKey), deckName, notePath, noteContent);
      if (cached === 'ambiguous') return { status: 'source-conflict' };
      if (cached === 'foreign') return { status: 'foreign-match' };
      if (!cached) return { status: 'source-conflict' };
    }

    const targetBack = backContentOverride !== undefined ? backContentOverride : card.answer;

    if (cached && notePath) {
      const noteId = cached.noteId;
      // Re-read this note first: an edit made in Anki while the dialog sat open
      // must still be detected, and its tag list must not be replaced from a
      // stale analysis snapshot.
      const [freshNote] = parseNotesInfo(
        await this.ankiConnectRequest('notesInfo', { notes: [noteId] })
      );
      if (!freshNote) return { status: 'missing' };
      const tags = sourceTags(notePath);
      const freshOwnership = sourceTagOwnership(freshNote.tags, tags);
      const cachedOwnership = sourceTagOwnership(cached.raw.tags, tags);
      if (
        freshNote.noteId !== noteId ||
        !freshOwnership ||
        (freshOwnership === 'legacy' &&
          (cachedOwnership !== 'legacy' || !this.isUniqueLegacyPath(notePath)))
      ) {
        return { status: 'source-conflict' };
      }
      const current: NoteCacheEntry = {
        noteId: freshNote.noteId,
        fields: freshNote.fields,
        raw: freshNote,
      };

      const front = (current.fields.Front?.value ?? '').trim();
      const back = (current.fields.Back?.value ?? '').trim();
      const qTrim = (card.question || '').trim();
      const aTrim = (targetBack || '').trim();

      if (fieldsMatch(front, qTrim) && fieldsMatch(back, aTrim)) {
        // The note already holds this content. Record the fingerprint so the
        // next edit made in Anki can be detected, without rewriting the fields.
        await this.ensureNoteTags(noteId, current, notePath, this.syncTagFor(front, back));
        return { status: 'identical' };
      }

      // The stored fingerprint records the Front and Back the plugin last
      // pushed. A different one means the note was edited directly in Anki.
      if (this.isExternallyEdited(current, front, back)) {
        if (skipConflicts || !this.settings.overwriteAnkiEdits) {
          // Skip the card and leave the note, its fields and its tag untouched.
          return { status: 'conflict' };
        }
      }

      parseNullResult(
        await this.ankiConnectRequest('updateNoteFields', {
          note: {
            id: noteId,
            fields: {
              Front: card.question,
              Back: targetBack,
            },
          },
        }),
        'note update result'
      );
      await this.ensureNoteTags(
        noteId,
        current,
        notePath,
        this.syncTagFor(card.question, targetBack)
      );
      return { status: 'updated' };
    }

    return { status: 'missing' };
  }

  /** Fingerprint tag recording the Front and Back the plugin last pushed. */
  private syncTagFor(front: string, back: string): string {
    return `${SYNC_HASH_TAG_PREFIX}${stableHash(`${normalizeHtmlField(front)}\n${normalizeHtmlField(back)}`)}`;
  }

  /**
   * True when a note carries a fingerprint that does not match its current
   * fields. A note without a fingerprint predates edit detection, so it is not
   * treated as edited; the next write records one.
   */
  private isExternallyEdited(
    note: AnkiNoteInfo | NoteCacheEntry,
    front: string,
    back: string
  ): boolean {
    const tags = 'raw' in note ? note.raw.tags : note.tags;
    const stored = tags?.find((tag) => tag.startsWith(SYNC_HASH_TAG_PREFIX));
    return stored !== undefined && stored !== this.syncTagFor(front, back);
  }

  /**
   * Picks the cached note that belongs to the source note. The Front field alone
   * is not unique: several notes can share a question, in note-based decks and
   * especially in one shared default deck, so ownership is decided by source tag.
   */
  private selectCacheEntry(
    entries: readonly NoteCacheEntry[] | undefined,
    deckName: string,
    notePath?: string,
    noteContent?: string,
    isUniqueLegacyPath = (path: string) => this.isUniqueLegacyPath(path)
  ): NoteCacheEntry | 'ambiguous' | 'foreign' | undefined {
    if (!entries?.length) return undefined;

    // Without a source note there is no ownership to match, so never claim a
    // note that may belong to another source.
    if (!notePath) return undefined;

    const tags = sourceTags(notePath);
    const exact = entries.find((entry) => sourceTagOwnership(entry.raw.tags, tags) === 'exact');
    if (exact) return exact;
    const legacy = entries.filter((entry) => sourceTagOwnership(entry.raw.tags, tags) === 'legacy');
    if (legacy.length > 0) {
      if (!canUseLegacySourceTag(this.sourceTagContext(notePath, deckName, noteContent))) {
        return 'ambiguous';
      }
      return legacy.length === 1 && isUniqueLegacyPath(notePath) ? legacy[0] : 'ambiguous';
    }
    // A note with this Front exists but belongs to someone else (or has no
    // source tag at all). Adding another would be rejected as a duplicate in
    // Anki, so fail closed instead of claiming it.
    return 'foreign';
  }

  /** The legacy normalization can collapse distinct paths without truncating. */
  private isUniqueLegacyPath(notePath: string, currentPath = notePath): boolean {
    const expectedTag = legacySourceTag(notePath).toLowerCase();
    if (this.settings.unresolvedLegacyTags.includes(expectedTag)) return false;
    if (
      this.settings.pendingTagMigrations.some(
        ({ fromPath }) =>
          fromPath !== notePath && legacySourceTag(fromPath).toLowerCase() === expectedTag
      )
    ) {
      return false;
    }
    // Do not use current deck overrides to disambiguate: they can have
    // changed since these legacy notes were last synced.
    let currentPathExists = false;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (file.path === currentPath) {
        currentPathExists = true;
      } else if (legacySourceTag(file.path).toLowerCase() === expectedTag) {
        return false;
      }
    }
    return currentPathExists;
  }

  /**
   * Makes the note carry the current source tag and exactly one fingerprint
   * tag. The old fingerprint is replaced, never accumulated.
   */
  private async ensureNoteTags(
    noteId: number,
    cached: NoteCacheEntry,
    notePath: string | undefined,
    syncTag: string
  ): Promise<void> {
    const currentTags = cached.raw.tags ?? [];
    const noteSourceTag = notePath ? sourceTag(notePath) : undefined;
    const withoutSyncTag = currentTags.filter((tag) => !tag.startsWith(SYNC_HASH_TAG_PREFIX));
    if (
      noteSourceTag &&
      !withoutSyncTag.some((tag) => tag.toLowerCase() === noteSourceTag.toLowerCase())
    ) {
      withoutSyncTag.push(noteSourceTag);
    }
    const tags = [...new Set([...withoutSyncTag, syncTag])];
    if (tags.length === currentTags.length && tags.every((tag, i) => tag === currentTags[i])) {
      return;
    }

    parseNullResult(
      await this.ankiConnectRequest('updateNoteTags', {
        note: noteId,
        tags,
      }),
      'tag update result'
    );
    cached.raw.tags = tags;
  }

  /**
   * Moves the notes saved under one vault path onto the source tag of another,
   * so a renamed or moved note keeps the Anki notes it already has.
   *
   * The hashed tag is unique per path, so those notes are migrated first and
   * always. The legacy tag is truncated to 80 characters and can be shared by
   * deep siblings, so it is searched only when a normal sync would trust it, in
   * the deck the old path targets, and a candidate is migrated only when it has
   * no other path's source tag and its `Front` uniquely matches a card of the
   * renamed note. When that proof fails nothing legacy is touched and the caller
   * is told those older cards may now be orphans.
   */
  async migrateSourceTag(
    fromPath: string,
    toPath: string,
    toContent?: string
  ): Promise<SourceTagMigrationResult> {
    const toTag = sourceTag(toPath);
    const hashedOldTag = sourceTag(fromPath);
    if (hashedOldTag === toTag) return { migrated: 0, unresolvedLegacy: false };
    const legacyOldTag = legacySourceTag(fromPath);
    // A rename does not edit the note, so the renamed file's content is also the
    // old content and its `Deck::` override applies to the old path.
    const oldDeck = this.getDeckName(fromPath, toContent);
    const newDeck = this.getDeckName(toPath, toContent);
    // Same rule a normal sync uses before trusting a truncated legacy tag.
    const searchLegacy = this.eligibleTags(fromPath, oldDeck, toContent).includes(legacyOldTag);

    const ownedIds = new Set(await this.findPluginNotes(`tag:${PLUGIN_TAG} tag:${hashedOldTag}`));
    // The deck override can change before a rename, leaving old legacy cards in
    // a shared deck the current content no longer names. Search every deck and
    // rely on the ownership proof below instead of a deck filter.
    const legacyIds = searchLegacy
      ? await this.findPluginNotes(`tag:${PLUGIN_TAG} tag:${legacyOldTag}`)
      : [];

    const allIds = [...new Set([...ownedIds, ...legacyIds])];
    if (allIds.length === 0) return { migrated: 0, unresolvedLegacy: false };

    const notesInfo = parseNotesInfo(await this.ankiConnectRequest('notesInfo', { notes: allIds }));

    const defaultDeckMode = !this.settings.useNoteBased && !this.deckOverrideFor(toContent);
    const migrationOptions = {
      oldDeck,
      newDeck,
      moveDeck: !defaultDeckMode && oldDeck !== newDeck,
      toTag,
      removeTags: [hashedOldTag, legacyOldTag],
    };

    // Trusted hashed notes are migrated before the legacy attempt, so a legacy
    // problem never leaves the note's current cards behind.
    const expectedTags = sourceTags(fromPath);
    const ownedNotes = notesInfo.filter(
      (note) => ownedIds.has(note.noteId) && sourceTagOwnership(note.tags, expectedTags) === 'exact'
    );
    let migrated = await this.applySourceTagMigration(ownedNotes, migrationOptions);

    const legacyCandidates = this.legacyOwnershipCandidates(
      notesInfo,
      legacyIds,
      hashedOldTag,
      legacyOldTag
    );
    if (legacyCandidates.length === 0) return { migrated, unresolvedLegacy: false };
    if (
      legacyCandidates.some((note) => sourceTagOwnership(note.tags, expectedTags) === 'legacy') &&
      !this.isUniqueLegacyPath(fromPath, toPath)
    ) {
      return { migrated, unresolvedLegacy: true };
    }

    const questions = this.noteQuestionKeys(toContent);
    const frontMatches = this.legacyFrontMatches(legacyCandidates, questions);
    // A question carried by more than one candidate cannot decide which note is
    // the renamed one's, so migrating any of them could hijack a sibling. A
    // candidate that is neither the note's own hashed note nor provably its by
    // Front is equally undecidable: it could be a stale card of this note.
    const ambiguous = [...frontMatches.values()].some((count) => count > 1);
    const undecidable = legacyCandidates.some(
      (note) =>
        !ownedIds.has(note.noteId) &&
        !questions.has(normalizeHtmlField(note.fields?.Front?.value ?? ''))
    );
    if (ambiguous || undecidable) return { migrated, unresolvedLegacy: true };

    const legacyTargets = legacyCandidates.filter(
      (note) =>
        !ownedIds.has(note.noteId) &&
        questions.has(normalizeHtmlField(note.fields?.Front?.value ?? ''))
    );
    migrated += await this.applySourceTagMigration(legacyTargets, migrationOptions);
    return { migrated, unresolvedLegacy: false };
  }

  /**
   * Notes the legacy tag could refer to: carrying the legacy tag and not
   * already claimed by another path's hashed tag.
   */
  private legacyOwnershipCandidates(
    notes: readonly AnkiNoteInfo[],
    legacyIds: readonly number[],
    hashedOldTag: string,
    legacyOldTag: string
  ): AnkiNoteInfo[] {
    const ids = new Set(legacyIds);
    return notes.filter((note) => {
      if (
        !ids.has(note.noteId) ||
        !note.tags?.some((tag) => tag.toLowerCase() === legacyOldTag.toLowerCase())
      ) {
        return false;
      }
      // A note with a source tag of its own belongs to a different note, even
      // when it also carries this legacy tag.
      return sourceTagOwnership(note.tags, [hashedOldTag, legacyOldTag]) !== undefined;
    });
  }

  /** How many legacy candidates carry each of the renamed note's questions. */
  private legacyFrontMatches(
    candidates: readonly AnkiNoteInfo[],
    questions: ReadonlySet<string>
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (const note of candidates) {
      const question = normalizeHtmlField(note.fields?.Front?.value ?? '');
      if (!questions.has(question)) continue;
      counts.set(question, (counts.get(question) ?? 0) + 1);
    }
    return counts;
  }

  /** Normalised Front fields of the cards a renamed note contains. */
  private noteQuestionKeys(toContent?: string): Set<string> {
    if (!toContent) return new Set();
    return new Set(
      extractQACardsFromText(toContent, this.settings).map((card) =>
        normalizeHtmlField(card.question || '')
      )
    );
  }

  /** Note IDs matching one AnkiConnect query. */
  private async findPluginNotes(query: string): Promise<number[]> {
    return parseNoteIds(await this.ankiConnectRequest('findNotes', { query }));
  }

  /** Retags the given notes and moves the cards still in the old deck. */
  private async applySourceTagMigration(
    notes: readonly AnkiNoteInfo[],
    options: {
      oldDeck: string;
      newDeck: string;
      moveDeck: boolean;
      toTag: string;
      removeTags: readonly string[];
    }
  ): Promise<number> {
    if (notes.length === 0) return 0;
    const cardsByNote = await this.fetchCardsByNote(notes);
    const removeTags = new Set(options.removeTags.map((tag) => tag.toLowerCase()));

    for (const note of notes) {
      const noteId = note.noteId;
      if (!noteId) continue;

      // The deck moves first. If the tag update then fails, the note still
      // carries the old tag, so the retry finds it again; the other order would
      // retag it and lose the pending deck move. Only cards still in the deck the
      // old path targeted are moved, so a card the user moved by hand stays put.
      if (options.moveDeck) {
        const cards = cardsByNote.get(noteId) ?? [];
        const cardsToMove = cards
          .filter((card) => card.deckName === options.oldDeck)
          .map((card) => card.cardId);
        if (cardsToMove.length > 0) {
          parseNullResult(
            await this.ankiConnectRequest('changeDeck', {
              cards: cardsToMove,
              deck: options.newDeck,
            }),
            'deck change result'
          );
        }
      }

      const tags = (note.tags ?? []).filter((tag) => !removeTags.has(tag.toLowerCase()));
      if (!tags.some((tag) => tag.toLowerCase() === options.toTag.toLowerCase())) {
        tags.push(options.toTag);
      }
      parseNullResult(
        await this.ankiConnectRequest('updateNoteTags', {
          note: noteId,
          tags,
        }),
        'tag update result'
      );
    }

    // Tags and decks changed under the cached notes.
    this.invalidateCache();
    return notes.length;
  }

  /** Card details per note, so a source tag migration can move decks. */
  private async fetchCardsByNote(
    notes: readonly AnkiNoteInfo[]
  ): Promise<Map<number, AnkiCardInfo[]>> {
    const byNote = new Map<number, AnkiCardInfo[]>();
    const cardIds = new Set<number>();
    for (const note of notes) {
      const noteId = note.noteId;
      if (!noteId) continue;
      byNote.set(noteId, []);
      for (const cardId of note.cards ?? []) {
        cardIds.add(cardId);
      }
    }
    if (cardIds.size === 0) return byNote;

    const cardsInfo = parseCardsInfo(
      await this.ankiConnectRequest('cardsInfo', { cards: [...cardIds] })
    );
    for (const card of cardsInfo) {
      if (card.note === undefined) continue;
      const entries = byNote.get(card.note);
      if (entries) entries.push(card);
    }
    return byNote;
  }

  /**
   * True when Anki already holds at least one plugin note for this vault path.
   * The hashed source tag is tried first, then the legacy tag when the same
   * ownership rule a normal sync uses trusts it. Silent sync uses this to leave
   * notes that were never synced alone.
   */
  async hasNotesForSourceTag(notePath: string, noteContent?: string): Promise<boolean> {
    const deckName = this.getDeckName(notePath, noteContent);
    const tags = sourceTags(notePath);
    const [hashed, legacy] = tags;
    const exactIds = await this.findPluginNotes(`tag:${PLUGIN_TAG} tag:${hashed}`);
    if (exactIds.length > 0) {
      const exact = parseNotesInfo(await this.ankiConnectRequest('notesInfo', { notes: exactIds }));
      if (exact.some((note) => sourceTagOwnership(note.tags, tags) === 'exact')) return true;
    }
    if (!canUseLegacySourceTag(this.sourceTagContext(notePath, deckName, noteContent)))
      return false;
    const legacyIds = await this.findPluginNotes(
      `deck:"${deckName}" tag:${PLUGIN_TAG} tag:${legacy}`
    );
    if (legacyIds.length === 0) return false;
    const notes = parseNotesInfo(await this.ankiConnectRequest('notesInfo', { notes: legacyIds }));
    if (!notes.some((note) => sourceTagOwnership(note.tags, tags) === 'legacy')) return false;
    if (this.isUniqueLegacyPath(notePath)) return true;
    this.reportAmbiguousLegacy?.(notePath);
    return false;
  }

  /** Every media file the plugin has uploaded to Anki. */
  async getPluginMediaFiles(): Promise<string[]> {
    return parseStringArray(
      await this.ankiConnectRequest('getMediaFilesNames', {
        pattern: `${MEDIA_FILENAME_PREFIX}*`,
      }),
      'media file names'
    );
  }

  /** Media filenames referenced by any field of any plugin-tagged note. */
  async getReferencedMediaFiles(): Promise<Set<string>> {
    const noteIds = parseNoteIds(
      await this.ankiConnectRequest('findNotes', { query: `tag:${PLUGIN_TAG}` })
    );
    const referenced = new Set<string>();
    if (noteIds.length === 0) return referenced;

    const notesInfo = parseNotesInfo(
      await this.ankiConnectRequest('notesInfo', { notes: noteIds })
    );
    for (const note of notesInfo) {
      for (const field of Object.values(note.fields ?? {})) {
        if (!field || typeof field.value !== 'string') continue;
        for (const name of extractMediaFilenames(field.value)) referenced.add(name);
      }
    }
    return referenced;
  }

  /**
   * Narrows deletion candidates to the files no Anki note references at all.
   * The tagged-note scan cannot see untagged or duplicated notes, so every
   * candidate is checked with a full-text search for its filename. Orphan
   * counts are normally small, but this is one request per candidate; a failure
   * aborts the whole check so nothing is deleted on partial information.
   */
  async filterUnreferencedMedia(filenames: readonly string[]): Promise<string[]> {
    const unreferenced: string[] = [];
    for (const filename of filenames) {
      const found = parseNoteIds(
        await this.ankiConnectRequest('findNotes', {
          query: `"${filename.replace(/"/g, '')}"`,
        })
      );
      if (found.length === 0) unreferenced.push(filename);
    }
    return unreferenced;
  }

  /** Deletes the named files from Anki's media folder, returning how many went. */
  async removeMediaFiles(filenames: readonly string[]): Promise<number> {
    let deleted = 0;
    for (const filename of filenames) {
      parseNullResult(
        await this.ankiConnectRequest('deleteMediaFile', { filename }),
        'media deletion result'
      );
      deleted += 1;
    }
    return deleted;
  }

  private async uploadImageToAnki(imagePath: string, notePath: string): Promise<string | null> {
    const source = resolveImageSource(this.app, imagePath, notePath);
    if (!source) throw new Error(`Could not resolve image path: ${imagePath}`);

    let base64: string;
    if (typeof source === 'string') {
      base64 = await downloadImageToBase64(source);
    } else if (source instanceof TFile) {
      base64 = await readImageFileToBase64(this.app, source);
    } else {
      return null;
    }

    const safeFilename = getStoredMediaFilenameForSource(source, notePath);

    const result = parseMediaName(
      await this.ankiConnectRequest('storeMediaFile', {
        filename: safeFilename,
        data: base64,
      })
    );
    return result;
  }

  private async prefetchNotesForDeck(deckName: string): Promise<void> {
    if (this.noteCaches.has(deckName)) return;
    this.noteCaches.set(deckName, await this.loadDeckNotes(deckName));
  }

  private async loadDeckNotes(deckName: string): Promise<Map<string, NoteCacheEntry[]>> {
    const byFront = new Map<string, NoteCacheEntry[]>();
    const query = `deck:"${deckName}" tag:${PLUGIN_TAG}`;
    const noteIds = parseNoteIds(await this.ankiConnectRequest('findNotes', { query }));

    if (noteIds.length === 0) return byFront;

    const notesInfo = parseNotesInfo(
      await this.ankiConnectRequest('notesInfo', { notes: noteIds })
    );

    for (const ni of notesInfo) {
      try {
        const frontValue = ni.fields?.Front?.value ?? '';
        const front = frontValue.trim();
        const key = normalizeField(front);
        const id = ni.noteId;
        if (!id) continue;
        const entry: NoteCacheEntry = { noteId: id, fields: ni.fields, raw: ni };
        const existing = byFront.get(key);
        if (existing) {
          existing.push(entry);
        } else {
          byFront.set(key, [entry]);
        }
      } catch (e: unknown) {
        console.warn('PandaZap: error caching note', e);
      }
    }
    return byFront;
  }

  private getDeckName(notePath?: string, noteContent?: string): string {
    return resolveDeckName({
      useNoteBased: this.settings.useNoteBased,
      defaultDeck: this.settings.defaultDeck,
      notePath,
      deckOverride: this.deckOverrideFor(noteContent),
    });
  }

  /** Owning context for the source-tag policy, which is pure and lives in its own module. */
  private sourceTagContext(
    notePath: string,
    deckName: string,
    noteContent?: string
  ): SourceTagContext {
    return {
      notePath,
      useNoteBased: this.settings.useNoteBased,
      deckName,
      notePathDeck: deckNameFromPath(notePath),
      deckOverride: this.deckOverrideFor(noteContent),
    };
  }

  private eligibleTags(notePath: string, deckName: string, noteContent?: string): string[] {
    return eligibleSourceTags(this.sourceTagContext(notePath, deckName, noteContent));
  }

  private deckOverrideFor(noteContent?: string): string | undefined {
    if (!noteContent) return undefined;
    return parseNoteHeader(noteContent, this.settings.deckOverrideWord).deckOverride;
  }

  private async ankiConnectRequest(
    action: string,
    params?: Record<string, unknown>
  ): Promise<unknown> {
    return this.clientForCurrentEndpoint().request(action, params);
  }
}

/** Settings that change which notes a cached deck lookup would return. */
function cacheKeyFor(settings: PandaZapSettings): string {
  return [
    settings.ankiConnectUrl,
    settings.ankiConnectPort,
    settings.useNoteBased,
    settings.defaultDeck,
    settings.deckOverrideWord,
  ].join('\0');
}
