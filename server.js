'use strict';

/**
 * OBS YM Playing - local HTTP server.
 *
 * Reads the current track from Windows SMTC (via smtc.ps1) and exposes it to
 * an OBS Browser Source:
 *
 *   GET /            overlay page
 *   GET /nowplaying  current state, JSON
 *   GET /cover.jpg   cached album art (ETag = content hash)
 *   GET /health      liveness probe used by the OBS script
 *   GET /panel       control panel for the OBS browser dock
 *   GET /settings    overlay appearance editor
 *   GET/POST /api/*  status, start/stop/restart, settings
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const lyrics = require('./lyrics');

const ROOT = __dirname;
const OVERLAY_DIR = path.join(ROOT, 'overlay');
const CACHE_DIR = path.join(ROOT, 'cache');
const LYRICS_DIR = path.join(ROOT, 'lyrics');
const RUN_DIR = path.join(ROOT, 'run');
const LOG_DIR = path.join(ROOT, 'logs');
const PID_FILE = path.join(RUN_DIR, 'server.pid');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const SETTINGS_FILE = path.join(ROOT, 'overlay-settings.json');
const SMTC_SCRIPT = path.join(ROOT, 'smtc.ps1');

const SERVICE_ID = 'obs-ym-playing';

// Скрытое окно (Автозапуск, OBS) может закрыть stdout в любой момент;
// без этого обработчика запись в мёртвый поток валит процесс.
process.stdout.on('error', () => {});
process.stderr.on('error', () => {});

const DEFAULTS = {
  port: 3000,
  pollMs: 400,
  idlePollMs: 4000,
  idleAfterMs: 15000,
  emptyGraceMs: 1500,
  players: {
    prefer: ['ru.yandex.desktop.music'],
    fallbackToAny: true,
  },
  pause: {
    mode: 'dim', // dim | hide | none
  },
  lyrics: {
    enabled: true,
    provider: 'lrclib', // lrclib | none (только локальная папка lyrics/)
  },
};

// Внешний вид оверлея. Значения по умолчанию зеркалируют :root в
// overlay/style.css, чтобы без файла настроек вид не менялся.
// pause.mode из config.json сеет значение по умолчанию для настроек.
function overlaySettingsDefaults() {
  return {
    accent: '#ffcc00',
    text: '#f4f5f7',
    textDim: '#9ba1aa',
    panelBg: '#0b0c0e',
    panelBgOpacity: 78,
    radius: 12,
    fontScale: 100,
    showCover: true,
    showProgress: true,
    showArtist: true,
    showLyricsTitle: true,
    showLyricsArtist: true,
    lyricsAnimation: 'smooth',
    showBorder: true,
    autoHide: false,
    autoHideSec: 5,
    pauseMode: cfg ? cfg.pause.mode : DEFAULTS.pause.mode,
    combined: {
      playerPosition: 'top',
      autoHide: false,
      autoHideSec: 5,
      showCover: true,
      showProgress: true,
      showArtist: true,
      showBorder: true,
      showLyricsTitle: true,
      showLyricsArtist: true,
      lyricsAnimation: 'smooth',
    },
  };
}

// ---------------------------------------------------------------------------
// config & logging

function loadConfig() {
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`config.json is not valid JSON, using defaults: ${err.message}`);
    }
  }

  const cfg = {
    ...DEFAULTS,
    ...user,
    players: { ...DEFAULTS.players, ...(user.players || {}) },
    pause: { ...DEFAULTS.pause, ...(user.pause || {}) },
    lyrics: { ...DEFAULTS.lyrics, ...(user.lyrics || {}) },
  };

  const port = Number(cfg.port);
  cfg.port = Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULTS.port;

  cfg.pollMs = clamp(Number(cfg.pollMs) || DEFAULTS.pollMs, 200, 5000);
  cfg.idlePollMs = clamp(Number(cfg.idlePollMs) || DEFAULTS.idlePollMs, cfg.pollMs, 60000);
  cfg.idleAfterMs = clamp(Number(cfg.idleAfterMs) || DEFAULTS.idleAfterMs, 0, 600000);
  cfg.emptyGraceMs = clamp(Number(cfg.emptyGraceMs) || DEFAULTS.emptyGraceMs, 0, 10000);

  if (!Array.isArray(cfg.players.prefer)) {
    cfg.players.prefer = DEFAULTS.players.prefer.slice();
  }
  cfg.players.prefer = cfg.players.prefer.map(String).filter(Boolean);

  if (!['dim', 'hide', 'none'].includes(cfg.pause.mode)) {
    cfg.pause.mode = DEFAULTS.pause.mode;
  }

  cfg.lyrics.enabled = cfg.lyrics.enabled !== false;
  if (cfg.lyrics.provider !== 'lrclib') cfg.lyrics.provider = 'none';

  return cfg;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// ---------------------------------------------------------------------------
// overlay appearance settings (overlay-settings.json)

function normalizeHexColor(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const match = value.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!match) return fallback;
  let digits = match[1];
  if (digits.length === 3) digits = digits.split('').map((c) => c + c).join('');
  return `#${digits.toLowerCase()}`;
}

function sanitizeOverlaySettings(input) {
  const defaults = overlaySettingsDefaults();
  if (!input || typeof input !== 'object') return defaults;

  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const num = (value, min, max, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? clamp(Math.round(parsed), min, max) : fallback;
  };
  const combinedInput = input.combined && typeof input.combined === 'object' ? input.combined : {};

  return {
    accent: normalizeHexColor(input.accent, defaults.accent),
    text: normalizeHexColor(input.text, defaults.text),
    textDim: normalizeHexColor(input.textDim, defaults.textDim),
    panelBg: normalizeHexColor(input.panelBg, defaults.panelBg),
    panelBgOpacity: num(input.panelBgOpacity, 0, 100, defaults.panelBgOpacity),
    radius: num(input.radius, 0, 24, defaults.radius),
    fontScale: num(input.fontScale, 50, 200, defaults.fontScale),
    showCover: bool(input.showCover, defaults.showCover),
    showProgress: bool(input.showProgress, defaults.showProgress),
    showArtist: bool(input.showArtist, defaults.showArtist),
    showLyricsTitle: bool(input.showLyricsTitle, defaults.showLyricsTitle),
    showLyricsArtist: bool(input.showLyricsArtist, defaults.showLyricsArtist),
    lyricsAnimation: ['smooth', 'fade', 'karaoke', 'none'].includes(input.lyricsAnimation)
      ? input.lyricsAnimation
      : defaults.lyricsAnimation,
    showBorder: bool(input.showBorder, defaults.showBorder),
    autoHide: bool(input.autoHide, defaults.autoHide),
    autoHideSec: num(input.autoHideSec, 2, 30, defaults.autoHideSec),
    pauseMode: ['dim', 'hide', 'none'].includes(input.pauseMode) ? input.pauseMode : defaults.pauseMode,
    combined: {
      playerPosition: ['top', 'bottom'].includes(combinedInput.playerPosition)
        ? combinedInput.playerPosition
        : defaults.combined.playerPosition,
      autoHide: bool(combinedInput.autoHide, defaults.combined.autoHide),
      autoHideSec: num(combinedInput.autoHideSec, 2, 30, defaults.combined.autoHideSec),
      showCover: bool(combinedInput.showCover, defaults.combined.showCover),
      showProgress: bool(combinedInput.showProgress, defaults.combined.showProgress),
      showArtist: bool(combinedInput.showArtist, defaults.combined.showArtist),
      showBorder: bool(combinedInput.showBorder, defaults.combined.showBorder),
      showLyricsTitle: bool(combinedInput.showLyricsTitle, defaults.combined.showLyricsTitle),
      showLyricsArtist: bool(combinedInput.showLyricsArtist, defaults.combined.showLyricsArtist),
      lyricsAnimation: ['smooth', 'fade', 'karaoke', 'none'].includes(combinedInput.lyricsAnimation)
        ? combinedInput.lyricsAnimation
        : defaults.combined.lyricsAnimation,
    },
  };
}

function sanitizeCombinedSettings(input) {
  const defaults = overlaySettingsDefaults().combined;
  const value = input && typeof input === 'object' ? input : {};
  const bool = (current, fallback) => (typeof current === 'boolean' ? current : fallback);
  const num = Number(value.autoHideSec);
  return {
    playerPosition: ['top', 'bottom'].includes(value.playerPosition) ? value.playerPosition : defaults.playerPosition,
    autoHide: bool(value.autoHide, defaults.autoHide),
    autoHideSec: Number.isFinite(num) ? clamp(Math.round(num), 2, 30) : defaults.autoHideSec,
    showCover: bool(value.showCover, defaults.showCover),
    showProgress: bool(value.showProgress, defaults.showProgress),
    showArtist: bool(value.showArtist, defaults.showArtist),
    showBorder: bool(value.showBorder, defaults.showBorder),
    showLyricsTitle: bool(value.showLyricsTitle, defaults.showLyricsTitle),
    showLyricsArtist: bool(value.showLyricsArtist, defaults.showLyricsArtist),
    lyricsAnimation: ['smooth', 'fade', 'karaoke', 'none'].includes(value.lyricsAnimation)
      ? value.lyricsAnimation : defaults.lyricsAnimation,
  };
}

function loadOverlaySettings() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log(`overlay-settings.json is not valid JSON, using defaults: ${err.message}`);
    }
  }
  return sanitizeOverlaySettings(raw);
}

function saveOverlaySettings(settings) {
  const tmp = `${SETTINGS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, SETTINGS_FILE);
}

let logStream = null;

function openLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const file = path.join(LOG_DIR, 'server.log');
    // Keep the log from growing forever across months of use.
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) fs.truncateSync(file, 0);
    } catch { /* missing file on first run */ }
    logStream = fs.createWriteStream(file, { flags: 'a' });
  } catch {
    logStream = null;
  }
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  if (logStream) logStream.write(line + '\n');
}

