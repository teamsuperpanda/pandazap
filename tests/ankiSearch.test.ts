import { describe, expect, it } from 'vitest';
import { pluginNoteQuery } from '../src/sync/ankiSearch';

describe('plugin note search', () => {
  it('quotes terms and escapes literal wildcards, quotes, and backslashes', () => {
    expect(
      pluginNoteQuery({
        deckName: String.raw`Folder::Topic (draft) "A*B" \_ %`,
        sourceTag: String.raw`source:Topic_(draft)"*".md`,
      })
    ).toBe(
      String.raw`deck:"Folder::Topic (draft) \"A\*B\" \\\_ %" tag:panda-zap tag:"source:Topic\_(draft)\"\*\".md"`
    );
  });

  it.each(['current', 'filtered'])(
    'looks up the literal %s deck, not the search keyword',
    (name) => {
      expect(pluginNoteQuery({ deckName: name })).toBe(
        `deck:"${name.toUpperCase()}" tag:panda-zap`
      );
    }
  );
});
