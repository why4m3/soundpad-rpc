'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CoverArtResolver,
  extractTrackQuery,
  pickBestCandidate,
} = require('../src/cover-art');
const { buildActivity } = require('../src/presence');
const { DEFAULTS } = require('../src/config');

test('extractTrackQuery parses artist + title and skips short sound effects', () => {
  assert.deepEqual(
    extractTrackQuery({ artist: 'Sewerslvt', title: 'Pretty Cvnt', durationMs: 221000 }),
    { artist: 'Sewerslvt', title: 'Pretty Cvnt' },
  );
  assert.deepEqual(
    extractTrackQuery({ artist: '', title: 'IC3PEAK - Смерти больше нет (www.hotplayer.ru)', durationMs: 180000 }),
    { artist: 'IC3PEAK', title: 'Смерти больше нет' },
  );
  assert.equal(
    extractTrackQuery({ artist: 'Sewerslvt', title: 'Short Clip', durationMs: 5000 }),
    null,
  );
  assert.equal(
    extractTrackQuery({ artist: '', title: 'мужик крутится на стуле', durationMs: 60000 }),
    null,
  );
});

test('pickBestCandidate enforces strict artist and title matching', () => {
  const query = { artist: 'Cynthoni, Sewerslvt', title: 'Grinding Of The Teeth' };
  const url = pickBestCandidate(query, [
    { artist: 'Random Band', title: 'Grinding Of The Teeth', url: 'https://example.com/wrong.jpg' },
    { artist: 'Cynthoni & Sewerslvt', title: 'Grinding of the Teeth', url: 'https://example.com/right.jpg' },
  ]);
  assert.equal(url, 'https://example.com/right.jpg');

  const none = pickBestCandidate(query, [
    { artist: 'Sewerslvt', title: 'Completely Different Song', url: 'https://example.com/no.jpg' },
  ]);
  assert.equal(none, null);
});

test('CoverArtResolver fetches, upgrades iTunes artwork to 512x512, and caches to disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-cover-'));
  const cacheFile = path.join(dir, 'cover-cache.json');
  let calls = 0;
  const fakeFetch = async (url) => {
    calls++;
    assert.match(url, /itunes\.apple\.com/);
    return {
      ok: true,
      async json() {
        return {
          results: [
            {
              artistName: 'Sewerslvt',
              trackName: 'Pretty Cvnt',
              artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg',
            },
          ],
        };
      },
    };
  };

  try {
    const resolver = new CoverArtResolver({ cacheFile, fetchImpl: fakeFetch });
    const sound = { artist: 'Sewerslvt', title: 'Pretty Cvnt', durationMs: 221000 };
    const url1 = await resolver.resolve(sound);
    assert.equal(url1, 'https://is1-ssl.mzstatic.com/image/thumb/x/512x512bb.jpg');
    assert.equal(calls, 1);

    // Reload from disk cache: no second network call
    const resolver2 = new CoverArtResolver({ cacheFile, fetchImpl: fakeFetch });
    assert.deepEqual(resolver2.getCached(sound), {
      hit: true,
      url: 'https://is1-ssl.mzstatic.com/image/thumb/x/512x512bb.jpg',
    });
    const url2 = await resolver2.resolve(sound);
    assert.equal(url2, url1);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('CoverArtResolver retries individual artists for multi-artist tags like "Jvne, Sewerslvt"', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(decodeURIComponent(url));
    if (url.includes('itunes.apple.com') && decodeURIComponent(url).includes('term=Sewerslvt Pretty Cvnt')) {
      return {
        ok: true,
        async json() {
          return {
            results: [
              {
                artistName: 'Sewerslvt',
                trackName: 'Pretty Cvnt',
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/p/100x100bb.jpg',
              },
            ],
          };
        },
      };
    }
    return { ok: true, async json() { return { results: [], data: [] }; } };
  };

  const resolver = new CoverArtResolver({ fetchImpl: fakeFetch });
  const url = await resolver.resolve({
    artist: 'Jvne, Sewerslvt',
    title: 'Pretty Cvnt (Slowed)',
    durationMs: 204000,
  });
  assert.equal(url, 'https://is1-ssl.mzstatic.com/image/thumb/p/512x512bb.jpg');
  assert.ok(seen.some((u) => u.includes('term=Sewerslvt Pretty Cvnt')));
});

test('CoverArtResolver falls back to MusicBrainz + Cover Art Archive', async () => {
  const fakeFetch = async (url) => {
    if (url.includes('musicbrainz.org')) {
      return {
        ok: true,
        async json() {
          return {
            recordings: [
              {
                title: 'I Love It When You Suffer',
                'artist-credit': [{ name: 'Sewerslvt' }],
                releases: [{ id: 'rel-123', title: 'Sewer//Slvt' }],
              },
            ],
          };
        },
      };
    }
    if (url.includes('coverartarchive.org/release/rel-123')) {
      return {
        ok: true,
        async json() {
          return {
            images: [
              { front: true, thumbnails: { '500': 'http://coverartarchive.org/release/rel-123/front-500.jpg' } },
            ],
          };
        },
      };
    }
    return { ok: true, async json() { return { results: [], data: [] }; } };
  };

  const resolver = new CoverArtResolver({ fetchImpl: fakeFetch });
  const url = await resolver.resolve({
    artist: 'Sewerslvt',
    title: 'I Love It When You Suffer',
    durationMs: 237000,
  });
  assert.equal(url, 'https://coverartarchive.org/release/rel-123/front-500.jpg');
});

test('buildActivity prefers coverUrl over fallback large_image', () => {
  const sample = { status: 'PLAYING', positionMs: 1000, durationMs: 221000, at: 10000 };
  const sound = { index: 1, title: 'Pretty Cvnt', artist: 'Sewerslvt', fileName: 'Pretty Cvnt' };
  const actWithCover = buildActivity({
    sample,
    sound,
    category: 'Sewerslvt',
    config: { ...DEFAULTS, large_image: 'troll', large_text: '' },
    coverUrl: 'https://example.com/cover.jpg',
  });
  assert.equal(actWithCover.assets.large_image, 'https://example.com/cover.jpg');

  const actFallback = buildActivity({
    sample,
    sound,
    category: 'Sewerslvt',
    config: { ...DEFAULTS, large_image: 'troll', large_text: '' },
    coverUrl: null,
  });
  assert.equal(actFallback.assets.large_image, 'troll');
});