// ---------------------------------------------------------------------------
// SMTC helper process

class SmtcBridge {
  constructor() {
    this.child = null;
    this.buffer = '';
    this.pending = null;
    this.readyWaiters = [];
    this.ready = false;
    this.stopping = false;
    this.disabled = false;
    this.restartAt = 0;
  }

  start() {
    if (this.child) return;
    this.disabled = false;
    this.stopping = false;
    this.ready = false;
    this.buffer = '';

    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      SMTC_SCRIPT,
      '-CacheDir',
      CACHE_DIR,
    ];

    const child = spawn('powershell.exe', args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) log(`smtc stderr: ${text}`);
    });

    child.on('error', (err) => {
      log(`smtc spawn failed: ${err.message}`);
      this.onExit();
    });

    child.on('exit', (code) => {
      if (this.child !== child) return; // старый процесс после рестарта
      if (!this.stopping) log(`smtc helper exited (code ${code})`);
      this.onExit();
    });
  }

  onExit() {
    this.child = null;
    this.ready = false;
    if (this.pending) {
      this.pending.reject(new Error('smtc helper stopped'));
      this.pending = null;
    }
    this.readyWaiters.splice(0).forEach((fn) => fn(false));

    if (this.stopping || this.disabled) return;
    // Restart with a short backoff so a broken environment cannot spin.
    const delay = this.restartAt && Date.now() - this.restartAt < 10000 ? 2000 : 500;
    this.restartAt = Date.now();
    // Панель могла выключить опрос, пока мост ждал перезапуска.
    setTimeout(() => { if (!this.disabled && !this.stopping) this.start(); }, delay);
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        log(`smtc: unparsable line: ${line.slice(0, 200)}`);
        continue;
      }

      if (message.ready) {
        this.ready = true;
        this.readyWaiters.splice(0).forEach((fn) => fn(true));
        log('smtc helper ready');
        continue;
      }

      if (this.pending) {
        const pending = this.pending;
        this.pending = null;
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
    }
  }

  waitForReady(timeoutMs) {
    if (this.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.readyWaiters.push((ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
    });
  }

  send(command) {
    if (!this.child || !this.ready) return false;
    this.child.stdin.write(command + '\n');
    return true;
  }

  async request(command, timeoutMs = 5000) {
    if (!this.child) this.start();
    const ready = await this.waitForReady(timeoutMs);
    if (!ready) throw new Error('smtc helper did not become ready');

    if (this.pending) throw new Error('smtc helper is busy');

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending && this.pending.timer === timer) {
          this.pending = null;
          // A hung WinRT call would block every later poll: recycle the helper.
          this.kill();
        }
        reject(new Error('smtc poll timed out'));
      }, timeoutMs);

      this.pending = { resolve, reject, timer };
      this.child.stdin.write(command + '\n');
    });
  }

  configure(cfg) {
    const payload = JSON.stringify({
      prefer: cfg.players.prefer,
      fallback: cfg.players.fallbackToAny,
    });
    this.waitForReady(8000).then((ok) => {
      if (ok) this.send('cfg:' + payload);
    });
  }

  kill() {
    if (!this.child) return;
    try {
      this.child.kill();
    } catch { /* already gone */ }
  }

  // Останавливает мост и ждёт выхода процесса: панель должна освободить
  // PowerShell до того, как покажет «выключено».
  stop() {
    const child = this.child;
    if (!child) {
      this.disabled = true;
      return Promise.resolve();
    }

    this.disabled = true;
    this.stopping = true;

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stopping = false;
        // Если процесс не успел отдать событие exit, закрываем состояние сами.
        if (this.child === child) this.onExit();
        resolve();
      };

      // Closing stdin makes the helper exit on EOF; the timer is a fallback
      // for a helper that is stuck inside a WinRT call.
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        finish();
      }, 1500);
      if (timer.unref) timer.unref();

      child.once('exit', finish);
      try {
        child.stdin.end('exit\n');
      } catch {
        try { child.kill(); } catch { /* already gone */ }
        finish();
      }
    });
  }

  async restart() {
    await this.stop();
    this.start();
  }
}

