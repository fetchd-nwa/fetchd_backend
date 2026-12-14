import type { FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';

/**
 * The NUL sweep (O-ANNOUNCE-FIXES S6, F-L5; designs/o-announce-fixes.md §9; wire 9.3.0-pre.10).
 *
 * Postgres holds no U+0000 in `text` (22021) or `jsonb` (22P05), so a NUL that reached a write
 * answered 500, and a few routes dropped it and saved the rest. One `preValidation` hook
 * (`server.ts`) refuses it in a request's body, query or path instead, with 400 `bad_request`
 * naming where it was. It runs before auth (a preHandler) and before every handler: an unsigned
 * request holding a NUL gets 400, not 401, and on every route it reaches nothing is written, no
 * money moves and Stripe is never called. Only U+0000: a route that refuses every control
 * character (announcements, the settings) keeps doing so.
 */

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * `false` skips the NUL hook on this route; absent means walk. Exactly five routes set it,
     * each with a comment saying why (§9): the two signed webhooks, the signed tick, and the
     * staff settings PATCH on its two paths. `nul-guard.test.ts` (P-S6-3) fails when that set
     * changes.
     */
    nulGuard?: boolean;
  }
}

/** One value on the walk: what it is, and how it was reached (for the path, built only on a find). */
interface Frame {
  readonly value: unknown;
  readonly parent: Frame | null;
  readonly key: string | null;
}

/** A path segment as the message prints it: a key's own NUL is written out, never sent back. */
const printable = (segment: string): string => segment.replaceAll('\u0000', '\\u0000');

function pathOf(frame: Frame): string {
  const segments: string[] = [];
  for (let at: Frame | null = frame; at !== null; at = at.parent) {
    if (at.key !== null) segments.push(printable(at.key));
  }
  return segments.length === 0 ? '(root)' : segments.reverse().join('.');
}

/**
 * The path to the first U+0000 in `root`, in a string or an object key, or `null`. Paths are
 * Zod's spelling (`lesson_address.line1`, `focus.descriptor_keys.1`; `(root)` for the value
 * itself).
 *
 * Iterative, on an explicit stack: a 1 MiB body of nested arrays (about 500,000 deep, which
 * `JSON.parse` accepts) would overflow the call stack of a recursive walk, and that `RangeError`
 * would be a 500 that pages a human. A parent pointer per frame keeps the path out of the walk
 * (no copy per level). A `Buffer` or any other typed array is skipped: the media proxy's raw
 * body (`routes/media.ts`) is bytes, where a zero is no character, and walking its indices would
 * visit every byte.
 */
export function findNul(root: unknown): string | null {
  const stack: Frame[] = [{ value: root, parent: null, key: null }];
  for (let frame = stack.pop(); frame !== undefined; frame = stack.pop()) {
    const { value } = frame;
    if (typeof value === 'string') {
      if (value.includes('\u0000')) return pathOf(frame);
      continue;
    }
    if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) continue;
    if (Array.isArray(value)) {
      // Pushed last to first, so the first element is walked first.
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: value[i], parent: frame, key: String(i) });
      }
      continue;
    }
    const keys = Object.keys(value);
    for (const key of keys) {
      if (key.includes('\u0000')) return pathOf({ value: undefined, parent: frame, key });
    }
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i] as string;
      stack.push({ value: (value as Record<string, unknown>)[key], parent: frame, key });
    }
  }
  return null;
}

/**
 * The global `preValidation` hook (`server.ts`): 400 `bad_request`
 * `invalid body|query|params: <path>: must not hold a NUL character`, unless the route set
 * `config: { nulGuard: false }`.
 */
export async function refuseNul(request: FastifyRequest): Promise<void> {
  if (request.routeOptions.config.nulGuard === false) return;
  for (const [where, value] of [
    ['body', request.body],
    ['query', request.query],
    ['params', request.params],
  ] as const) {
    const at = findNul(value);
    if (at !== null) {
      throw new ApiError('bad_request', `invalid ${where}: ${at}: must not hold a NUL character`);
    }
  }
}
