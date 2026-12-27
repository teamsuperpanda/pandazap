import { describe, it, expect, vi } from 'vitest';

const { requestUrl, arrayBufferToBase64, TFileMock } = vi.hoisted(() => ({
  requestUrl: vi.fn(),
  arrayBufferToBase64: (buffer: ArrayBuffer) => Buffer.from(buffer).toString('base64'),
  TFileMock: class {},
}));
vi.mock('obsidian', () => ({ requestUrl, arrayBufferToBase64, TFile: TFileMock }));

import {
  downloadImageToBase64,
  sanitizeMediaFilename,
  getImageFilename,
  prepareImageMedia,
  readImageFileToBase64,
  resolveImageSource,
} from '../src/sync/imageUtils';
import { IMAGE_DOWNLOAD_TIMEOUT_MS } from '../src/constants';
import type { App, TFile } from 'obsidian';

describe('sanitizeMediaFilename', () => {
  const data = 'aW1hZ2U=';
  const source = 'assets/img.png';

  it('prepends pandazap prefix with hash', () => {
    const result = sanitizeMediaFilename('image.png', 'path/to/note.md', source, data);
    expect(result).toMatch(/^pandazap_v2_[a-f0-9]{32}_image\.png$/);
  });

  it('preserves extension', () => {
    const result = sanitizeMediaFilename('photo.jpg', 'note.md', source, data);
    expect(result).toMatch(/\.jpg$/);
  });

  it('generates same result for same inputs', () => {
    const a = sanitizeMediaFilename('img.png', 'same/path.md', source, data);
    const b = sanitizeMediaFilename('img.png', 'same/path.md', source, data);
    expect(a).toBe(b);
  });

  it('generates different results for different source paths', () => {
    const a = sanitizeMediaFilename('img.png', 'note1.md', source, data);
    const b = sanitizeMediaFilename('img.png', 'note2.md', source, data);
    expect(a).not.toBe(b);
  });

  it('generates different results for same-named images from different source paths', () => {
    const a = sanitizeMediaFilename('img.png', 'note.md', 'assets/one/img.png', data);
    const b = sanitizeMediaFilename('img.png', 'note.md', 'assets/two/img.png', data);
    expect(a).not.toBe(b);
  });

  it('replaces unsafe characters with underscores', () => {
    const result = sanitizeMediaFilename('my image file!.png', 'note.md', source, data);
    expect(result).not.toContain(' ');
    expect(result).not.toContain('!');
    expect(result).toMatch(/\.png$/);
  });
});

describe('image source handling', () => {
  const localImage = Object.assign(new TFileMock(), {
    name: 'image.png',
    path: 'assets/one/image.png',
    stat: { size: 123 },
  }) as TFile;
  const getFirstLinkpathDest = vi.fn(() => localImage);
  const app = {
    metadataCache: {
      getFirstLinkpathDest,
    },
    vault: {
      readBinary: vi.fn(async () => new TextEncoder().encode('same data').buffer),
    },
  } as unknown as App;

  it('recognizes HTTP URLs regardless of scheme casing', () => {
    const source = resolveImageSource(app, 'HTTPS://example.com/image.png', 'note.md');
    expect(source).toBe('HTTPS://example.com/image.png');
    expect(getFirstLinkpathDest).not.toHaveBeenCalled();
  });

  it('uses the resolved full source path in the stored filename', async () => {
    const first = await prepareImageMedia(app, 'image.png', 'note.md');
    const secondApp = {
      ...app,
      metadataCache: {
        getFirstLinkpathDest: vi.fn(() =>
          Object.assign(new TFileMock(), {
            ...localImage,
            path: 'assets/two/image.png',
          })
        ),
      },
    } as unknown as App;
    const second = await prepareImageMedia(secondApp, 'image.png', 'note.md');

    expect(first.filename).not.toBe(second.filename);
  });

  it('rejects oversized local images before reading the file', async () => {
    const readBinary = vi.fn();
    const oversized = {
      ...localImage,
      stat: { size: 10 * 1024 * 1024 + 1 },
    } as TFile;
    const oversizedApp = { vault: { readBinary } } as unknown as App;

    await expect(readImageFileToBase64(oversizedApp, oversized)).rejects.toThrow('Image too large');
    expect(readBinary).not.toHaveBeenCalled();
  });
});

describe('getImageFilename', () => {
  it('extracts filename from URL', () => {
    expect(getImageFilename('https://example.com/images/photo.jpg')).toBe('photo.jpg');
  });

  it('extracts filename from path', () => {
    expect(getImageFilename('folder/subfolder/image.png')).toBe('image.png');
  });

  it('returns image.png fallback for empty path', () => {
    expect(getImageFilename('')).toBe('image.png');
  });
});

describe('downloadImageToBase64', () => {
  it('rejects a download that never settles once the timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockReset();
      requestUrl.mockImplementation(() => new Promise<never>(() => {}));
      const request = downloadImageToBase64('https://example.com/image.png');
      const rejection = expect(request).rejects.toThrow(
        /Image download from https:\/\/example.com\/image.png timed out after 30000 ms.*network connection/
      );

      await vi.advanceTimersByTimeAsync(IMAGE_DOWNLOAD_TIMEOUT_MS);
      await rejection;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the download timeout timer after a successful response', async () => {
    vi.useFakeTimers();
    try {
      requestUrl.mockReset();
      requestUrl.mockResolvedValue({
        status: 200,
        headers: {},
        arrayBuffer: new TextEncoder().encode('image').buffer,
      });

      const result = await downloadImageToBase64('https://example.com/image.png');

      expect(result).toBe(Buffer.from('image').toString('base64'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