// ---------------------------------------------------------------------------
// state

const cfg = loadConfig();

lyrics.configure({
  enabled: cfg.lyrics.enabled,
  provider: cfg.lyrics.provider,
  lyricsDir: LYRICS_DIR,
  cacheDir: path.join(CACHE_DIR, 'lyrics'),
});

const state = {
  // Включён ли опрос SMTC. HTTP-сервер при этом продолжает работать, чтобы
  // панель в OBS могла включить оверлей обратно.
  enabled: true,
  hasSession: false,
  lastSessionAt: 0,
  lastErrorAt: 0,
  errorStreak: 0,
  playing: false,
  paused: false,
  status: 'Closed',
  title: '',
  artist: '',
  album: '',
  durationMs: 0,
  positionMs: 0,
  positionAt: 0,
  positionUpdatedAt: 0,
  appId: '',
  coverHash: '',
  coverExt: '',
};

let lastOverlayHit = 0;
let lastLoggedTrack = null;

function computePosition(raw) {
  const duration = Number(raw.durationMs) || 0;
  let position = Number(raw.positionMs) || 0;

  if (raw.status === 'Playing') {
    const updatedAt = Number(raw.positionUpdatedAt) || 0;
    if (updatedAt > 0) {
      const rate = Number(raw.rate) > 0 ? Number(raw.rate) : 1;
      position += Math.max(0, Date.now() - updatedAt) * rate;
    }
  }

  if (duration > 0) position = Math.min(position, duration);
  return Math.max(0, Math.round(position));
}

