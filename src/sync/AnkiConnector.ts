import { App } from 'obsidian';
import { createHash } from 'crypto';
import {
  AnkiCard,
  PandaZapSettings,
  SyncAnalysis,
  CardSyncInfo,
  DeletionCandidate,
  AnkiNoteInfo,
  AnkiCardInfo,
  NoteCacheEntry,
  AnkiConnectionState,
  SyncCardResult,
  SyncResult,
  SyncRunOptions,
  LegacyNoteIdentity,
  LegacyTagMigrationCheckpoint,
  SourceTagMigrationProgress,
  SourceTagMigrationResult,
  PreparedMedia,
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
import { pluginNoteQuery } from './ankiSearch';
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
import { extractMediaFilenames, prepareImageMedia } from './imageUtils';

function appendImage(answer: string, filename: string): string {
  const image = `<img src="${filename}">`;
  return answer ? `${answer}<br>${image}` : image;
}

function splitMediaFilename(filename: string): { stem: string; extension: string } {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { stem: filename, extension: '' };
  return { stem: filename.slice(0, dot), extension: filename.slice(dot) };
}

/**
 * True when a media reference names the file a prepared image resolved to.
 * Anki keeps a name when the existing file holds the same bytes and appends a
 * hash suffix when it does not, so the returned name can be the requested one
 * or a collision variant of it.
 */
function mediaFilenameMatches(expected: string, actual: string): boolean {
  if (actual === expected) return true;
  const expectedParts = splitMediaFilename(expected);
  const actualParts = splitMediaFilename(actual);
  if (expectedParts.extension.toLowerCase() !== actualParts.extension.toLowerCase()) {
    return false;
  }
  const expectedStem = expectedParts.stem.toLowerCase();
  const actualStem = actualParts.stem.toLowerCase();
  if (!actualStem.startsWith(expectedStem)) return false;
  const suffix = actualStem.slice(expectedStem.length);
  return suffix === '' || suffix.startsWith('-') || suffix.startsWith('_');
}

/** Visible fields of a note, for detecting an edit during a media upload. */
function noteFieldSnapshot(note: NoteCacheEntry | null): string | null {
  if (!note) return null;
  return `${normalizeHtmlField(note.fields.Front?.value ?? '')}\0${normalizeHtmlField(
    note.fields.Back?.value ?? ''
  )}`;
}

export class AnkiConnector {
  private settings: PandaZapSettings;
  private app: App;
  private noteCaches = new Map<string, Map<string, NoteCacheEntry[]>>();
  /** Notes already warned about in the current user action. */
  private reportedAmbiguousNotes = new Set<string>();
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
    this.reportedAmbiguousNotes.clear();
  }

  /** Warn at most once per note path during one analysis-and-sync action. */
  private reportAmbiguousLegacyOnce(notePath: string): void {
    if (this.reportedAmbiguousNotes.has(notePath)) return;
    this.reportedAmbiguousNotes.add(notePath);
    this.reportAmbiguousLegacy?.(notePath);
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
    if (notePath) this.reportedAmbiguousNotes.delete(notePath);
    let legacyIsUnique: boolean | undefined;
    const isUniqueLegacyPath = (path: string) => (legacyIsUnique ??= this.isUniqueLegacyPath(path));
    let ambiguousLegacy = false;

    for (const card of cards) {
      const existingEntry = await this.findExistingCard(
        card,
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
          let match = false;
          if (fieldsMatch(front, card.question)) {
            if (card.image && notePath) {
              try {
                const media = await prepareImageMedia(this.app, card.image, notePath);
                match = this.backMatchesMedia(
                  back,
                  card.answer,
                  appendImage(card.answer, media.filename),
                  media.filename
                );
              } catch {
                // An unreadable image cannot establish a match. A sync can
                // still report its error per card rather than blocking preview.
              }
            } else if (!card.image) {
              match = fieldsMatch(back, card.answer);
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
      analysis.cardsToDelete.push(...deletion.candidates);
      if (ambiguousLegacy) this.reportAmbiguousLegacyOnce(notePath);
    }

    return analysis;
  }

  /**
   * Anki notes that are stale for this source note. Each candidate records the
   * query and note state it was found with, so a confirmed deletion can be
   * rechecked against the live collection before it runs.
   */
  private async collectOwnedDeletionTargets(
    cards: readonly AnkiCard[],
    notePath: string,
    deckName: string,
    noteContent?: string,
    isUniqueLegacyPath = (path: string) => this.isUniqueLegacyPath(path)
  ): Promise<{ candidates: DeletionCandidate[]; ambiguousLegacy: boolean }> {
    const expectedTags = sourceTags(notePath);
    const allowLegacy =
      cards.length > 0 &&
      canUseLegacySourceTag(this.sourceTagContext(notePath, deckName, noteContent));
    const extractedQuestions = new Set(cards.map((c) => normalizeField(c.question || '')));
    const candidates: DeletionCandidate[] = [];
    let ambiguousLegacy = false;

    const client = this.clientForCurrentEndpoint();
    const endpoint = this.clientEndpoint;
    const tagsInPlay = allowLegacy ? expectedTags : [expectedTags[0]];
    const ownership = new Map<string, { query: string; ids: Set<number> }>();
    const noteIds = new Set<number>();
    for (const tag of tagsInPlay) {
      // An emptied note may have lost its `Deck::` line or had the default deck
      // changed, so a deck filter would hide the notes it still owns. Its exact
      // source tag is unique per note and safe to match across decks; the
      // legacy tag can be shared, so it stays out of this path.
      const query = pluginNoteQuery({
        deckName: cards.length === 0 ? undefined : deckName,
        sourceTag: tag,
      });
      const ids = await client.request('findNotes', { query }, { parse: parseNoteIds });
      ownership.set(tag, { query, ids: new Set(ids) });
      for (const noteId of ids) noteIds.add(noteId);
    }
    if (noteIds.size === 0) return { candidates, ambiguousLegacy };

    const notesInfo = await client.request(
      'notesInfo',
      { notes: [...noteIds] },
      { parse: parseNotesInfo }
    );
    for (const ni of notesInfo) {
      try {
        if (!ni.tags?.includes(PLUGIN_TAG)) continue;
        const ownTags = sourceTagOwnership(ni.tags, expectedTags);
        if (!ownTags || (ownTags === 'legacy' && !allowLegacy)) continue;
        if (ownTags === 'legacy' && !isUniqueLegacyPath(notePath)) {
          ambiguousLegacy = true;
          continue;
        }
        const owner = ownership.get(ownTags === 'exact' ? expectedTags[0] : expectedTags[1]);
        if (!owner?.ids.has(ni.noteId)) continue;
        const front = ni.fields?.Front?.value?.trim() ?? '';
        const back = ni.fields?.Back?.value?.trim() ?? '';
        if (!front || extractedQuestions.has(normalizeField(front))) continue;
        candidates.push({
          card: { question: front, answer: back },
          deckName,
          notePath,
          existingCardId: ni.noteId,
          externallyEdited: this.isExternallyEdited(ni, front, back),
          snapshot: Object.freeze({
            endpoint,
            ownershipQuery: owner.query,
            noteState: deletionNoteState(ni),
          }),
        });
      } catch (e: unknown) {
        console.warn('PandaZap: error processing note for deletion', e);
      }
    }
    return { candidates, ambiguousLegacy };
  }

  async syncCards(
    cards: readonly AnkiCard[],
    notePath?: string,
    noteContent?: string,
    deleteConfirmed: boolean = false,
    confirmedDeletions?: readonly DeletionCandidate[],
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

        let media: PreparedMedia | undefined;
        let imageError: string | undefined;
        if (card.image && notePath) {
          try {
            media = await prepareImageMedia(this.app, card.image, notePath);
          } catch (e: unknown) {
            imageError = e instanceof Error ? e.message : 'Unknown error';
          }
        }

        let finalBack = media ? appendImage(card.answer, media.filename) : card.answer;
        const existing = await this.findFreshExistingCard(card, deckName, notePath, noteContent);
        if (existing === 'ambiguous') {
          ambiguousLegacy = true;
          results.push({
            card,
            status: 'skipped-existing',
            deckName,
            reason: 'uncertain source ownership',
          });
          continue;
        }
        if (existing === 'foreign') {
          results.push({
            card,
            status: 'skipped-existing',
            deckName,
            reason: 'matches a note from another source',
          });
          continue;
        }
        let current = existing;
        let comparison = this.compareExistingCard(
          current,
          card,
          imageError === undefined ? finalBack : undefined,
          skipConflicts,
          imageError === undefined ? media?.filename : undefined
        );
        const beforeUpload = noteFieldSnapshot(current);

        if (comparison.protectedEdit && !comparison.identical) {
          results.push({ card, status: 'conflict', deckName, reason: 'changed in Anki' });
          continue;
        }
        if (imageError !== undefined) {
          results.push({ card, status: 'image-failed', reason: imageError });
          continue;
        }
        let uploaded = false;
        if (media && !comparison.protectedEdit) {
          try {
            // An identical note does not need a media write unless its file
            // went missing. Keep the existing ability to restore that file.
            const mediaInUse = this.mediaFilenameInUse(current, media.filename);
            if (!comparison.identical || !(await this.hasMediaFile(mediaInUse))) {
              finalBack = appendImage(card.answer, await this.uploadImageToAnki(media));
              uploaded = true;
            }
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : 'Unknown error';
            results.push({ card, status: 'image-failed', reason: msg });
            continue;
          }
        }

        if (uploaded && current) {
          // A user could edit or delete the card while the upload was in
          // flight. The new file does not replace its existing media; leave the
          // note untouched and let normal orphan cleanup handle unused uploads.
          const reread = await this.readExistingCard(current.noteId);
          if (!reread) {
            results.push({ card, status: 'conflict', deckName, reason: 'changed in Anki' });
            continue;
          }
          // A retag or a new competing legacy sibling during the upload must
          // not turn into an update or tag write on someone else's note.
          const ownership = this.freshOwnership(reread, notePath ?? '', current);
          if (ownership !== 'owned') {
            if (ownership === 'ambiguous') ambiguousLegacy = true;
            results.push({
              card,
              status: 'skipped-existing',
              deckName,
              reason:
                ownership === 'foreign'
                  ? 'matches a note from another source'
                  : 'uncertain source ownership',
            });
            continue;
          }
          current = reread;
          comparison = this.compareExistingCard(
            current,
            card,
            finalBack,
            skipConflicts,
            undefined,
            beforeUpload !== noteFieldSnapshot(reread)
          );
          if (comparison.protectedEdit && !comparison.identical) {
            results.push({ card, status: 'conflict', deckName, reason: 'changed in Anki' });
            continue;
          }
        }

        if (current) {
          if (comparison.identical) {
            // Record the fingerprint without rewriting fields that already match.
            await this.ensureNoteTags(
              current.noteId,
              current,
              notePath,
              this.syncTagFor(comparison.front, comparison.back)
            );
            results.push({ card, status: 'skipped-identical', deckName });
          } else {
            await this.updateExistingCard(current, card, finalBack, notePath);
            results.push({ card, status: 'updated', deckName });
          }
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
    if (deleteConfirmed && notePath && confirmedDeletions?.length && !isCancelled()) {
      try {
        const deletions = new Map(confirmedDeletions.map((d) => [d.existingCardId, d]));
        // A rejected add (even a duplicate) does not prove that this source
        // note's replacement was saved. Keep its old notes and review history.
        const writeFailed = results.some(
          ({ status }) =>
            status === 'failed' || status === 'image-failed' || status === 'skipped-existing'
        );
        if (writeFailed) {
          result.withheldDeletionIds = [...deletions.keys()];
        } else if (deletions.size > 0) {
          const client = this.clientForCurrentEndpoint();
          const endpoint = this.clientEndpoint;
          const matching = await this.revalidateDeletions(client, endpoint, notePath, deletions);
          if (isCancelled()) {
            if (notePath) this.reportedAmbiguousNotes.delete(notePath);
            return result;
          }
          const staleCount = deletions.size - matching.length;
          result.deletion = {
            deletedCount: 0,
            failed: false,
            ...(staleCount > 0 ? { staleCount } : {}),
          };
          if (matching.length > 0) {
            // Do not retry a delete using the now-stale result of this read.
            await client.request(
              'deleteNotes',
              { notes: matching },
              { idempotent: false, parse: (value) => parseNullResult(value, 'delete result') }
            );
            result.deletion.deletedCount = matching.length;
            result.deletion.deletedIds = matching;
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        result.deletion = { ...result.deletion, deletedCount: 0, failed: true, reason: msg };
      }
    }

    if (ambiguousLegacy && notePath) this.reportAmbiguousLegacyOnce(notePath);
    if (notePath) this.reportedAmbiguousNotes.delete(notePath);
    return result;
  }

  private async revalidateDeletions(
    client: AnkiConnectClient,
    endpoint: string,
    notePath: string,
    deletions: ReadonlyMap<number, DeletionCandidate>
  ): Promise<number[]> {
    const ownership = new Map<string, Set<number>>();
    for (const { notePath: owner, snapshot } of deletions.values()) {
      if (owner !== notePath || snapshot.endpoint !== endpoint) continue;
      const query = snapshot.ownershipQuery;
      if (!ownership.has(query)) {
        const ids = await client.request('findNotes', { query }, { parse: parseNoteIds });
        ownership.set(query, new Set(ids));
      }
    }
    if (ownership.size === 0) return [];

    // Read the confirmed IDs, not the cache or any newly discovered deletions.
    const freshNotes = await client.request(
      'notesInfo',
      { notes: [...deletions.keys()] },
      { parse: parseNotesInfo }
    );
    const freshById = new Map(freshNotes.map((note) => [note.noteId, note]));
    const expectedTags = sourceTags(notePath);
    return [...deletions].flatMap(([id, { notePath: owner, snapshot }]) => {
      const note = freshById.get(id);
      if (!note || owner !== notePath || snapshot.endpoint !== endpoint) return [];
      if (!ownership.get(snapshot.ownershipQuery)?.has(id)) return [];
      if (deletionNoteState(note) !== snapshot.noteState) return [];
      // Ownership can move while the dialog is open: a retag that left the
      // confirmed state fails above, and an unresolved legacy tag (a colliding
      // path appeared) makes the remaining legacy ownership ambiguous.
      const current = sourceTagOwnership(note.tags, expectedTags);
      if (!current || (current === 'legacy' && !this.isUniqueLegacyPath(notePath))) return [];
      return [id];
    });
  }

  private async findExistingCard(
    card: AnkiCard,
    deckName: string,
    notePath?: string,
    noteContent?: string,
    isUniqueLegacyPath = (path: string) => this.isUniqueLegacyPath(path)
  ): Promise<NoteCacheEntry | 'ambiguous' | 'foreign' | null> {
    await this.prefetchNotesForDeck(deckName);
    const frontKey = normalizeField(card.question);
    let cached = this.selectCacheEntry(
      this.noteCaches.get(deckName)?.get(frontKey),
      deckName,
      notePath,
      noteContent,
      isUniqueLegacyPath
    );
    if (cached === 'ambiguous' || cached === 'foreign') return cached;
    if (
      cached &&
      notePath &&
      sourceTagOwnership(cached.raw.tags, sourceTags(notePath)) === 'legacy'
    ) {
      // The preview may be stale: a newer hashed match or another legacy
      // candidate changes which note, if any, we can safely update.
      const live = await this.loadDeckNotes(deckName);
      const reselected = this.selectCacheEntry(
        live.get(frontKey),
        deckName,
        notePath,
        noteContent,
        isUniqueLegacyPath
      );
      if (reselected === 'foreign') return 'foreign';
      if (!reselected) return 'ambiguous';
      cached = reselected;
    }
    return cached ?? null;
  }

  private async findFreshExistingCard(
    card: AnkiCard,
    deckName: string,
    notePath?: string,
    noteContent?: string
  ): Promise<NoteCacheEntry | 'ambiguous' | 'foreign' | null> {
    const cached = await this.findExistingCard(card, deckName, notePath, noteContent);
    if (cached === 'ambiguous' || cached === 'foreign') return cached;
    if (!cached) return null;
    // Refresh after reading the image but before any media or note writes.
    // The preview may still be holding fields and tags from before an Anki edit.
    const fresh = await this.readExistingCard(cached.noteId);
    if (!fresh || !notePath) return fresh;
    // Ownership can change after the choice was cached: a retag or a newer
    // competing legacy candidate makes the note no longer safe to update.
    const ownership = this.freshOwnership(fresh, notePath, cached);
    if (ownership !== 'owned') return 'ambiguous';
    return fresh;
  }

  /**
   * Classifies a note reread from Anki against the expected source tags.
   * Foreign tags or an untrusted legacy tag must never be written to.
   */
  private freshOwnership(
    note: NoteCacheEntry,
    notePath: string,
    previous: NoteCacheEntry
  ): 'owned' | 'foreign' | 'ambiguous' {
    const tags = sourceTags(notePath);
    const ownership = sourceTagOwnership(note.raw.tags, tags);
    if (!ownership) {
      const hasForeignTag = note.raw.tags?.some((tag) => {
        const lower = tag.toLowerCase();
        return (
          lower.startsWith('source:') && !tags.some((expected) => lower === expected.toLowerCase())
        );
      });
      return hasForeignTag ? 'foreign' : 'ambiguous';
    }
    if (ownership === 'legacy') {
      const previousOwnership = sourceTagOwnership(previous.raw.tags, tags);
      if (previousOwnership !== 'legacy' || !this.isUniqueLegacyPath(notePath)) {
        return 'ambiguous';
      }
    }
    return 'owned';
  }

  private async readExistingCard(noteId: number): Promise<NoteCacheEntry | null> {
    const [fresh] = parseNotesInfo(await this.ankiConnectRequest('notesInfo', { notes: [noteId] }));
    return fresh ? { noteId: fresh.noteId, fields: fresh.fields, raw: fresh } : null;
  }

  private compareExistingCard(
    current: NoteCacheEntry | null,
    card: AnkiCard,
    expectedBack: string | undefined,
    skipConflicts: boolean,
    expectedMediaFilename?: string,
    changedDuringUpload: boolean = false
  ) {
    const front = (current?.fields.Front?.value ?? '').trim();
    const back = (current?.fields.Back?.value ?? '').trim();
    return {
      front,
      back,
      identical:
        !!current &&
        expectedBack !== undefined &&
        fieldsMatch(front, card.question) &&
        this.backMatchesMedia(back, card.answer, expectedBack, expectedMediaFilename),
      protectedEdit:
        !!current &&
        (skipConflicts || !this.settings.overwriteAnkiEdits) &&
        (changedDuringUpload || this.isExternallyEdited(current, front, back)),
    };
  }

  /** True when a back field equals the expected one, allowing Anki's renamed media variant. */
  private backMatchesMedia(
    actualBack: string,
    answer: string,
    expectedBack: string,
    expectedMediaFilename?: string
  ): boolean {
    if (fieldsMatch(actualBack, expectedBack)) return true;
    if (!expectedMediaFilename) return false;
    return extractMediaFilenames(actualBack).some(
      (name) =>
        mediaFilenameMatches(expectedMediaFilename, name) &&
        fieldsMatch(actualBack, appendImage(answer, name))
    );
  }

  /** The filename a current card actually references when it is a variant of the prepared one. */
  private mediaFilenameInUse(current: NoteCacheEntry | null, expected: string): string {
    if (!current) return expected;
    const back = current.fields.Back?.value ?? '';
    return (
      extractMediaFilenames(back).find((name) => mediaFilenameMatches(expected, name)) ?? expected
    );
  }

  private async updateExistingCard(
    current: NoteCacheEntry,
    card: AnkiCard,
    back: string,
    notePath?: string
  ): Promise<void> {
    parseNullResult(
      await this.ankiConnectRequest('updateNoteFields', {
        note: {
          id: current.noteId,
          fields: { Front: card.question, Back: back },
        },
      }),
      'note update result'
    );
    await this.ensureNoteTags(
      current.noteId,
      current,
      notePath,
      this.syncTagFor(card.question, back)
    );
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
  private isUniqueLegacyPath(
    notePath: string,
    currentPath = notePath,
    requireCurrentPath = true
  ): boolean {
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
    return currentPathExists || !requireCurrentPath;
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
   * deep siblings, so it is searched only when a normal sync would trust it,
   * across every deck so a deck override changed before the rename still finds
   * older shared-deck cards, and a candidate is migrated only when it has no
   * other path's source tag, no colliding vault path, and its `Front` uniquely
   * matches a card of the renamed note. When that proof fails nothing legacy is
   * touched and the caller is told those older cards may now be orphans.
   */
  async migrateSourceTag(
    fromPath: string,
    toPath: string,
    toContent?: string,
    progress?: SourceTagMigrationProgress
  ): Promise<SourceTagMigrationResult> {
    const toTag = sourceTag(toPath);
    const hashedOldTag = sourceTag(fromPath);
    if (hashedOldTag === toTag) return { migrated: 0, unresolvedLegacy: false };
    const legacyOldTag = legacySourceTag(fromPath);
    const removeTags = [hashedOldTag, legacyOldTag];
    const endpoint = buildAnkiConnectUrl(this.settings);
    const client = this.clientForCurrentEndpoint();
    const checkpoint = progress?.checkpoint;
    if (checkpoint === null) return { migrated: 0, unresolvedLegacy: true };
    if (checkpoint) {
      if (checkpoint.endpoint !== endpoint) {
        throw new Error('Anki connection changed during legacy note migration');
      }
      return this.applyLegacyCheckpoint(client, checkpoint, fromPath, toPath);
    }

    // A rename does not edit the note, so the renamed file's content is also the
    // old content and its `Deck::` override applies to the old path.
    const oldDeck = this.getDeckName(fromPath, toContent);
    const newDeck = this.getDeckName(toPath, toContent);
    // Same rule a normal sync uses before trusting a truncated legacy tag.
    const searchLegacy = this.eligibleTags(fromPath, oldDeck, toContent).includes(legacyOldTag);

    const hashedIds = new Set(
      await this.findPluginNotes(pluginNoteQuery({ sourceTag: hashedOldTag }), client)
    );
    // The deck override can change before a rename, leaving old legacy cards in
    // a shared deck the current content no longer names. Search every deck and
    // rely on the ownership proof below instead of a deck filter.
    const legacyIds = searchLegacy
      ? await this.findPluginNotes(pluginNoteQuery({ sourceTag: legacyOldTag }), client)
      : [];

    const allIds = [...new Set([...hashedIds, ...legacyIds])];
    if (allIds.length === 0) return { migrated: 0, unresolvedLegacy: false };

    const notesInfo = await client.request(
      'notesInfo',
      { notes: allIds },
      { parse: parseNotesInfo }
    );

    const defaultDeckMode = !this.settings.useNoteBased && !this.deckOverrideFor(toContent);
    const migrationOptions = {
      oldDeck,
      newDeck,
      moveDeck: !defaultDeckMode && oldDeck !== newDeck,
      toTag,
      removeTags,
    };

    // Trusted hashed notes are migrated before the legacy attempt, so a legacy
    // problem never leaves the note's current cards behind.
    const expectedTags = sourceTags(fromPath);
    const ownedNotes = notesInfo.filter(
      (note) =>
        hashedIds.has(note.noteId) && sourceTagOwnership(note.tags, expectedTags) === 'exact'
    );
    const ownedIds = new Set(ownedNotes.map((note) => note.noteId));
    let migrated = await this.applySourceTagMigration(client, ownedNotes, migrationOptions);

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
    if (migrationOptions.moveDeck && legacyTargets.length > 0) {
      if (!progress) throw new Error('Cannot move legacy cards without saving the migration');
      // Persist the ownership proof before the first legacy deck write.
      const checkpoint = {
        notes: legacyTargets.map(legacyNoteIdentity),
        endpoint,
        oldDeck,
        newDeck,
      };
      await progress.persistCheckpoint(checkpoint);
      const legacy = await this.applyLegacyCheckpoint(client, checkpoint, fromPath, toPath);
      return { migrated: migrated + legacy.migrated, unresolvedLegacy: legacy.unresolvedLegacy };
    }
    migrated += await this.applySourceTagMigration(client, legacyTargets, migrationOptions);
    return { migrated, unresolvedLegacy: false };
  }

  private async applyLegacyCheckpoint(
    client: AnkiConnectClient,
    checkpoint: LegacyTagMigrationCheckpoint,
    fromPath: string,
    toPath: string
  ): Promise<SourceTagMigrationResult> {
    const toTag = sourceTag(toPath);
    const [hashedOldTag, legacyOldTag] = sourceTags(fromPath);
    const expected = new Map(checkpoint.notes.map((note) => [note.noteId, note]));
    const noteIds = [...expected.keys()];
    const freshNotes = await client.request(
      'notesInfo',
      { notes: noteIds },
      { parse: parseNotesInfo }
    );
    const verified = freshNotes.filter((note) => {
      const saved = expected.get(note.noteId);
      if (!saved) return false;
      const current = legacyNoteIdentity(note);
      if (current.profile !== saved.profile && saved.profile !== null) {
        throw new Error('Anki profile changed during legacy note migration');
      }
      return (
        current.profile === saved.profile &&
        current.fieldsHash === saved.fieldsHash &&
        current.cardIds.length === saved.cardIds.length &&
        current.cardIds.every((id, index) => id === saved.cardIds[index])
      );
    });
    const removeTags = [hashedOldTag, legacyOldTag];
    const oldTags = new Set(removeTags.map((tag) => tag.toLowerCase()));
    // A saved checkpoint can resume an intermediate rename whose destination
    // has already moved again, but a new legacy-tag collision still vetoes it.
    const targets = this.isUniqueLegacyPath(fromPath, toPath, false)
      ? this.legacyOwnershipCandidates(verified, noteIds, hashedOldTag, legacyOldTag)
      : [];
    const accountedFor = new Set(targets.map((note) => note.noteId));
    for (const note of verified) {
      if (
        note.tags?.some((tag) => tag.toLowerCase() === PLUGIN_TAG) &&
        sourceTagOwnership(note.tags, [toTag, legacyOldTag]) === 'exact' &&
        !note.tags.some((tag) => oldTags.has(tag.toLowerCase()))
      ) {
        accountedFor.add(note.noteId);
      }
    }
    const migrated = await this.applySourceTagMigration(client, targets, {
      oldDeck: checkpoint.oldDeck,
      newDeck: checkpoint.newDeck,
      moveDeck: true,
      toTag,
      removeTags,
      revalidateOnRetry: true,
    });
    return { migrated, unresolvedLegacy: noteIds.some((id) => !accountedFor.has(id)) };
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
        !note.tags?.some((tag) => tag.toLowerCase() === PLUGIN_TAG) ||
        !note.tags.some((tag) => tag.toLowerCase() === legacyOldTag.toLowerCase())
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
  private async findPluginNotes(
    query: string,
    client = this.clientForCurrentEndpoint()
  ): Promise<number[]> {
    return client.request('findNotes', { query }, { parse: parseNoteIds });
  }

  /** Retags the given notes and moves the cards still in the old deck. */
  private async applySourceTagMigration(
    client: AnkiConnectClient,
    notes: readonly AnkiNoteInfo[],
    options: {
      oldDeck: string;
      newDeck: string;
      moveDeck: boolean;
      toTag: string;
      removeTags: readonly string[];
      revalidateOnRetry?: boolean;
    }
  ): Promise<number> {
    if (notes.length === 0) return 0;
    const cardsByNote = await this.fetchCardsByNote(client, notes);
    const writeOptions = options.revalidateOnRetry ? { idempotent: false } : undefined;
    const removeTags = new Set(options.removeTags.map((tag) => tag.toLowerCase()));

    for (const note of notes) {
      const noteId = note.noteId;
      if (!noteId) continue;

      // The deck moves first. If the tag update then fails, the note still
      // carries the old tag. Reversing the order can lose the pending deck move.
      // Only cards still in the old deck move, so hand-moved cards stay put.
      if (options.moveDeck) {
        const cards = cardsByNote.get(noteId) ?? [];
        const cardsToMove = cards
          .filter((card) => card.deckName === options.oldDeck)
          .map((card) => card.cardId);
        if (cardsToMove.length > 0) {
          parseNullResult(
            await client.request(
              'changeDeck',
              { cards: cardsToMove, deck: options.newDeck },
              writeOptions
            ),
            'deck change result'
          );
        }
      }

      const tags = (note.tags ?? []).filter((tag) => !removeTags.has(tag.toLowerCase()));
      if (!tags.some((tag) => tag.toLowerCase() === options.toTag.toLowerCase())) {
        tags.push(options.toTag);
      }
      parseNullResult(
        await client.request('updateNoteTags', { note: noteId, tags }, writeOptions),
        'tag update result'
      );
    }

    // Tags and decks changed under the cached notes.
    this.invalidateCache();
    return notes.length;
  }

  /** Card details per note, so a source tag migration can move decks. */
  private async fetchCardsByNote(
    client: AnkiConnectClient,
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

    const cardsInfo = parseCardsInfo(await client.request('cardsInfo', { cards: [...cardIds] }));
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
    this.reportedAmbiguousNotes.delete(notePath);
    const deckName = this.getDeckName(notePath, noteContent);
    const tags = sourceTags(notePath);
    const [hashed, legacy] = tags;
    const exactIds = await this.findPluginNotes(pluginNoteQuery({ sourceTag: hashed }));
    if (exactIds.length > 0) {
      const exact = parseNotesInfo(await this.ankiConnectRequest('notesInfo', { notes: exactIds }));
      if (exact.some((note) => sourceTagOwnership(note.tags, tags) === 'exact')) return true;
    }
    if (!canUseLegacySourceTag(this.sourceTagContext(notePath, deckName, noteContent)))
      return false;
    const legacyIds = await this.findPluginNotes(pluginNoteQuery({ deckName, sourceTag: legacy }));
    if (legacyIds.length === 0) return false;
    const legacyNotes = parseNotesInfo(
      await this.ankiConnectRequest('notesInfo', { notes: legacyIds })
    );
    if (!legacyNotes.some((note) => sourceTagOwnership(note.tags, tags) === 'legacy')) return false;
    if (this.isUniqueLegacyPath(notePath)) return true;
    this.reportAmbiguousLegacyOnce(notePath);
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
    const noteIds = await this.findPluginNotes(pluginNoteQuery());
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

  private async hasMediaFile(filename: string): Promise<boolean> {
    const names = parseStringArray(
      await this.ankiConnectRequest('getMediaFilesNames', { pattern: filename }),
      'media file names'
    );
    return names.includes(filename);
  }

  private async uploadImageToAnki(media: PreparedMedia): Promise<string> {
    // Never replace an existing file: Anki keeps an identical one and gives a
    // file edited in Anki a separate name, which the response reports back.
    return parseMediaName(
      await this.ankiConnectRequest('storeMediaFile', {
        filename: media.filename,
        data: media.data,
        deleteExisting: false,
      })
    );
  }

  private async prefetchNotesForDeck(deckName: string): Promise<void> {
    if (this.noteCaches.has(deckName)) return;
    this.noteCaches.set(deckName, await this.loadDeckNotes(deckName));
  }

  private async loadDeckNotes(deckName: string): Promise<Map<string, NoteCacheEntry[]>> {
    const byFront = new Map<string, NoteCacheEntry[]>();
    const noteIds = await this.findPluginNotes(pluginNoteQuery({ deckName }));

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

function legacyNoteIdentity(note: AnkiNoteInfo): LegacyNoteIdentity {
  const fields = Object.keys(note.fields)
    .sort()
    .map((name) => [name, note.fields[name]?.value]);
  return {
    noteId: note.noteId,
    profile: note.profile ?? null,
    cardIds: [...(note.cards ?? [])].sort((a, b) => a - b),
    fieldsHash: createHash('sha256').update(JSON.stringify(fields)).digest('hex'),
  };
}

/** Compare exact values; normalization could hide an edit made after preview. */
function deletionNoteState(note: AnkiNoteInfo): string {
  return JSON.stringify([
    Object.keys(note.fields)
      .sort()
      .map((name) => [name, note.fields[name]?.value]),
    [...(note.tags ?? [])].sort(),
    [...(note.cards ?? [])].sort(),
  ]);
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
