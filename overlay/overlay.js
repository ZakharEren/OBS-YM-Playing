'use strict';

/**
 * Состояние трека приходит с сервера раз в pollMs. Между запросами позиция
 * до-считывается локально по requestAnimationFrame: если просто двигать ширину
 * от ответа к ответу, полоса дёргается на каждом обновлении.
 */
(() => {
  const card = document.getElementById('card');
  const cover = document.getElementById('cover');
  const imgA = document.getElementById('cover-a');
  const imgB = document.getElementById('cover-b');
  const metaEl = document.getElementById('meta');
  const titleEl = document.getElementById('title');
  const artistEl = document.getElementById('artist');
  const fillEl = document.getElementById('fill');
  const elapsedEl = document.getElementById('elapsed');
  const remainingEl = document.getElementById('remaining');

  const FAIL_LIMIT = 3;
  const REQUEST_TIMEOUT_MS = 4000;
  const SETTINGS_POLL_MS = 2000;

  // Опорная точка: в момент positionAt позиция была ровно position.
  let anchor = { position: 0, at: Date.now(), playing: false };
  let duration = 0;
  let hasData = false;
  let failures = 0;
  let pollMs = 1000;
  let lastSecond = -1;
  let lastRatio = -1;
  let currentCover = null;
  let activeImg = imgB;
  let trackKey = '';
  let timelineUpdatedAt = 0;
  let appliedSettingsKey = '';
  let currentSettings = null;
  let autoHideTimer = 0;

  function displayedPosition() {
    if (!anchor.playing) return anchor.position;
    return anchor.position + (Date.now() - anchor.at);
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
    const ss = String(seconds).padStart(2, '0');
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function render() {
    if (hasData && card.dataset.state !== 'empty') {
      const limit = duration > 0 ? duration : Number.POSITIVE_INFINITY;
      const position = Math.min(displayedPosition(), limit);

      const ratio = duration > 0 ? Math.max(0, Math.min(1, position / duration)) : 0;
      if (ratio !== lastRatio) {
        lastRatio = ratio;
        fillEl.style.transform = `scaleX(${ratio.toFixed(5)})`;
      }

      const second = Math.floor(position / 1000);
      if (second !== lastSecond) {
        lastSecond = second;
        elapsedEl.textContent = formatTime(position);
        remainingEl.textContent = duration > 0 ? formatTime(duration - position) : '--:--';
      }
    }
    requestAnimationFrame(render);
  }

  function setMeta(title, artist) {
    titleEl.textContent = title || 'Без названия';
    artistEl.textContent = artist || '';
    metaEl.classList.remove('is-in');
    void metaEl.offsetWidth; // перезапуск анимации
    metaEl.classList.add('is-in');
  }

  function setCover(url) {
    if (url === currentCover) return;
    currentCover = url;
    const previous = activeImg;
    const next = previous === imgA ? imgB : imgA;
    activeImg = next;

    if (!url) {
      previous.classList.remove('is-active');
      cover.dataset.hasImage = 'false';
      return;
    }

    next.onload = () => {
      next.classList.add('is-active');
      previous.classList.remove('is-active');
      cover.dataset.hasImage = 'true';
    };
    next.onerror = () => {
      cover.dataset.hasImage = 'false';
    };
    next.src = url;
  }

  function setEmpty() {
    if (card.dataset.state === 'empty') return;
    card.dataset.state = 'empty';
    hasData = false;
    trackKey = '';
    timelineUpdatedAt = 0;
    lastSecond = -1;
    lastRatio = -1;
    anchor = { position: 0, at: Date.now(), playing: false };
    clearTimeout(autoHideTimer);
    setAutoHidden(true);
  }

  // Режим «только при смене трека»: карточка появляется на autoHideSec
  // секунд и гаснет до следующей смены. Включение настройки тоже запускает
  // таймер (см. applySettings), иначе она выглядела бы нерабочей.
  function setAutoHidden(hidden) {
    card.dataset.autoHidden = hidden ? 'true' : 'false';
    const combined = card.closest('.combined');
    if (combined) combined.dataset.playerHidden = hidden ? 'true' : 'false';
  }

  function scheduleAutoHide() {
    clearTimeout(autoHideTimer);
    if (!currentSettings || currentSettings.autoHide !== true) return;
    const sec = clampNumber(currentSettings.autoHideSec, 2, 30) ?? 5;
    setAutoHidden(false);
    autoHideTimer = setTimeout(() => setAutoHidden(true), sec * 1000);
  }

  function apply(data) {
    failures = 0;

    if (Number.isFinite(data.pollMs)) {
      pollMs = Math.min(5000, Math.max(200, data.pollMs));
    }

    duration = Number(data.durationMs) || 0;

    if (!data.playing && !data.paused) {
      setEmpty();
      return;
    }

    const nextKey = `${data.title || ''}\u0000${data.artist || ''}`;
    const trackChanged = nextKey !== trackKey;
    if (trackChanged) {
      trackKey = nextKey;
      setMeta(data.title, data.artist);
      // Время пересчитываем сразу: у нового трека другая длительность.
      lastSecond = -1;
      lastRatio = -1;
      setAutoHidden(false);
      scheduleAutoHide();
    }
    setCover(data.cover);

    const onScreen = hasData ? displayedPosition() : 0;

    // Плееры обновляют LastUpdatedTime только на старте, перемотке и паузе.
    // Если метка не изменилась с прошлого опроса, позиция устарела: на паузе
    // брать её нельзя, иначе полоса прыгнет назад к началу трека.
    const updatedAt = Number(data.positionUpdatedAt) || 0;
    const timelineFresh = updatedAt !== timelineUpdatedAt;
    if (updatedAt !== 0) timelineUpdatedAt = updatedAt;

    let position = Number(data.positionMs) || 0;
    if (!data.playing && hasData && !timelineFresh && !trackChanged) {
      position = onScreen;
    }

    anchor = {
      position,
      at: Number(data.positionAt) || Date.now(),
      playing: Boolean(data.playing),
    };
    hasData = true;
    card.dataset.state = data.playing ? 'playing' : 'paused';
  }

  async function poll() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      let response;
      try {
        response = await fetch('/nowplaying', { cache: 'no-store', signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) throw new Error(`http ${response.status}`);
      apply(await response.json());
    } catch {
      failures += 1;
      // Сервер умер - лучше погасить оверлей, чем показывать застывший трек.
      if (failures >= FAIL_LIMIT) setEmpty();
    }
    setTimeout(poll, Math.max(250, pollMs));
  }

  // --- кастомизация ---

  function isHexColor(value) {
    return typeof value === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(value);
  }

  function clampNumber(value, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return null;
    return Math.min(max, Math.max(min, num));
  }

  function hexToRgba(hex, opacityPct) {
    let digits = hex.slice(1);
    if (digits.length === 3) {
      digits = digits.split('').map((c) => c + c).join('');
    }
    const r = parseInt(digits.slice(0, 2), 16);
    const g = parseInt(digits.slice(2, 4), 16);
    const b = parseInt(digits.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${(opacityPct / 100).toFixed(2)})`;
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    const playerSettings = card.dataset.combined === 'true' && settings.combined
      ? settings.combined
      : settings;
    const combinedLayout = card.closest('.combined');
    if (combinedLayout) {
      combinedLayout.dataset.playerPosition = playerSettings.playerPosition === 'bottom' ? 'bottom' : 'top';
    }
    const previous = currentSettings;
    currentSettings = playerSettings;

    if (isHexColor(settings.accent)) {
      card.style.setProperty('--accent', settings.accent);
    }
    if (isHexColor(settings.text)) {
      card.style.setProperty('--text', settings.text);
    }
    if (isHexColor(settings.textDim)) {
      card.style.setProperty('--text-dim', settings.textDim);
    }
    const bgOpacity = clampNumber(settings.panelBgOpacity, 0, 100);
    const effectiveBgOpacity = bgOpacity === null ? 78 : bgOpacity;
    if (isHexColor(settings.panelBg)) {
      card.style.setProperty('--panel-bg', hexToRgba(settings.panelBg, effectiveBgOpacity));
    }
    // Обводка наследует прозрачность подложки: при 50% она гаснет вдвое,
    // а не остаётся яркой линией вокруг полупрозрачной карточки.
    const borderAlpha = (0.09 * effectiveBgOpacity) / 100;
    card.style.setProperty('--panel-border', `rgba(255, 255, 255, ${borderAlpha.toFixed(3)})`);
    const radius = clampNumber(settings.radius, 0, 24);
    if (radius !== null) card.style.setProperty('--panel-radius', `${radius}px`);
    const fontScale = clampNumber(settings.fontScale, 50, 200);
    if (fontScale !== null) card.style.setProperty('--font-scale', String(fontScale / 100));

    card.dataset.cover = playerSettings.showCover === false ? 'off' : 'on';
    card.dataset.progress = playerSettings.showProgress === false ? 'off' : 'on';
    card.dataset.artist = playerSettings.showArtist === false ? 'off' : 'on';
    // Рамка гаснет вместе с полностью прозрачной подложкой.
    card.dataset.border = (playerSettings.showBorder === false || effectiveBgOpacity === 0) ? 'off' : 'on';

    if (['dim', 'hide', 'none'].includes(settings.pauseMode)) {
      card.dataset.pauseMode = settings.pauseMode;
    }

    // Режим «только при смене трека» должен включаться сразу, а не ждать
    // следующей смены трека: иначе сохранённая настройка выглядит нерабочей.
    // Заодно это закрывает гонку, когда первый трек приходит раньше настроек.
    if (playerSettings.autoHide === true) {
      const wasAutoHide = previous !== null && previous.autoHide === true;
      const secChanged = previous === null || previous.autoHideSec !== playerSettings.autoHideSec;
      if (!wasAutoHide || secChanged) scheduleAutoHide();
    } else {
      clearTimeout(autoHideTimer);
      setAutoHidden(false);
    }
  }

  if ('BroadcastChannel' in window) {
    const settingsChannel = new BroadcastChannel('ymnp-settings');
    settingsChannel.addEventListener('message', (event) => applySettings(event.data));
  }

  // Страница /settings шлёт невыходные правки сюда, чтобы превью
  // обновлялось до сохранения.
  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    if (event.data && event.data.type === 'ymnp-settings') {
      applySettings(event.data.settings);
    }
  });

  // Сохранённые настройки: оверлей в OBS подхватывает их сам.
  async function pollSettings() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const settings = await res.json();
      const key = JSON.stringify(settings);
      if (key !== appliedSettingsKey) {
        appliedSettingsKey = key;
        applySettings(settings);
      }
    } catch { /* сервер недоступен - остаёмся с текущим видом */ }
    setTimeout(pollSettings, SETTINGS_POLL_MS);
  }

  requestAnimationFrame(render);
  poll();
  pollSettings();
})();
