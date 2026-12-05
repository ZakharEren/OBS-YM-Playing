'use strict';

/*
 * Установка OBS YM Playing:
 *   1. регистрирует obs/toggle_server.lua в активной коллекции сцен;
 *   2. добавляет браузер-панель /panel в user.ini (Вид -> Панели).
 * Запускать при закрытом OBS: при выходе OBS перезаписывает свои конфиги.
 *
 * Скрипт идемпотентен: повторный запуск не создаёт дубликатов.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const PROJECT = path.resolve(__dirname, '..');
const SCRIPT_LUA = path.join(PROJECT, 'obs', 'toggle_server.lua');
const PANEL_URL = 'http://127.0.0.1:3000/panel';
const DOCK_TITLE = 'OBS YM Playing';
const OVERLAY_URL = 'http://127.0.0.1:3000/';

function fail(message) {
  console.error('Ошибка: ' + message);
  process.exit(1);
}

function obsRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq obs64.exe" /NH', {
      encoding: 'utf8',
      windowsHide: true,
    });
    return /obs64\.exe/i.test(out);
  } catch {
    return false;
  }
}

/* --- INI (сохраняем BOM и переводы строк) --- */

function readIni(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return { bom: raw.charCodeAt(0) === 0xfeff, text: raw.replace(/^\uFEFF/, '') };
}

function writeIni(file, bom, text) {
  fs.writeFileSync(file, (bom ? '\uFEFF' : '') + text);
}

function iniGet(text, section, key) {
  const lines = text.split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const header = line.match(/^\s*\[(.+?)\]\s*$/);
    if (header) {
      current = header[1];
      continue;
    }
    if (current === section && line.startsWith(key + '=')) {
      return line.slice(key.length + 1);
    }
  }
  return null;
}

function iniSet(text, section, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let start = -1;
  let end = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const header = lines[i].match(/^\s*\[(.+?)\]\s*$/);
    if (!header) continue;
    if (start !== -1) {
      end = i;
      break;
    }
    if (header[1] === section) start = i;
  }

  if (start === -1) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    lines.push(`[${section}]`, `${key}=${value}`);
  } else {
    let replaced = false;
    for (let i = start + 1; i < end; i++) {
      if (lines[i].startsWith(key + '=')) {
        lines[i] = `${key}=${value}`;
        replaced = true;
        break;
      }
    }
    if (!replaced) lines.splice(start + 1, 0, `${key}=${value}`);
  }

  return lines.join(eol);
}

/* --- установка --- */

if (!fs.existsSync(SCRIPT_LUA)) fail(`не найден ${SCRIPT_LUA}`);

if (obsRunning()) fail('OBS запущен. Закройте его и запустите скрипт снова.');

const obsDir = path.join(process.env.APPDATA, 'obs-studio');
const userIni = path.join(obsDir, 'user.ini');
if (!fs.existsSync(userIni)) fail(`не найден ${userIni} - OBS ещё ни разу не запускался?`);

const ini = readIni(userIni);
const scenesDir = path.join(obsDir, 'basic', 'scenes');

let sceneFile = iniGet(ini.text, 'Basic', 'SceneCollectionFile');
if (!sceneFile) {
  const jsonFiles = fs.readdirSync(scenesDir).filter((f) => f.endsWith('.json'));
  if (jsonFiles.length !== 1) {
    fail('не удалось определить активную коллекцию сцен; укажите её в OBS и повторите.');
  }
  sceneFile = jsonFiles[0];
}

const scenePath = path.join(scenesDir, sceneFile);
if (!fs.existsSync(scenePath)) fail(`не найден файл коллекции сцен: ${scenePath}`);

/* 1. Lua-скрипт в коллекцию сцен */

const scene = JSON.parse(fs.readFileSync(scenePath, 'utf8'));
scene.modules = scene.modules || {};
const scripts = (scene.modules['scripts-tool'] = scene.modules['scripts-tool'] || []);

const luaPath = SCRIPT_LUA.replace(/\\/g, '/');
const normalize = (p) => path.resolve(String(p || '').replace(/\//g, '\\')).toLowerCase();
const hasScript = scripts.some((s) => normalize(s.path) === normalize(SCRIPT_LUA));

if (!hasScript) {
  scripts.push({ path: luaPath, settings: {} });
}

/* Оверлей: источник с localhost:3000 переводим на 127.0.0.1, куда реально
   слушает сервер (на ::1 его нет). */
let sourceFixed = false;
for (const source of scene.sources || []) {
  const url = source.settings && source.settings.url;
  if (typeof url === 'string' && /^http:\/\/localhost:3000(\/|$)/.test(url)) {
    source.settings.url = url.replace(/^http:\/\/localhost:3000/, 'http://127.0.0.1:3000');
    sourceFixed = true;
  }
}

if (!hasScript || sourceFixed) {
  fs.copyFileSync(scenePath, scenePath + '.bak-ymnp');
  fs.writeFileSync(scenePath, JSON.stringify(scene, null, 1));
}

/* 2. Браузер-панель в user.ini */

let docks = [];
const currentDocks = iniGet(ini.text, 'BasicWindow', 'ExtraBrowserDocks');
if (currentDocks) {
  try {
    const parsed = JSON.parse(currentDocks);
    if (Array.isArray(parsed)) docks = parsed;
  } catch {
    fail('не удалось разобрать ExtraBrowserDocks в user.ini - файл повреждён.');
  }
}

const existing = docks.find((d) => d && d.url === PANEL_URL);
let dockChanged = false;
if (existing) {
  if (existing.title !== DOCK_TITLE || !existing.uuid) {
    existing.title = DOCK_TITLE;
    existing.uuid = existing.uuid || crypto.randomBytes(16).toString('hex');
    dockChanged = true;
  }
} else {
  docks.push({ title: DOCK_TITLE, url: PANEL_URL, uuid: crypto.randomBytes(16).toString('hex') });
  dockChanged = true;
}

let iniText = ini.text;
if (dockChanged) {
  iniText = iniSet(iniText, 'BasicWindow', 'ExtraBrowserDocks', JSON.stringify(docks));
  fs.copyFileSync(userIni, userIni + '.bak-ymnp');
  writeIni(userIni, ini.bom, iniText);
}

/* --- отчёт --- */

console.log(`Коллекция сцен: ${sceneFile}`);
console.log(`  Lua-скрипт:      ${hasScript ? 'уже был' : 'добавлен'}`);
console.log(`  URL источников:  ${sourceFixed ? 'localhost -> 127.0.0.1' : 'без изменений'}`);
console.log(`Браузер-панель:    ${dockChanged ? 'добавлена в user.ini' : 'уже была'}`);
console.log('');
console.log('Готово. Запустите OBS: панель появится справа (Вид -> Панели -> OBS YM Playing).');