/**
 * Некоторые плееры обновляют LastUpdatedTime не на каждой смене состояния.
 * Если на resume метка осталась прежней, экстраполяция прибавит время паузы,
 * а на паузе Position может остаться устаревшим. В таких случаях опираемся на
 * уже показанную позицию, а не на сырые значения.
 */
function resolvePosition(raw, prev) {
  const duration = Number(raw.durationMs) || 0;
  const status = String(raw.status || 'Closed');
  const rawPos = Math.max(0, Number(raw.positionMs) || 0);
  const updatedAt = Number(raw.positionUpdatedAt) || 0;
  const sameTimeline = updatedAt === prev.updatedAt && !prev.trackChanged;

  let position;
  if (status === 'Playing') {
    position = prev.status === 'Paused' && sameTimeline ? rawPos || prev.position : computePosition(raw);
  } else if (status === 'Paused') {
    if (!sameTimeline || prev.status === 'Closed') position = rawPos;
    else if (prev.status === 'Playing') position = prev.position + Math.max(0, Date.now() - prev.positionAt);
    else position = prev.position;
  } else {
    position = rawPos;
  }

  if (duration > 0) position = Math.min(position, duration);
  return Math.max(0, Math.round(position));
}

function applyPoll(raw) {
  state.errorStreak = 0;

  if (!raw.ok) {
    state.errorStreak += 1;
    if (state.errorStreak >= 3) markEmpty();
    return;
  }

  if (!raw.session) {
    // Track changes briefly drop the session; a short grace period keeps the
    // overlay from flashing black between songs.
    if (Date.now() - state.lastSessionAt > cfg.emptyGraceMs) markEmpty();
    return;
  }

  const trackChanged =
    raw.title !== state.title || raw.artist !== state.artist || raw.appId !== state.appId;

  const prev = {
    status: state.status,
    position: state.positionMs,
    positionAt: state.positionAt,
    updatedAt: state.positionUpdatedAt,
    trackChanged,
  };

  state.lastSessionAt = Date.now();
  state.hasSession = true;
  state.status = String(raw.status || 'Closed');
  state.playing = state.status === 'Playing';
  state.paused = state.status === 'Paused';
  state.title = String(raw.title || '');
  state.artist = String(raw.artist || '');
  state.album = String(raw.album || '');
  state.durationMs = Math.max(0, Math.round(Number(raw.durationMs) || 0));
  state.appId = String(raw.appId || '');
  state.coverHash = String(raw.cover || '');
  state.coverExt = String(raw.coverExt || 'jpg');
  state.positionMs = resolvePosition(raw, prev);
  state.positionAt = Date.now();
  state.positionUpdatedAt = Number(raw.positionUpdatedAt) || 0;

  if (trackChanged) {
    lastLoggedTrack = `${state.artist} - ${state.title}`;
    log(`track: ${lastLoggedTrack} [${state.status}]`);
    lyrics.reset();
  }
}

