import { stableHash } from './hashUtils';

/**
 * Anki caps a tag at this many characters. The legacy tag is truncated to it,
 * which can drop the part of a path that made it unique.
 */
export const MAX_SOURCE_TAG_LENGTH = 80;

const SOURCE_TAG_PREFIX = 'source:';

/** The untruncated legacy tag body: the path with separators made tag-safe. */
function legacyTagBase(notePath: string): string {
  const normalized = notePath.replace(/[/\\]/g, '_').replace(/[\s,]+/g, '_');
  return `${SOURCE_TAG_PREFIX}${normalized}`;
}

/** Truncated, per-path tag used before the hashed tag existed. */
export function legacySourceTag(notePath: string): string {
  return legacyTagBase(notePath).slice(0, MAX_SOURCE_TAG_LENGTH);
}

/** Unique per-path tag: the legacy tag truncated to leave room for a hash. */
export function sourceTag(notePath: string): string {
  const hash = stableHash(notePath.replace(/\\/g, '/'));
  return `${legacySourceTag(notePath).slice(0, MAX_SOURCE_TAG_LENGTH - hash.length - 1)}_${hash}`;
}

/** Both tags a note can be known by, hashed first. */
export function sourceTags(notePath: string): [string, string] {
  return [sourceTag(notePath), legacySourceTag(notePath)];
}

/** True when the normalized path fits without truncation. Normalization can still collide. */
export function isLegacySourceTagLossless(notePath: string): boolean {
  return legacyTagBase(notePath).length <= MAX_SOURCE_TAG_LENGTH;
}

export interface SourceTagContext {
  notePath: string;
  useNoteBased: boolean;
  /** Deck the note is being synced into. */
  deckName: string;
  /** Deck the note's path alone targets. */
  notePathDeck: string;
  deckOverride?: string;
}

/**
 * Whether legacy lookup is allowed at all. Truncated tags require the
 * path-derived deck. Even untruncated tags must pass a separate ownership
 * check, since whitespace and separators can normalize to the same tag.
 */
export function canUseLegacySourceTag({
  notePath,
  useNoteBased,
  deckName,
  notePathDeck,
  deckOverride,
}: SourceTagContext): boolean {
  if (!useNoteBased) return false;
  if (isLegacySourceTagLossless(notePath)) return true;
  return Boolean(deckName && deckName === notePathDeck) && !deckOverride;
}

/** Tags to look up before checking ownership, hashed first. */
export function eligibleSourceTags(context: SourceTagContext): string[] {
  const [hashed, legacy] = sourceTags(context.notePath);
  return canUseLegacySourceTag(context) ? [hashed, legacy] : [hashed];
}

/**
 * Source tags are case-insensitive in Anki. A foreign source tag vetoes
 * ownership, even when the note also carries one of the expected tags. Child
 * tags under this note's unique hashed tag still belong to it, so a user can
 * organise its cards in Anki's tag hierarchy without losing ownership.
 */
export function sourceTagOwnership(
  tags: readonly string[] | undefined,
  [hashed, legacy]: readonly [string, string]
): 'exact' | 'legacy' | undefined {
  const normalized = tags?.map((tag) => tag.toLowerCase()) ?? [];
  const exactTag = hashed.toLowerCase();
  const legacyTag = legacy.toLowerCase();
  const childTag = `${exactTag}::`;
  if (
    normalized.some(
      (tag) =>
        tag.startsWith(SOURCE_TAG_PREFIX) &&
        tag !== exactTag &&
        tag !== legacyTag &&
        !tag.startsWith(childTag)
    )
  ) {
    return undefined;
  }
  if (normalized.includes(exactTag)) return 'exact';
  if (normalized.includes(legacyTag)) return 'legacy';
  return undefined;
}
