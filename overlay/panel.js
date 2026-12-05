'use strict';

/* Панель управления: опрашивает /api/status раз в секунду и шлёт команды
   в /api/*. Нет связи = сервер остановлен процессом (не кнопкой панели). */
(() => {
  const els = {
    status: document.getElementById('status'),
    statusText: document.getElementById('status-text'),
    now: document.getElementById('now'),
    art: document.getElementById('art'),
    cover: document.getElementById('cover'),
    title: document.getElementById('title'),
    artist: document.getElementById('artist'),
    fill: document.getElementById('fill'),
    elapsed: document.getElementById('elapsed'),
    remaining: document.getElementById('remaining'),
    toggle: document.getElementById('toggle'),
    restart: document.getElementById('restart'),
    settings: document.getElementById('settings'),
    copy: document.getElementById('copy'),
    url: document.getElementById('url'),
    copyLyrics: document.getElementById('copy-lyrics'),
    lyricsUrl: document.getElementById('lyrics-url'),
    copyCombined: document.getElementById('copy-combined'),
    combinedUrl: document.getElementById('combined-url'),
    message: document.getElementById('message'),
  };

  const POLL_MS = 1000;
  let busy = false;
  let lastTitle = '';
  let lastCover = '';
  let offline = false;

  els.url.value = `${location.origin}/`;
  els.lyricsUrl.value = `${location.origin}/lyrics-embed`;
  els.combinedUrl.value = `${location.origin}/player-lyrics`;

  function formatTime(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes);
    const ss = String(seconds).padStart(2, '0');
    return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function setMessage(text) {
    if (text) {
      els.message.textContent = text;
      els.message.hidden = false;
    } else {
      els.message.hidden = true;
    }
  }

  function render(data) {
    const enabled = data.enabled !== false;
    const playing = enabled && data.playing === true;
    const paused = enabled && data.paused === true;
    const state = !enabled ? 'off' : playing ? 'on' : 'idle';

    els.status.dataset.state = state;
    els.now.dataset.state = enabled ? (playing || paused ? 'on' : 'empty') : 'off';
    els.statusText.textContent =
      !enabled ? 'Выключен' : playing ? 'Работает' : paused ? 'Пауза' : 'Нет трека';

    els.toggle.textContent = enabled ? 'Выключить сервер' : 'Включить сервер';
    els.restart.disabled = !enabled;

    if (!enabled) {
      setTrack('Сервер выключен', '');
      setCover(null);
      setTimes(0, 0);
      return;
    }

    if (!playing && !paused) {
      setTrack('Ничего не играет', '');
      setCover(null);
      setTimes(0, 0);
      return;
    }

    setTrack(data.title || 'Без названия', data.artist || '');
    setCover(data.cover);

    const duration = Number(data.durationMs) || 0;
    let elapsed = Number(data.positionMs) || 0;
    if (playing) {
      elapsed += Date.now() - (Number(data.positionAt) || Date.now());
    }
    if (duration > 0) elapsed = Math.min(elapsed, duration);
    setTimes(elapsed, duration);
  }

  function setTrack(title, artist) {
    if (title !== lastTitle) {
      lastTitle = title;
      els.title.textContent = title;
      els.artist.textContent = artist;
    }
  }

  function setCover(url) {
    if (url === lastCover) return;
    lastCover = url;
    if (!url) {
      els.cover.hidden = true;
      els.cover.removeAttribute('src');
      els.art.dataset.empty = 'true';
      return;
    }
    const src = `${location.origin}${url}`;
    els.cover.onload = () => {
      els.cover.hidden = false;
      els.art.dataset.empty = 'false';
    };
    els.cover.onerror = () => {
      els.art.dataset.empty = 'true';
    };
    els.cover.src = src;
  }

  function setTimes(position, duration) {
    els.elapsed.textContent = formatTime(position);
    els.remaining.textContent = duration > 0 ? formatTime(duration - position) : '--:--';
    const ratio = duration > 0 ? Math.max(0, Math.min(1, position / duration)) : 0;
    els.fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
  }

  function renderOffline() {
    els.status.dataset.state = 'off';
    els.statusText.textContent = 'Нет связи';
    els.now.dataset.state = 'off';
    els.toggle.disabled = true;
    els.restart.disabled = true;
    setTrack('Сервер не отвечает', '');
    setCover(null);
    setTimes(0, 0);
    setMessage('Сервер остановлен. Запустите его скриптом или горячей клавишей в OBS.');
  }

  async function refresh() {
    try {
      const res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const data = await res.json();
      if (offline) {
        offline = false;
        els.toggle.disabled = false;
        setMessage('');
      }
      render(data);
    } catch {
      offline = true;
      renderOffline();
    }
    setTimeout(refresh, POLL_MS);
  }

  async function action(name) {
    if (busy) return;
    busy = true;
    els.toggle.disabled = true;
    try {
      const res = await fetch(`/api/${name}`, {
        method: 'POST',
        headers: { 'X-YMNP': '1' },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`http ${res.status}`);
      render(await res.json());
      setMessage('');
    } catch (err) {
      setMessage(`Команда не выполнена: ${err.message}`);
    } finally {
      busy = false;
      els.toggle.disabled = false;
    }
  }

  els.toggle.addEventListener('click', () => {
    const enabled = els.toggle.textContent !== 'Включить сервер';
    action(enabled ? 'stop' : 'start');
  });

  els.restart.addEventListener('click', () => action('restart'));

  els.settings.addEventListener('click', () => {
    // В доке OBS новая вкладка открывается отдельным окном CEF или во внешнем
    // браузере, поэтому настройки грузим в текущем окне дока.
    location.href = '/settings';
  });

  async function copyLink(input, button) {
    const done = () => {
      button.textContent = 'Скопировано';
      button.dataset.done = 'true';
      setTimeout(() => {
        button.textContent = 'Копировать';
        button.dataset.done = 'false';
      }, 1500);
    };

    try {
      await navigator.clipboard.writeText(input.value);
      done();
    } catch {
      // Запасной путь для старого CEF без clipboard API.
      input.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        setMessage('Не удалось скопировать - выделите ссылку вручную.');
      }
      input.blur();
    }
  }

  els.copy.addEventListener('click', () => copyLink(els.url, els.copy));
  els.copyLyrics.addEventListener('click', () => copyLink(els.lyricsUrl, els.copyLyrics));
  els.copyCombined.addEventListener('click', () => copyLink(els.combinedUrl, els.copyCombined));

  refresh();
})();