function markEmpty() {
  state.hasSession = false;
  state.playing = false;
  state.paused = false;
  state.status = 'Closed';
  state.title = '';
  state.artist = '';
  state.album = '';
  state.durationMs = 0;
  state.positionMs = 0;
  state.positionAt = Date.now();
  state.positionUpdatedAt = 0;
  state.appId = '';
  state.coverHash = '';
  state.coverExt = '';
}

function snapshot() {
  return {
    enabled: state.enabled,
    playing: state.playing,
    paused: state.paused,
    status: state.status,
    title: state.title,
    artist: state.artist,
    album: state.album,
    durationMs: state.durationMs,
    positionMs: state.positionMs,
    positionAt: state.positionAt,
    positionUpdatedAt: state.positionUpdatedAt,
    cover: state.coverHash ? `/cover.jpg?v=${state.coverHash}` : null,
    appId: state.appId,
    pollMs: cfg.pollMs,
  };
}

// ---------------------------------------------------------------------------
// polling loop

const bridge = new SmtcBridge();
let pollTimer = null;
let pollBusy = false;

async function pollLoop() {
  if (pollBusy) return;
  if (!state.enabled) {
    pollTimer = setTimeout(pollLoop, 1000);
    return;
  }
  pollBusy = true;

  const idle = Date.now() - lastOverlayHit > cfg.idleAfterMs;
  const interval = idle ? cfg.idlePollMs : cfg.pollMs;

  try {
    const raw = await bridge.request('poll', 5000);
    applyPoll(raw);
  } catch (err) {
    state.errorStreak += 1;
    if (state.errorStreak === 1) log(`poll failed: ${err.message}`);
    if (state.errorStreak >= 3) markEmpty();
  }

  pollBusy = false;
  pollTimer = setTimeout(pollLoop, interval);
}

// Оверлей только что открылся после простоя - незачем ждать idle-интервал,
// иначе первый кадр покажет позицию четырёхсекундной давности.
function kickPoll() {
  if (pollBusy || !state.enabled) return;
  clearTimeout(pollTimer);
  pollLoop();
}

// Включение/выключение опроса по кнопке из панели. Выключение освобождает
// PowerShell с WinRT (~120 МБ), сам HTTP-сервер остаётся: иначе панель в OBS
// умерла бы вместе с ним и включить оверлей было бы нечем.
async function setEnabled(on) {
  if (on === state.enabled) return;
  state.enabled = on;

  if (!on) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    await bridge.stop();
    markEmpty();
    log('smtc polling stopped from panel');
    return;
  }

  bridge.start();
  bridge.configure(cfg);
  log('smtc polling started from panel');
  kickPoll();
}

