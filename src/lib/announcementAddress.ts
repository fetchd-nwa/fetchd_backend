/**
 * The address rule (items 116-121; design `designs/o-announce-fixes.md` §5.4, "The address rule",
 * r2 · L7, r3.6 · AN-57 (a), r3.7 · L3): an address the app opens as written. One exported function
 * per repo, the same three steps in each (backend here, portal
 * `src/features/announcements/lib/announcementAddress.ts`, mobile `src/lib/announcementAddress.ts`).
 * S2 checks an announcement's links with it; S5 points the button's website address at it.
 *
 * Given the TRIMMED string `s` (the caller trims; the function checks `s` exactly as given, as the
 * app checks each address it receives):
 *   1. `s` is at most 2000 characters, starts with the literal `https://` (lower case), and holds no
 *      backslash and no control character (`\p{Cc}`).
 *   2. The host as written (after `https://`, up to the first `/`, `?` or `#`, or the end;
 *      lower-cased; a trailing `:443` dropped) holds no `@` (no user or password) and no character
 *      outside printable ASCII, U+0021-U+007E.
 *   3. `new URL(s)` parses, its protocol is `https:`, and its host, lower-cased, equals the host as
 *      written.
 *
 * Why both host clauses: the app's `URL` (`whatwg-url-without-unicode`) neither lower-cases nor
 * punycodes a host, and Node's does both. With step 2's ASCII clause and step 3's lower-casing,
 * every address Node accepts the app accepts: `https://EXAMPLE.com/Path` is accepted (and stored as
 * typed), `https://bücher.de/` and a host holding a soft hyphen (`https://exa­mple.com/`) are
 * refused. U+0020 is outside step 2's range here; the app's copy allows it (`/[^\x20-\x7e]/`) and
 * answers a space the same way (a space inside a host fails both parsers; at the end the parser cuts
 * it and step 3 refuses). The 3.6 read's L4: neither side is "corrected".
 */

/** D20's website limit, shared with the button's address. */
export const ADDRESS_MAX = 2000;

const HTTPS = 'https://';
const CONTROL = /\p{Cc}/u;
/** Outside printable ASCII without the space: U+0021-U+007E is the only range a host may hold. */
const OUTSIDE_PRINTABLE_ASCII = /[^\x21-\x7e]/;

/** Step 2's host: after `https://` up to the first `/`, `?` or `#`; lower-cased; `:443` dropped. */
function hostAsWritten(s: string): string {
  const rest = s.slice(HTTPS.length);
  const end = rest.search(/[/?#]/);
  const host = (end === -1 ? rest : rest.slice(0, end)).toLowerCase();
  return host.endsWith(':443') ? host.slice(0, -':443'.length) : host;
}

/** `s` (already trimmed) is an address the app opens as written (the three steps above). */
export function addressAppOpens(s: string): boolean {
  // 1.
  if (s.length > ADDRESS_MAX || !s.startsWith(HTTPS) || s.includes('\\') || CONTROL.test(s)) {
    return false;
  }
  // 2.
  const written = hostAsWritten(s);
  if (written.includes('@') || OUTSIDE_PRINTABLE_ASCII.test(written)) return false;
  // 3.
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.host.toLowerCase() === written;
}

/** The hosts whose links open as videos (§5.4): YouTube's and Vimeo's. */
const VIDEO_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'vimeo.com',
  'www.vimeo.com',
  'player.vimeo.com',
]);

/**
 * A stored link's `kind` (§5.4): `video` when its host is YouTube's or Vimeo's, else `link`. The
 * server decides it, at read, from an address that passed {@link addressAppOpens}; one that no
 * longer parses (never stored) reads as a plain link.
 */
export function linkKindOf(address: string): 'link' | 'video' {
  try {
    return VIDEO_HOSTS.has(new URL(address).hostname.toLowerCase()) ? 'video' : 'link';
  } catch {
    return 'link';
  }
}
