'use strict';

// Fetches explicit song cover art (HTTPS URL) for Discord Rich Presence.
// Zero dependencies: uses Node 18+/20+ built-in fetch with iTunes Search API
// and Deezer Search API as fallback, plus a small JSON cache on disk.

const fs = require('node:fs');
const path = require('node:path');

const MIN_SONG_DURATION_MS = 30_000;
const HIT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MISS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REQUEST_TIMEOUT_MS = 4500;

function stripNoise(text) {
  return String(text || '')
    .replace(/\((?:www\.[^)]+|[^)]*\b(?:kbps|official|audio|video|lyrics?|slowed|reverb|sped\s*up|nightcore|remaster(?:ed)?|hd|hq)\b[^)]*)\)/gi, ' ')
    .replace(/\[(?:[^\]]*(?:official|audio|video|lyrics?|hd|hq|kbps)[^\]]*)\]/gi, ' ')
    .replace(/\b(?:feat\.?|ft\.?)\s+[^-–—()[\]]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMatch(text) {
  return stripNoise(text)
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitArtists(artist) {
  return String(artist || '')
    .split(/,|&|\bx\b|\bfeat\.?\b|\bft\.?\b/i)
    .map((s) => normalizeMatch(s))
    .filter((s) => s.length >= 2);
}

// Extracts { artist, title } from a Soundpad sound entry.
// Returns null if the sound does not look like a real song with an explicit artist + title.
function extractTrackQuery(sound) {
  if (!sound) return null;
  if (sound.durationMs != null && sound.durationMs > 0 && sound.durationMs < MIN_SONG_DURATION_MS) {
    return null;
  }
  let artist = (sound.artist || '').trim();
  let title = (sound.title || '').trim();

  if (!artist) {
    const raw = title || (sound.fileName || '').trim();
    const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(raw);
    if (m) {
      artist = m[1].trim();
      title = m[2].trim();
    }
  }
  if (!artist || !title) return null;

  const cleanArtist = stripNoise(artist);
  const cleanTitle = stripNoise(title);
  if (normalizeMatch(cleanArtist).length < 2 || normalizeMatch(cleanTitle).length < 2) {
    return null;
  }
  return { artist: cleanArtist, title: cleanTitle };
}

function artistMatches(queryArtist, candidateArtist) {
  const cand = normalizeMatch(candidateArtist);
  if (!cand) return false;
  const candParts = splitArtists(candidateArtist);
  const qParts = splitArtists(queryArtist);
  if (!qParts.length) return false;
  for (const qp of qParts) {
    if (cand === qp || candParts.includes(qp)) return true;
    if (qp.length >= 4 && (cand.includes(qp) || candParts.some((cp) => cp.length >= 4 && (cp.includes(qp) || qp.includes(cp))))) {
      return true;
    }
  }
  return false;
}

function titleMatches(queryTitle, candidateTitle) {
  const q = normalizeMatch(queryTitle);
  const c = normalizeMatch(candidateTitle);
  if (!q || !c) return false;
  if (q === c) return true;
  if (q.length >= 4 && c.length >= 4 && (c.includes(q) || q.includes(c))) return true;
  const qt = new Set(q.split(' ').filter((w) => w.length >= 2));
  const ct = new Set(c.split(' ').filter((w) => w.length >= 2));
  if (!qt.size || !ct.size) return false;
  let shared = 0;
  for (const w of qt) if (ct.has(w)) shared++;
  const ratio = shared / Math.max(qt.size, ct.size);
  return ratio >= 0.75;
}

function pickBestCandidate(query, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  const qTitle = normalizeMatch(query.title);
  let best = null;
  let bestScore = 0;
  for (const cand of candidates) {
    if (!cand || !cand.url || !/^https:\/\//i.test(cand.url)) continue;
    if (!artistMatches(query.artist, cand.artist)) continue;
    if (!titleMatches(query.title, cand.title)) continue;
    let score = 1;
    if (normalizeMatch(cand.title) === qTitle) score += 2;
    if (splitArtists(cand.artist).includes(splitArtists(query.artist)[0])) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = cand.url;
    }
  }
  return best;
}

async function fetchJson(url, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS, extraHeaders = null) {
  if (typeof fetchImpl !== 'function') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', ...(extraHeaders || {}) },
    });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function searchItunes(query, fetchImpl) {
  const term = `${query.artist} ${query.title}`;
  const url = 'https://itunes.apple.com/search?entity=song&limit=5&term=' + encodeURIComponent(term);
  const data = await fetchJson(url, fetchImpl);
  if (!data || !Array.isArray(data.results)) return null;
  const candidates = data.results
    .filter((r) => r && r.artworkUrl100)
    .map((r) => ({
      artist: r.artistName || '',
      title: r.trackName || '',
      url: String(r.artworkUrl100).replace(/100x100bb(\.[a-z]+)$/i, '512x512bb$1'),
    }));
  return pickBestCandidate(query, candidates);
}

async function searchDeezer(query, fetchImpl) {
  const term = `${query.artist} ${query.title}`;
  const url = 'https://api.deezer.com/search?limit=5&q=' + encodeURIComponent(term);
  const data = await fetchJson(url, fetchImpl);
  if (!data || !Array.isArray(data.data)) return null;
  const candidates = data.data
    .filter((r) => r && r.album && (r.album.cover_big || r.album.cover_medium))
    .map((r) => ({
      artist: (r.artist && r.artist.name) || '',
      title: r.title || '',
      url: r.album.cover_big || r.album.cover_medium,
    }));
  return pickBestCandidate(query, candidates);
}

async function searchMusicBrainz(query, fetchImpl) {
  const term = `${query.artist} ${query.title}`;
  const url = 'https://musicbrainz.org/ws/2/recording/?fmt=json&limit=5&query=' + encodeURIComponent(term);
  const mbHeaders = { 'User-Agent': 'soundpad-rpc/1.1.0 (https://github.com/why4m3/soundpad-rpc)' };
  const data = await fetchJson(url, fetchImpl, REQUEST_TIMEOUT_MS, mbHeaders);
  if (!data || !Array.isArray(data.recordings)) return null;

  const releaseIds = [];
  const rgIds = [];
  const seenRel = new Set();
  const seenRg = new Set();
  for (const rec of data.recordings) {
    if (!rec || !rec.title) continue;
    const recArtist = (rec['artist-credit'] || []).map((a) => (a && (a.name || (a.artist && a.artist.name))) || '').join(', ');
    if (!artistMatches(query.artist, recArtist)) continue;
    if (!titleMatches(query.title, rec.title)) continue;
    for (const rel of rec.releases || []) {
      if (rel && rel.id && !seenRel.has(rel.id)) {
        seenRel.add(rel.id);
        releaseIds.push(rel.id);
      }
      const rgId = rel && rel['release-group'] && rel['release-group'].id;
      if (rgId && !seenRg.has(rgId)) {
        seenRg.add(rgId);
        rgIds.push(rgId);
      }
    }
  }

  const pickCaaImage = (caa) => {
    const imgs = (caa && Array.isArray(caa.images)) ? caa.images : [];
    const front = imgs.find((i) => i && i.front) || imgs[0];
    if (!front) return null;
    const raw = (front.thumbnails && (front.thumbnails['500'] || front.thumbnails.large)) || front.image;
    if (!raw || typeof raw !== 'string') return null;
    const httpsUrl = raw.replace(/^http:\/\//i, 'https://');
    return /^https:\/\//i.test(httpsUrl) ? httpsUrl : null;
  };

  for (const id of releaseIds.slice(0, 3)) {
    const caa = await fetchJson('https://coverartarchive.org/release/' + id, fetchImpl, REQUEST_TIMEOUT_MS, mbHeaders);
    const img = pickCaaImage(caa);
    if (img) return img;
  }
  for (const id of rgIds.slice(0, 2)) {
    const caa = await fetchJson('https://coverartarchive.org/release-group/' + id, fetchImpl, REQUEST_TIMEOUT_MS, mbHeaders);
    const img = pickCaaImage(caa);
    if (img) return img;
  }
  return null;
}

async function searchAll(query, fetchImpl) {
  let url = await searchItunes(query, fetchImpl);
  if (!url) url = await searchDeezer(query, fetchImpl);
  if (!url) url = await searchMusicBrainz(query, fetchImpl);
  if (url) return url;

  // If the artist field lists multiple names (e.g. "Jvne, Sewerslvt"),
  // retry with each individual artist name.
  const parts = String(query.artist || '')
    .split(/,|&|\bx\b/i)
    .map((s) => stripNoise(s))
    .filter((s) => normalizeMatch(s).length >= 2);
  if (parts.length > 1) {
    for (const part of parts) {
      const sub = { artist: part, title: query.title };
      url = await searchItunes(sub, fetchImpl);
      if (!url) url = await searchDeezer(sub, fetchImpl);
      if (!url) url = await searchMusicBrainz(sub, fetchImpl);
      if (url) return url;
    }
  }
  return null;
}

function cacheKey(query) {
  return normalizeMatch(query.artist) + '||' + normalizeMatch(query.title);
}

class CoverArtResolver {
  constructor({ cacheFile = '', fetchImpl = globalThis.fetch, now = Date.now, logger = null } = {}) {
    this.cacheFile = cacheFile;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.log = logger || { debug() {}, warn() {} };
    this.cache = new Map();
    this.inflight = new Map();
    this.loadCache();
  }

  loadCache() {
    if (!this.cacheFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v === 'object' && typeof v.at === 'number') {
            this.cache.set(k, { url: v.url || null, at: v.at });
          }
        }
      }
    } catch { /* fresh cache */ }
  }

  saveCache() {
    if (!this.cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      const obj = {};
      for (const [k, v] of this.cache.entries()) obj[k] = v;
      const tmp = this.cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch (err) {
      this.log.debug('Не удалось сохранить кэш обложек: ' + err.message);
    }
  }

  getCached(sound) {
    const query = extractTrackQuery(sound);
    if (!query) return { hit: true, url: null };
    const key = cacheKey(query);
    const entry = this.cache.get(key);
    if (!entry) return { hit: false, url: null };
    const ttl = entry.url ? HIT_TTL_MS : MISS_TTL_MS;
    if (this.now() - entry.at > ttl) return { hit: false, url: null };
    return { hit: true, url: entry.url };
  }

  async resolve(sound) {
    const query = extractTrackQuery(sound);
    if (!query) return null;
    const cached = this.getCached(sound);
    if (cached.hit) return cached.url;

    const key = cacheKey(query);
    if (this.inflight.has(key)) return this.inflight.get(key);

    const promise = (async () => {
      try {
        const url = await searchAll(query, this.fetchImpl);
        this.cache.set(key, { url: url || null, at: this.now() });
        this.saveCache();
        if (url) this.log.debug(`Обложка найдена для "${query.artist} - ${query.title}": ${url}`);
        return url || null;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }
}

module.exports = {
  CoverArtResolver,
  extractTrackQuery,
  pickBestCandidate,
  artistMatches,
  titleMatches,
  normalizeMatch,
  stripNoise,
  MIN_SONG_DURATION_MS,
};