// ---------------------------------------------------------------------------
// HTTP

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/overlay.js': { file: 'overlay.js', type: 'text/javascript; charset=utf-8' },
  '/preview': { file: 'preview.html', type: 'text/html; charset=utf-8' },
  '/preview.css': { file: 'preview.css', type: 'text/css; charset=utf-8' },
  '/lyrics': { file: 'lyrics.html', type: 'text/html; charset=utf-8' },
  '/lyrics-embed': { file: 'lyrics-embed.html', type: 'text/html; charset=utf-8' },
  '/lyrics.css': { file: 'lyrics.css', type: 'text/css; charset=utf-8' },
  '/lyrics.js': { file: 'lyrics.js', type: 'text/javascript; charset=utf-8' },
  '/player-lyrics': { file: 'player-lyrics.html', type: 'text/html; charset=utf-8' },
  '/player-lyrics.css': { file: 'player-lyrics.css', type: 'text/css; charset=utf-8' },
  '/player-lyrics-settings': { file: 'player-lyrics-settings.html', type: 'text/html; charset=utf-8' },
  '/player-lyrics-settings.js': { file: 'player-lyrics-settings.js', type: 'text/javascript; charset=utf-8' },
  '/panel': { file: 'panel.html', type: 'text/html; charset=utf-8' },
  '/panel.css': { file: 'panel.css', type: 'text/css; charset=utf-8' },
  '/panel.js': { file: 'panel.js', type: 'text/javascript; charset=utf-8' },
  '/settings': { file: 'settings.html', type: 'text/html; charset=utf-8' },
  '/settings.css': { file: 'settings.css', type: 'text/css; charset=utf-8' },
  '/settings.js': { file: 'settings.js', type: 'text/javascript; charset=utf-8' },
};

const COVER_TYPES = {
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bin: 'application/octet-stream',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(res, entry) {
  fs.readFile(path.join(OVERLAY_DIR, entry.file), (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': entry.type,
      'Cache-Control': 'no-store',
      'Content-Length': data.length,
    });
    res.end(data);
  });
}

function serveCover(req, res) {
  if (!state.coverHash) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('no cover');
    return;
  }

  const etag = `"${state.coverHash}"`;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  const ext = COVER_TYPES[state.coverExt] ? state.coverExt : 'jpg';
  const file = path.join(CACHE_DIR, `cover_${state.coverHash}.${ext}`);

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('cover missing');
      return;
    }
    res.writeHead(200, {
      'Content-Type': COVER_TYPES[ext],
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: etag,
      'Content-Length': data.length,
    });
    res.end(data);
  });
}

function statusPayload() {
  return {
    service: SERVICE_ID,
    pid: process.pid,
    uptime: Math.round(process.uptime()),
    enabled: state.enabled,
    playing: state.playing,
    paused: state.paused,
    title: state.title,
    artist: state.artist,
    durationMs: state.durationMs,
    positionMs: state.positionMs,
    positionAt: state.positionAt,
    cover: state.coverHash ? `/cover.jpg?v=${state.coverHash}` : null,
    pollMs: cfg.pollMs,
    port: cfg.port,
    overlayUrl: `http://127.0.0.1:${cfg.port}/`,
  };
}

