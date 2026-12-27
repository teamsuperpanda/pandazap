import { describe, it, expect } from 'vitest';
import { extractQACardsFromText } from '../src/sync/extractionUtils';
import { PandaZapSettings, DEFAULT_SETTINGS } from '../src/sync/types';

describe('extractQACardsFromText with Images', () => {
  const settings: PandaZapSettings = { ...DEFAULT_SETTINGS };

  it('should extract image from I: tag with Obsidian link', () => {
    const text = `Q: Question
A: Answer
I: [[image.jpg]]`;

    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe('image.jpg');
  });

  it('should extract image from I: tag with Obsidian embedded link', () => {
    const text = `Q: Question
A: Answer
I: ![[image.png]]`;

    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe('image.png');
  });

  it('should extract image from I: tag with Markdown image syntax', () => {
    const text = `Q: Question
A: Answer
I: ![Alt text](path/to/image.jpg)`;

    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe('path/to/image.jpg');
  });

  it.each([
    ['![Map](maps/overview (revised).png "Campus map")', 'maps/overview (revised).png'],
    ["See ![Map](maps/overview (revised).png 'Campus map') below", 'maps/overview (revised).png'],
    ['![Map](<maps/overview (revised).png>)', 'maps/overview (revised).png'],
  ])('extracts the destination from %s', (image, expectedPath) => {
    const cards = extractQACardsFromText(`Q: Which map?\nA: Campus\nI: ${image}`, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe(expectedPath);
  });

  it('continues extracting cards after an unfinished Markdown image with a long path', () => {
    const unfinishedImage =
      '![Campus map](attachments/fieldwork/spring orientation/visitor resources/printed maps/north campus pedestrian routes.png';
    const started = performance.now();
    const cards = extractQACardsFromText(
      `Q: Which map?\nA: Campus\nI: ${unfinishedImage}\n\nQ: Which building? A: Library`,
      settings
    );
    expect(performance.now() - started).toBeLessThan(1000);
    expect(cards).toEqual([
      { question: 'Which map?', answer: 'Campus', image: unfinishedImage },
      { question: 'Which building?', answer: 'Library' },
    ]);
  });

  it('should extract image from I: tag with raw path', () => {
    const text = `Q: Question
A: Answer
I: path/to/image.png`;

    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe('path/to/image.png');
  });

  it('should handle single-line Q/A/I format', () => {
    const text = `Q: Question A: Answer I: [[image.jpg]]`;
    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].question).toBe('Question');
    expect(cards[0].answer).toBe('Answer');
    expect(cards[0].image).toBe('image.jpg');
  });

  it('should handle custom Image word', () => {
    const customSettings = { ...settings, imageWord: 'Img' };
    const text = `Q: Question
A: Answer
Img: [[custom.jpg]]`;

    const cards = extractQACardsFromText(text, customSettings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBe('custom.jpg');
  });

  it('should ignore I: tag if it does not contain a valid image', () => {
    const text = `Q: Question
A: Answer
I: `; // empty I tag
    const cards = extractQACardsFromText(text, settings);
    expect(cards).toHaveLength(1);
    expect(cards[0].image).toBeUndefined();
  });
});
