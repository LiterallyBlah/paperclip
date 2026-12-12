/**
 * Image sources a card may load inline (BLA-10075).
 *
 * Cards are written by agents and shown to the board, so they load only
 * Paperclip's own stored files: `/api/attachments/{id}/content` and
 * `/api/assets/{id}/content` on this origin. Any other image URL stays a
 * reference link and is never fetched, so a card cannot put a tracking pixel
 * or a third-party request into the board's browser.
 */

const PAPERCLIP_IMAGE_PATH = /^\/api\/(?:attachments|assets)\/[A-Za-z0-9-]+\/content$/;

const RELATIVE_BASE = "https://paperclip.invalid";

function currentOrigin(): string | null {
  return typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
    ? window.location.origin
    : null;
}

/** Returns the same-origin path to load, or null when the image must stay a link. */
export function inlinePaperclipImageSrc(src: unknown): string | null {
  if (typeof src !== "string") return null;
  const trimmed = src.trim();
  if (!trimmed || /[\u0000-\u001f\\]/.test(trimmed)) return null;
  const relative = trimmed.startsWith("/") && !trimmed.startsWith("//");
  const origin = relative ? RELATIVE_BASE : currentOrigin();
  if (!origin) return null;
  try {
    const url = new URL(trimmed, RELATIVE_BASE);
    if (url.origin !== origin || !PAPERCLIP_IMAGE_PATH.test(url.pathname)) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}