// Панель живёт на том же origin. Заголовок X-YMNP нельзя поставить
// cross-origin запросом без preflight, который сервер не обслуживает, -
// так чужой сайт не выключит оверлей через форму.
function isPanelRequest(req) {
  if (req.headers['x-ymnp'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin) return true; // curl / локальный скрипт
  return (
    origin === `http://127.0.0.1:${cfg.port}` ||
    origin === `http://localhost:${cfg.port}`
  );
}

async function handleApi(req, res, url) {
  if (url === '/api/status' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(res, 200, statusPayload());
    return;
  }

  if (url === '/api/settings' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(res, 200, loadOverlaySettings());
    return;
  }

  if (url === '/api/combined-settings' && (req.method === 'GET' || req.method === 'HEAD')) {
    sendJson(res, 200, loadOverlaySettings().combined);
    return;
  }

  if (url === '/api/lyrics' && (req.method === 'GET' || req.method === 'HEAD')) {
    const payload = {
      enabled: cfg.lyrics.enabled,
      provider: cfg.lyrics.provider,
      playing: state.playing,
      paused: state.paused,
      title: state.title,
      artist: state.artist,
      source: null,
      synced: false,
      lines: null,
      plain: null,
    };
    try {
      const data = await lyrics.getLyrics({
        title: state.title,
        artist: state.artist,
        album: state.album,
        durationMs: state.durationMs,
      });
      if (data) Object.assign(payload, data);
    } catch (err) {
      payload.error = err.message;
    }
    sendJson(res, 200, payload);
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST' });
    res.end();
    return;
  }

  if (!isPanelRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return;
  }

  if (url === '/api/settings') {
    try {
      const body = await readBody(req);
      const settings = sanitizeOverlaySettings(JSON.parse(body));
      saveOverlaySettings(settings);
      log('overlay settings saved');
      sendJson(res, 200, settings);
    } catch (err) {
      sendJson(res, 400, { error: `cannot save settings: ${err.message}` });
    }
    return;
  }

  if (url === '/api/combined-settings') {
    try {
      const body = await readBody(req);
      const combined = sanitizeCombinedSettings(JSON.parse(body));
      const settings = loadOverlaySettings();
      settings.combined = combined;
      saveOverlaySettings(settings);
      log('combined player and lyrics settings saved');
      sendJson(res, 200, combined);
    } catch (err) {
      sendJson(res, 400, { error: `cannot save combined settings: ${err.message}` });
    }
    return;
  }

  try {
    if (url === '/api/start') {
      await setEnabled(true);
    } else if (url === '/api/stop') {
      await setEnabled(false);
    } else if (url === '/api/restart') {
      log('smtc bridge restart from panel');
      state.enabled = true;
      await bridge.restart();
      bridge.configure(cfg);
      kickPoll();
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    sendJson(res, 200, statusPayload());
  } catch (err) {
    log(`api ${url} failed: ${err.message}`);
    sendJson(res, 500, { error: err.message });
  }
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (url.startsWith('/api/')) {
    handleApi(req, res, url);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end();
    return;
  }

  if (url === '/nowplaying') {
    const wasIdle = Date.now() - lastOverlayHit > cfg.idleAfterMs;
    lastOverlayHit = Date.now();
    if (wasIdle) kickPoll();
    sendJson(res, 200, snapshot());
    return;
  }

  if (url === '/health') {
    sendJson(res, 200, {
      service: SERVICE_ID,
      pid: process.pid,
      uptime: Math.round(process.uptime()),
      enabled: state.enabled,
      playing: state.playing,
    });
    return;
  }

  if (url === '/cover.jpg') {
    serveCover(req, res);
    return;
  }

  const entry = STATIC_FILES[url];
  if (entry) {
    serveStatic(res, entry);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

// ---------------------------------------------------------------------------
// startup / shutdown

function writePidFile() {
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, String(process.pid));
  } catch (err) {
    log(`cannot write pid file: ${err.message}`);
  }
}

function removePidFile() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8'));
    if (pid === process.pid) fs.unlinkSync(PID_FILE);
  } catch { /* nothing to clean */ }
}

function shutdown(code) {
  log('shutting down');
  if (pollTimer) clearTimeout(pollTimer);
  bridge.stop();
  removePidFile();
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 2000).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
process.on('uncaughtException', (err) => {
  log(`uncaught: ${err.stack || err.message}`);
  shutdown(1);
});

function onListening() {
  // PID пишется только после успешного listen: иначе вторая копия,
  // наткнувшаяся на занятый порт, затрёт PID уже работающего сервера.
  writePidFile();
  log(`listening on http://127.0.0.1:${cfg.port}`);
  log(`players: ${cfg.players.prefer.join(', ')} (fallback: ${cfg.players.fallbackToAny})`);
  log(`poll: ${cfg.pollMs}ms, idle: ${cfg.idlePollMs}ms after ${cfg.idleAfterMs}ms`);
  bridge.start();
  bridge.configure(cfg);
  pollLoop();
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Either our own copy is already up (normal when the OBS hotkey double
    // fires), or an unrelated program holds the port - the user must know
    // which one it is.
    const req = http.get(
      { host: '127.0.0.1', port: cfg.port, path: '/health', timeout: 1500 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let ours = false;
          try { ours = JSON.parse(body).service === SERVICE_ID; } catch { /* not ours */ }
          if (ours) {
            log(`already running on port ${cfg.port}, exiting`);
            removePidFile();
            process.exit(0);
          }
          log(`port ${cfg.port} is taken by another program, change it in config.json`);
          process.exit(1);
        });
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => {
      log(`port ${cfg.port} is busy and does not answer, exiting`);
      process.exit(1);
    });
    return;
  }
  log(`server error: ${err.message}`);
  process.exit(1);
});

openLog();
server.listen(cfg.port, '127.0.0.1', onListening);
