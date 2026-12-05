'use strict';

/**
 * Тексты песен для страницы /lyrics.
 *
 * Источники по порядку:
 *   1. папка lyrics/ - файлы "Исполнитель - Название.lrc" или ".txt";
 *   2. LRCLIB (https://lrclib.net) - открытая база с синхронизированными
 *      текстами, без токена. Запрос уходит только при смене трека и только
 *      если локального файла нет; результат кладётся в cache/lyrics.
 *
 * Модуль ничего не знает про HTTP-сервер: он отдаёт готовый объект, а
 * маршруты /api/lyrics и /lyrics живут в server.js.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const REQUEST_TIMEOUT_MS = 8000;
const FAILURE_RETRY_MS = 20000;
const USER_AGENT = 'obs-ym-playing/0.1 (local OBS overlay)';

let options = {
  enabled: true,
  provider: 'lrclib',
  lyricsDir: '',
  cacheDir: '',
};

// Не повторяем один и тот же неудачный запрос на каждом опросе.
let failedKey = '';
let failedAt = 0;
const inFlight = new Map();

function configure(next) {
  options = { ...options, ...next };
}

// ---------------------------------------------------------------------------
// имена файлов и локальная папка

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function trackKey(title, artist) {
  return `${normalizeName(artist)}\u0000${normalizeName(title)}`;
}

function fileCandidates(title, artist) {
  const names = [];
  const artistName = normalizeName(artist);
  const titleName = normalizeName(title);
  if (artistName) names.push(`${artistName} - ${titleName}`);
  names.push(titleName);
  return names;
}

function findLocalFile(title, artist) {
  if (!options.lyricsDir || !title) return null;

  let entries;
  try {
    entries = fs.readdirSync(options.lyricsDir, { withFileTypes: true });
  } catch {
    return null; // папки нет - это нормально
  }

  const wanted = fileCandidates(title, artist);
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);

  for (const base of wanted) {
    const match = files.find((file) => {
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.lrc' && ext !== '.txt') return false;
      return normalizeName(path.basename(file, ext)) === base;
    });
    if (match) return path.join(options.lyricsDir, match);
  }

  return null;
}

// ---------------------------------------------------------------------------
// разбор форматов

/**
 * LRC: "[mm:ss.xx] строка", у одной строки может быть несколько меток.
 * Порядок файла сохраняем: строке без метки даём время предыдущей, иначе
 * сортировка сбрасывала бы их в начало и путала текст местами.
 */
function parseLrc(text) {
  const lines = [];
  let hasTime = false;
  let lastTime = null;

  for (const raw of String(text).split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    const content = raw.replace(/\[[^\]]*\]/g, '').trim();

    if (!stamps.length) {
      if (content) {
        lines.push({ time: lastTime, text: content, words: parseWordTimings(content, lastTime) });
      }
      continue;
    }

    for (const stamp of stamps) {
      const minutes = Number(stamp[1]);
      const seconds = Number(stamp[2]);
      const fraction = stamp[3] ? Number(`0.${stamp[3]}`) : 0;
      const time = Math.round((minutes * 60 + seconds + fraction) * 1000);
      if (!Number.isFinite(time)) continue;
      hasTime = true;
      lastTime = time;
      if (content) lines.push({ time, text: content, words: parseWordTimings(content, time) });
    }
  }

  return { lines, synced: hasTime };
}

// Enhanced LRC can place an absolute word timestamp before each word:
// [00:12.00]<00:12.00>Hello <00:12.45>there
function parseWordTimings(content, fallbackTime) {
  const stamps = [...String(content).matchAll(/<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/g)];
  if (!stamps.length) return null;

  const words = [];
  let cursor = 0;
  let active = null;
  for (const stamp of stamps) {
    const before = content.slice(cursor, stamp.index);
    if (active) active.text += before;
    else if (before) words.push({ time: fallbackTime, text: before });

    const minutes = Number(stamp[1]);
    const seconds = Number(stamp[2]);
    const fraction = stamp[3] ? Number(`0.${stamp[3]}`) : 0;
    active = {
      time: Math.round((minutes * 60 + seconds + fraction) * 1000),
      text: '',
    };
    words.push(active);
    cursor = stamp.index + stamp[0].length;
  }

  if (active) active.text += content.slice(cursor);
  else if (content.slice(cursor)) words.push({ time: fallbackTime, text: content.slice(cursor) });
  return words.filter((word) => word.text.length > 0);
}

function parsePlain(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return { lines: lines.map((line) => ({ time: null, text: line, words: null })), synced: false };
}

