/**
 * Pictures in a ticket: pasted into its text, or attached.
 *
 * Reading the ticket only lists them. They are downloaded by a separate
 * command, because a picture can show personal data that nothing here can mask.
 *
 * Status: written against the usual Agility addresses (attachment.img/<id>,
 * embedded.img/<id>) and exercised against the mock only.
 */

import { AutoDevError, ErrorCodes } from '../../core/errors.js';

const MAX_IMAGES = 20;
const MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_PATH = /^\/[\w-]+\.img\/\d+$/i;

/**
 * What the bytes are, by their first few. The name and type the server gives are not relied on.
 * @param {Buffer} bytes
 * @returns {'png' | 'jpg' | 'gif' | 'webp' | null}
 */
export function imageTypeOf(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  const head = bytes.subarray(0, 12).toString('latin1');
  if (/^GIF8[79]a/.test(head)) return 'gif';
  if (/^RIFF[\s\S]{4}WEBP$/.test(head)) return 'webp';
  return null;
}

/**
 * The path of a picture below the Agility address, or null for anything that is not one of its pictures.
 * A ticket's author chooses this text, and the request carries the user's sign-in: nothing else is fetched.
 * @param {string} src
 * @param {string} baseUrl
 */
export function imagePath(src, baseUrl) {
  try {
    const base = new URL(`${baseUrl.replace(/\/+$/, '')}/`);
    const url = new URL(src, base);
    if (url.origin !== base.origin || url.username || url.password || !url.pathname.startsWith(base.pathname)) return null;
    const relative = `/${url.pathname.slice(base.pathname.length)}`;
    return IMAGE_PATH.test(relative) ? relative : null;
  } catch {
    return null;
  }
}

/**
 * @param {import('../../core/auth.js').Transport} transport
 * @param {Array<{ id: string, src: string }>} images
 * @returns {Promise<{ found: Array<{ id: string, type: string, bytes: Buffer }>, failed: Array<{ id: string, reason: string }> }>}
 */
export async function downloadImages(transport, images) {
  /** @type {Array<{ id: string, type: string, bytes: Buffer }>} */
  const found = [];
  /** @type {Array<{ id: string, reason: string }>} */
  const failed = [];
  for (const [index, image] of images.entries()) {
    const fail = (/** @type {string} */ reason) => failed.push({ id: image.id, reason });
    if (index >= MAX_IMAGES) {
      fail(`only the first ${MAX_IMAGES} pictures are downloaded`);
      continue;
    }
    /** @type {Buffer} */
    let bytes;
    const embedded = /^data:image\/[\w.+-]+;base64,/i.exec(image.src);
    if (embedded) {
      bytes = Buffer.from(image.src.slice(embedded[0].length), 'base64');
    } else {
      const path = imagePath(image.src, transport.baseUrl);
      if (!path) {
        fail('it is not stored in Agility under an address this can read');
        continue;
      }
      try {
        const response = await transport.request({ path, binary: true, headers: { accept: 'image/*' }, maxBytes: MAX_BYTES });
        bytes = response.bytes ?? Buffer.alloc(0);
      } catch (error) {
        const known = error instanceof AutoDevError ? error : null;
        // Not signed in is the same for every picture, and the user can put it right.
        if (known && (known.code === ErrorCodes.AUTH_REQUIRED || known.code === ErrorCodes.AUTH_FAILED)) throw error;
        fail(known ? known.message : 'the download failed');
        continue;
      }
    }
    const type = imageTypeOf(bytes);
    if (bytes.length > MAX_BYTES) fail(`it is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    else if (!type) fail('what came back is not a PNG, JPEG, GIF or WebP picture');
    else found.push({ id: image.id, type, bytes });
  }
  return { found, failed };
}
