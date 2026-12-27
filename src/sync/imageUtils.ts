import { createHash } from 'crypto';
import { App, TFile, arrayBufferToBase64, requestUrl } from 'obsidian';
import { IMAGE_DOWNLOAD_TIMEOUT_MS, MEDIA_FILENAME_PREFIX } from '../constants';
import { withTimeout } from './requestTimeout';
import type { PreparedMedia } from './types';

/**
 * Attach the original error as `cause` while targeting ES2018, where the
 * `ErrorOptions` argument is not part of the type library.
 */
function errorWithCause(message: string, cause: unknown): Error {
  const error = new Error(message) as Error & { cause?: unknown };
  error.cause = cause;
  return error;
}

export function sanitizeMediaFilename(
  filename: string,
  notePath: string,
  sourceIdentity: string,
  base64: string
): string {
  const base = (filename || 'image.png').replace(/[^a-zA-Z0-9._-]/g, '_');
  const source = JSON.stringify([notePath.replace(/\\/g, '/'), sourceIdentity.replace(/\\/g, '/')]);
  const hash = createHash('sha256')
    .update(source)
    .update(base64, 'base64')
    .digest('hex')
    .slice(0, 32);
  // Never write to the old path-only name. Other notes may still reference it.
  return `${MEDIA_FILENAME_PREFIX}v2_${hash}_${base}`;
}

const IMG_SRC_PATTERN = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
// Conservative fallback for field markup the tag parser cannot read. Only the
// plugin's own media can be deleted, so a prefixed token anywhere in a field
// counts as a reference and keeps that file.
const PLUGIN_MEDIA_PATTERN = new RegExp(`${MEDIA_FILENAME_PREFIX}[A-Za-z0-9._-]*`, 'g');

/** Strips a local path or bare filename of everything but its last segment. */
function localMediaFilename(src: string): string | null {
  const value = src.trim();
  if (!value) return null;
  // Absolute schemes (http:, https:, data:, ...) and protocol-relative URLs are
  // remote, never Anki media names.
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) return null;
  const name = value.split(/[\\/]/).pop()?.trim() ?? '';
  return name && !/[\s"'<>]/.test(name) ? name : null;
}

/** Local media filenames an Anki field references through `<img src="...">`. */
export function extractMediaFilenames(fieldValue: string): string[] {
  const names = new Set<string>();
  const pattern = new RegExp(IMG_SRC_PATTERN.source, 'gi');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(fieldValue))) {
    const name = localMediaFilename(match[1] ?? match[2] ?? match[3] ?? '');
    if (name) names.add(name);
  }
  for (const token of fieldValue.match(PLUGIN_MEDIA_PATTERN) ?? []) names.add(token);
  return [...names];
}

export function getImageFilename(pathOrUrl: string): string {
  try {
    const url = new URL(pathOrUrl, 'http://dummy.com');
    const pathname = url.pathname;
    const parts = pathname.split('/');
    const filename = parts[parts.length - 1];
    return filename || 'image.png';
  } catch {
    const parts = pathOrUrl.split('/');
    return parts[parts.length - 1] || 'image.png';
  }
}

const MAX_DOWNLOAD_SIZE_BYTES = 10 * 1024 * 1024;
const ALLOWED_SCHEMES = ['http:', 'https:'];

function isHttpUrl(value: string): boolean {
  try {
    return ALLOWED_SCHEMES.includes(new URL(value).protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveImageSource(
  app: App,
  imagePath: string,
  notePath: string
): TFile | string | null {
  if (!imagePath) return null;

  if (isHttpUrl(imagePath)) {
    return imagePath;
  }

  const file = app.metadataCache.getFirstLinkpathDest(imagePath, notePath);
  return file;
}

export async function prepareImageMedia(
  app: App,
  imagePath: string,
  notePath: string
): Promise<PreparedMedia> {
  const source = resolveImageSource(app, imagePath, notePath);
  if (typeof source !== 'string' && !(source instanceof TFile)) {
    throw new Error(`Could not resolve image path: ${imagePath}`);
  }

  const sourceIdentity = typeof source === 'string' ? source : source.path;
  const originalName =
    (typeof source === 'string' ? '' : source.name) || getImageFilename(sourceIdentity);
  const data =
    typeof source === 'string'
      ? await downloadImageToBase64(source)
      : await readImageFileToBase64(app, source);
  return { filename: sanitizeMediaFilename(originalName, notePath, sourceIdentity, data), data };
}

export async function readImageFileToBase64(app: App, file: TFile): Promise<string> {
  if (file.stat?.size > MAX_DOWNLOAD_SIZE_BYTES) {
    throw new Error(`Image too large (${file.stat.size} bytes, max ${MAX_DOWNLOAD_SIZE_BYTES})`);
  }

  try {
    const arrayBuffer = await app.vault.readBinary(file);
    return arrayBufferToBase64(arrayBuffer);
  } catch (e: unknown) {
    console.warn('PandaZap: failed to read image file', file.path, e);
    throw errorWithCause(`Failed to read image file: ${file.path}`, e);
  }
}

export async function downloadImageToBase64(url: string): Promise<string> {
  const parsed = new URL(url);
  if (!ALLOWED_SCHEMES.includes(parsed.protocol)) {
    throw new Error(`Blocked download from disallowed scheme: ${parsed.protocol}`);
  }

  try {
    const response = await withTimeout(
      requestUrl({ url, method: 'GET', throw: false }),
      `Image download from ${url} timed out after ${IMAGE_DOWNLOAD_TIMEOUT_MS} ms. Check the image URL and your network connection.`,
      IMAGE_DOWNLOAD_TIMEOUT_MS
    );

    if (response.status >= 400) {
      throw new Error(`Download failed with status ${response.status}`);
    }

    const contentLength = response.headers?.['content-length'];
    if (contentLength && parseInt(contentLength) > MAX_DOWNLOAD_SIZE_BYTES) {
      throw new Error(`Image too large (${contentLength} bytes, max ${MAX_DOWNLOAD_SIZE_BYTES})`);
    }

    const arrayBuffer = response.arrayBuffer;
    if (arrayBuffer.byteLength > MAX_DOWNLOAD_SIZE_BYTES) {
      throw new Error(`Downloaded image exceeds size limit (${arrayBuffer.byteLength} bytes)`);
    }

    return arrayBufferToBase64(arrayBuffer);
  } catch (e: unknown) {
    console.warn('PandaZap: failed to download image', url, e);
    if (e instanceof Error) throw e;
    throw errorWithCause(`Failed to download image from ${url}`, e);
  }
}