function readLocalFile(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const ext = path.extname(file).toLowerCase();
  const parsed = ext === '.lrc' ? parseLrc(text) : parsePlain(text);
  if (!parsed.lines.length) return null;
  return {
    source: 'file',
    synced: parsed.synced,
    lines: parsed.lines,
    plain: parsed.lines.map((line) => line.text).join('\n'),
    fetchedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// LRCLIB

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
      },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode === 404) {
          resolve(null);
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`lrclib http ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`lrclib json: ${err.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('lrclib timeout')));
    req.on('error', reject);
  });
}

function cacheFile(key) {
  const hash = crypto.createHash('sha1').update(key).digest('hex');
  return path.join(options.cacheDir, `${hash}.json`);
}

function readCache(key) {
  try {
    const raw = fs.readFileSync(cacheFile(key), 'utf8');
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.lines) && data.lines.length) return data;
  } catch { /* кэша нет или он битый */ }
  return null;
}

function writeCache(key, data) {
  try {
    fs.mkdirSync(options.cacheDir, { recursive: true });
    const tmp = `${cacheFile(key)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, cacheFile(key));
  } catch { /* кэш не критичен */ }
}

function pickBest(results, title, artist) {
  if (!Array.isArray(results) || !results.length) return null;
  const wantedTitle = normalizeName(title);
  const wantedArtist = normalizeName(artist);

  let best = null;
  let bestScore = -1;
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const itemTitle = normalizeName(item.trackName);
    const itemArtist = normalizeName(item.artistName);
    let score = 0;
    if (itemTitle === wantedTitle) score += 2;
    else if (itemTitle.includes(wantedTitle) || wantedTitle.includes(itemTitle)) score += 1;
    if (itemArtist && wantedArtist && itemArtist.includes(wantedArtist)) score += 1;
    if (item.syncedLyrics) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return bestScore > 0 ? best : null;
}

async function fetchLrclib(title, artist, album, durationMs) {
  const params = new URLSearchParams();
  params.set('artist_name', artist || '');
  params.set('track_name', title || '');
  if (album) params.set('album_name', album);
  if (durationMs > 0) params.set('duration', String(Math.round(durationMs / 1000)));

  let item = await getJson(`https://lrclib.net/api/get?${params.toString()}`);

  if (!item || !item.syncedLyrics) {
    const search = new URLSearchParams();
    search.set('q', [artist, title].filter(Boolean).join(' '));
    const results = await getJson(`https://lrclib.net/api/search?${search.toString()}`);
    const best = pickBest(results, title, artist);
    if (best && (best.syncedLyrics || !item)) item = best;
  }

  if (!item) return null;

  if (item.syncedLyrics) {
    const parsed = parseLrc(item.syncedLyrics);
    if (parsed.lines.length) {
      return {
        source: 'lrclib',
        synced: parsed.synced,
        lines: parsed.lines,
        plain: parsed.lines.map((line) => line.text).join('\n'),
        fetchedAt: Date.now(),
      };
    }
  }

  if (item.plainLyrics) {
    const parsed = parsePlain(item.plainLyrics);
    if (parsed.lines.length) {
      return {
        source: 'lrclib',
        synced: false,
        lines: parsed.lines,
        plain: parsed.lines.map((line) => line.text).join('\n'),
        fetchedAt: Date.now(),
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// публичный API модуля

/**
 * Возвращает текст для трека или null. Локальный файл проверяется всегда,
 * поэтому добавленный вручную .lrc подхватывается без перезапуска сервера.
 */
async function getLyrics({ title, artist, album, durationMs }) {
  if (!title) return null;

  const local = findLocalFile(title, artist);
  if (local) {
    try {
      const parsed = readLocalFile(local);
      if (parsed) return parsed;
    } catch { /* битый файл - пробуем другие источники */ }
  }

  if (!options.enabled || options.provider !== 'lrclib') return null;

  const key = trackKey(title, artist);
  const cached = readCache(key);
  if (cached && cached.synced) return cached;
  if (key === failedKey && Date.now() - failedAt < FAILURE_RETRY_MS) return cached || null;

  if (inFlight.has(key)) return inFlight.get(key);

  const fallbackCache = cached;
  const request = fetchLrclib(title, artist, album, durationMs)
    .then((data) => {
      if (data) {
        writeCache(key, data);
        if (!data.synced) {
          failedKey = key;
          failedAt = Date.now();
        }
      }
      else {
        failedKey = key;
        failedAt = Date.now();
      }
      return data || fallbackCache;
    })
    .catch((err) => {
      // Временно охлаждаем повторные запросы, но не блокируем их до рестарта.
      failedKey = key;
      failedAt = Date.now();
      if (fallbackCache) return fallbackCache;
      throw err;
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, request);
  return request;
}

function reset() {
  failedKey = '';
  failedAt = 0;
  inFlight.clear();
}

module.exports = {
  configure,
  getLyrics,
  reset,
  parseLrc,
  normalizeName,
};
