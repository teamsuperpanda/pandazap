import { PLUGIN_TAG } from '../constants';

function quoteSearchValue(value: string): string {
  // Quotes protect the term boundaries, but Anki still interprets glob characters inside them.
  return `"${value.replace(/[\\"*_]/g, '\\$&')}"`;
}

function deckSearchValue(deckName: string): string {
  // These lowercase keywords have special meanings even in quotes. Names match
  // case-insensitively, so changing case makes Anki search for the actual deck.
  const name =
    deckName === 'current' || deckName === 'filtered' ? deckName.toUpperCase() : deckName;
  return quoteSearchValue(name);
}

export function pluginNoteQuery({
  deckName,
  sourceTag,
}: { deckName?: string; sourceTag?: string } = {}): string {
  const terms = [];
  if (deckName !== undefined) terms.push(`deck:${deckSearchValue(deckName)}`);
  terms.push(`tag:${PLUGIN_TAG}`);
  // Anki includes descendant tags. Callers must check the exact source tag in notesInfo.
  if (sourceTag !== undefined) terms.push(`tag:${quoteSearchValue(sourceTag)}`);
  return terms.join(' ');
}
