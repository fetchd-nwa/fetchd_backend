import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressAppOpens, linkKindOf } from '../src/lib/announcementAddress.js';

/**
 * The address rule (items 116-121; design `designs/o-announce-fixes.md` §5.4 "The address rule",
 * r2 · L7, r3.6 · AN-57 (a), r3.7 · L3): `addressAppOpens(s)` on the TRIMMED string, the same three
 * steps as the portal's and the app's copies. The three answers the note names for all three
 * repos come first; each other case is one step's own refusal.
 */

test('AN-57 (a): the three named answers: https://EXAMPLE.com/Path accepted; bücher.de and a soft hyphen in the host refused', () => {
  assert.equal(addressAppOpens('https://EXAMPLE.com/Path'), true, 'step 3 compares the host lower-cased');
  assert.equal(addressAppOpens('https://bücher.de/'), false, 'step 2: ü is outside U+0021-U+007E');
  assert.equal(addressAppOpens('https://exa­mple.com/'), false, 'step 2: U+00AD is outside U+0021-U+007E');
});

test('step 1: at most 2000 characters, a literal lowercase https://, no backslash, no control character', () => {
  const host = 'https://example.com/';
  assert.equal(addressAppOpens(host + 'a'.repeat(2000 - host.length)), true, '2000 exactly');
  assert.equal(addressAppOpens(host + 'a'.repeat(2001 - host.length)), false, '2001');
  assert.equal(addressAppOpens('http://example.com/'), false, 'http');
  assert.equal(addressAppOpens('HTTPS://example.com/'), false, 'an upper-case scheme');
  assert.equal(addressAppOpens(' https://example.com/'), false, 'the function never trims: its caller does');
  assert.equal(addressAppOpens('https://example.com\\@evil.com'), false, 'a backslash');
  assert.equal(addressAppOpens('https://example.com/a\u0007b'), false, 'U+0007');
  assert.equal(addressAppOpens('https://example.com/a\u0085b'), false, 'U+0085 (Cc)');
});

test('step 2: the host as written holds no @ and nothing outside U+0021-U+007E (a space included); :443 dropped', () => {
  assert.equal(addressAppOpens('https://user:pass@example.com/'), false, 'a user and password');
  assert.equal(addressAppOpens('https://@example.com/'), false, 'an empty user');
  assert.equal(addressAppOpens('https://example.com/@team'), true, 'an @ after the host is the path');
  assert.equal(addressAppOpens('https://exa mple.com/'), false, 'U+0020 inside the host');
  assert.equal(addressAppOpens('https://example.com:443/x'), true, ':443 is the default port');
  assert.equal(addressAppOpens('https://EXAMPLE.COM:443'), true);
  assert.equal(addressAppOpens('https://example.com:8443/x'), true, 'another port, written as parsed');
});

test('step 3: new URL parses, https:, and its host lower-cased equals the host as written', () => {
  assert.equal(addressAppOpens('https://'), false, 'no host');
  assert.equal(addressAppOpens('https:///example.com'), false, 'the parser finds a host the text does not hold there');
  assert.equal(addressAppOpens('https://exa%6Dple.com/'), false, 'percent-encoded: parsed to example.com');
  assert.equal(addressAppOpens('https://xn--bcher-kva.de/'), true, 'punycode as written is ASCII');
  assert.equal(addressAppOpens('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.equal(addressAppOpens('https://example.com?q=1#top'), true, 'a host ending at ?');
});

test('a link is a video on YouTube and Vimeo hosts, else a link (§5.4)', () => {
  for (const url of [
    'https://youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://vimeo.com/76979871',
    'https://www.vimeo.com/76979871',
    'https://player.vimeo.com/video/76979871',
    'https://WWW.YouTube.com/watch?v=dQw4w9WgXcQ',
  ]) {
    assert.equal(linkKindOf(url), 'video', url);
  }
  for (const url of ['https://example.com/', 'https://youtube.co/x', 'https://notyoutube.com/', 'https://vimeo.com.evil.test/']) {
    assert.equal(linkKindOf(url), 'link', url);
  }
});
