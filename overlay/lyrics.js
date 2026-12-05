'use strict';

/* Страница /lyrics: показывает текст текущего трека и, если есть тайминги,
   подсвечивает строку, которая звучит сейчас. */
(() => {
  const els = {
    root: document.getElementById('lyrics'),
    head: document.querySelector('.lyrics__head'),
    title: document.getElementById('lyrics-title') || document.getElementById('title'),
    artist: document.getElementById('lyrics-artist') || document.getElementById('artist'),
    badge: document.getElementById('lyrics-badge') || document.getElementById('badge'),
    body: document.getElementById('lyrics-body') || document.getElementById('body'),
    message: document.getElementById('lyrics-message') || document.getElementById('message'),
    lines: document.getElementById('lyrics-lines') || document.getElementById('lines'),
    source: document.getElementById('lyrics-source') || document.getElementById('source'),
  };

  const NOW_POLL_MS = 500;
  const SETTINGS_POLL_MS = 1500;
  const LYRICS_RETRY_MS = 20000;

  let trackKey = '';
  let current = null;
  let position = 0;
  let playing = false;
  let activeIndex = -1;
  let requestSeq = 0;
  let lastError = '';
  let appliedLayoutKey = '';
  let retryTimer = 0;

  function formatSource(source) {
    if (source === 'file') return 'локальный файл';
    if (source === 'lrclib') return 'lrclib.net';
    return '';
  }

  function setBadge(text) {
    if (!els.badge) return;
    if (!text) {
      els.badge.hidden = true;
      els.badge.textContent = '';
      return;
    }
    els.badge.hidden = false;
    els.badge.textContent = text;
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== 'object') return;
    const lyricSettings = els.root.dataset.combined === 'true' && settings.combined
      ? settings.combined
      : settings;
    const animation = ['smooth', 'fade', 'karaoke', 'none'].includes(lyricSettings.lyricsAnimation)
      ? lyricSettings.lyricsAnimation
      : 'smooth';
    els.root.dataset.animation = animation;
    if (typeof settings.accent === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(settings.accent)) {
      els.root.style.setProperty('--accent', settings.accent);
    }
    if (typeof settings.text === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(settings.text)) {
      els.root.style.setProperty('--text', settings.text);
    }
    if (typeof settings.textDim === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(settings.textDim)) {
      els.root.style.setProperty('--muted', settings.textDim);
    }
    const showTitle = lyricSettings.showLyricsTitle !== false;
    const showArtist = lyricSettings.showLyricsArtist !== false;
    els.title.hidden = !showTitle;
    els.artist.hidden = !showArtist;
    els.head.hidden = !showTitle && !showArtist && !els.badge;

    if (typeof settings.panelBg === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(settings.panelBg)) {
      let hex = settings.panelBg.slice(1);
      if (hex.length === 3) hex = hex.split('').map((digit) => digit + digit).join('');
      const red = parseInt(hex.slice(0, 2), 16);
      const green = parseInt(hex.slice(2, 4), 16);
      const blue = parseInt(hex.slice(4, 6), 16);
      els.root.style.setProperty('--bg', `rgb(${red}, ${green}, ${blue})`);
    }

    const opacity = Number(settings.panelBgOpacity);
    if (Number.isFinite(opacity)) {
      const alpha = Math.max(0, Math.min(100, opacity)) / 100;
      const digits = typeof settings.panelBg === 'string' ? settings.panelBg.slice(1) : '0b0c0e';
      let hex = digits;
      if (hex.length === 3) hex = hex.split('').map((digit) => digit + digit).join('');
      const red = parseInt(hex.slice(0, 2), 16) || 0;
      const green = parseInt(hex.slice(2, 4), 16) || 0;
      const blue = parseInt(hex.slice(4, 6), 16) || 0;
      els.root.style.setProperty('--bg', `rgba(${red}, ${green}, ${blue}, ${alpha})`);
      els.root.style.setProperty('--line', `rgba(255, 255, 255, ${(0.09 * alpha).toFixed(3)})`);
    }

    const radius = Number(settings.radius);
    if (Number.isFinite(radius)) {
      els.root.style.setProperty('--radius', `${Math.max(0, Math.min(24, radius))}px`);
    }

    const fontScale = Number(settings.fontScale);
    if (Number.isFinite(fontScale)) {
      els.root.style.setProperty('--font-scale', String(Math.max(50, Math.min(200, fontScale)) / 100));
    }

    const layoutKey = `${showTitle}:${showArtist}:${Number.isFinite(fontScale) ? fontScale : ''}`;
    if (layoutKey !== appliedLayoutKey) {
      appliedLayoutKey = layoutKey;
      requestAnimationFrame(() => {
        if (current && current.synced) highlight(position, true);
      });
    }
  }

  if ('BroadcastChannel' in window) {
    const settingsChannel = new BroadcastChannel('ymnp-settings');
    settingsChannel.addEventListener('message', (event) => applySettings(event.data));
  }

  const combinedLayout = document.getElementById('combined');
  function setCombinedLyricsState(state) {
    if (combinedLayout) combinedLayout.dataset.lyricsState = state;
  }

  if (combinedLayout) {
    combinedLayout.addEventListener('transitionend', (event) => {
      if (event.target !== combinedLayout || event.propertyName !== 'grid-template-rows') return;
      if (current && current.synced) highlight(position, true);
    });
  }

  window.addEventListener('message', (event) => {
    if (event.origin !== location.origin) return;
    if (event.data && event.data.type === 'ymnp-settings') {
      applySettings(event.data.settings);
    }
  });

  async function pollSettings() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (res.ok) applySettings(await res.json());
    } catch { /* keep the current appearance if the server is unavailable */ }
    setTimeout(pollSettings, SETTINGS_POLL_MS);
  }

  function showMessage(text) {
    els.message.textContent = text;
    els.message.hidden = false;
    els.lines.hidden = true;
    els.body.dataset.state = 'message';
  }

  function renderLines(data) {
    els.lines.textContent = '';
    activeIndex = -1;

    if (!data || !Array.isArray(data.lines) || !data.lines.length) {
      showMessage(data && data.error
        ? `Не удалось загрузить текст: ${data.error}`
        : 'Текст не найден. Положите .lrc или .txt в папку lyrics/.');
      els.root.dataset.lyrics = 'missing';
      setCombinedLyricsState('missing');
      scheduleLyricsRetry();
      setBadge('');
      els.source.textContent = '';
      return;
    }

    delete els.root.dataset.lyrics;

    const fragment = document.createDocumentFragment();
    for (const [index, line] of data.lines.entries()) {
      const p = document.createElement('p');
      p.className = 'lyrics__line';
      p.style.setProperty('--line-index', String(Math.min(index, 18)));
      if (Array.isArray(line.words) && line.words.length) {
        p.dataset.wordTimed = 'true';
        for (const [wordIndex, word] of line.words.entries()) {
          const span = document.createElement('span');
          span.className = 'lyrics__word';
          span.dataset.wordIndex = String(wordIndex);
          span.textContent = word.text;
          p.appendChild(span);
        }
      } else {
        p.textContent = line.text;
      }
      fragment.appendChild(p);
    }
    els.lines.appendChild(fragment);
    els.lines.dataset.synced = data.synced ? 'true' : 'false';
    els.lines.hidden = false;
    els.message.hidden = true;
    els.body.dataset.state = 'ready';

    setBadge(data.synced ? 'синхронизировано' : 'текст');
    els.source.textContent = data.source ? formatSource(data.source) : '';

    current = data;
    if (data.synced) highlight(position, true);
    setCombinedLyricsState('found');
  }

  function highlight(ms, force) {
    if (!current || !current.synced || !current.lines.length) return;

    // Ищем строку с наибольшим time <= ms, а не «первую сверху»: у строки с
    // двумя метками вида [00:16][01:20] время может идти не по порядку.
    let index = -1;
    let bestTime = -1;
    for (let i = 0; i < current.lines.length; i++) {
      const time = current.lines[i].time;
      if (time === null || time > ms || time < bestTime) continue;
      bestTime = time;
      index = i;
    }

    const changed = index !== activeIndex;
    activeIndex = index;

    const nodes = els.lines.children;
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle('is-active', i === index);
      const line = current.lines[i];
      const reached = line.time === null || line.time <= ms;
      nodes[i].classList.toggle('is-reached', reached);

      const words = nodes[i].querySelectorAll('.lyrics__word');
      let activeWord = -1;
      let bestWordTime = -1;
      if (i === index && Array.isArray(line.words)) {
        for (let wordIndex = 0; wordIndex < line.words.length; wordIndex++) {
          const wordTime = line.words[wordIndex].time;
          if (wordTime === null || wordTime > ms || wordTime < bestWordTime) continue;
          bestWordTime = wordTime;
          activeWord = wordIndex;
        }
      }
      for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
        words[wordIndex].classList.toggle('is-word-active', wordIndex === activeWord);
      }
    }

    if (!changed && !force && els.root.dataset.animation !== 'karaoke') return;

    if ((changed || force) && index >= 0 && nodes[index]) {
      const node = nodes[index];
      const target = node.offsetTop - els.lines.clientHeight / 2 + node.offsetHeight / 2;
      els.lines.scrollTop = Math.max(0, target);
    }
  }

  async function fetchLyrics() {
    clearTimeout(retryTimer);
    const seq = ++requestSeq;
    lastError = '';
    els.root.dataset.lyrics = 'loading';
    setCombinedLyricsState('loading');
    showMessage('Ищу текст...');
    setBadge('');

    try {
      const res = await fetch('/api/lyrics', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const data = await res.json();
      // Пока запрос ходил, трек сменился или ушёл новый запрос.
      if (seq !== requestSeq) return;
      if (`${data.title || ''}\u0000${data.artist || ''}` !== trackKey) return;
      renderLines(data);
    } catch (err) {
      if (seq !== requestSeq) return;
      lastError = err.message;
      showMessage(`Не удалось загрузить текст: ${err.message}`);
      els.root.dataset.lyrics = 'missing';
      setCombinedLyricsState('missing');
      scheduleLyricsRetry();
    }
  }

  function scheduleLyricsRetry() {
    clearTimeout(retryTimer);
    const failedTrack = trackKey;
    retryTimer = setTimeout(() => {
      if (failedTrack && failedTrack === trackKey) fetchLyrics();
    }, LYRICS_RETRY_MS);
  }

  function renderTrack(data) {
    const key = `${data.title || ''}\u0000${data.artist || ''}`;
    const changed = key !== trackKey;
    trackKey = key;

    els.title.textContent = data.title || 'Ничего не играет';
    els.artist.textContent = data.artist || '';

    if (!data.playing && !data.paused) {
      clearTimeout(retryTimer);
      els.root.dataset.lyrics = 'idle';
      setCombinedLyricsState('idle');
      requestSeq += 1; // отменяем незавершённый запрос текста
      trackKey = '';
      current = null;
      activeIndex = -1;
      els.lines.textContent = '';
      els.lines.hidden = true;
      showMessage('Текст появится, когда заиграет трек.');
      setBadge('');
      els.source.textContent = '';
      return;
    }

    if (changed) {
      els.root.dataset.lyrics = 'loading';
      setCombinedLyricsState('loading');
      current = null;
      activeIndex = -1;
      els.lines.textContent = '';
      els.lines.hidden = true;
      showMessage('Ищу текст...');
      setBadge('');
      fetchLyrics();
    }
  }

  async function poll() {
    try {
      const res = await fetch('/nowplaying', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      const data = await res.json();

      playing = Boolean(data.playing);
      const base = Number(data.positionMs) || 0;
      const at = Number(data.positionAt) || Date.now();
      position = playing ? base + (Date.now() - at) : base;

      renderTrack(data);
      if (current && current.synced && playing) highlight(position);
    } catch {
      // Сервер недоступен: оставляем последний текст, но помечаем состояние.
      // A brief /nowplaying failure must not hide valid lyrics or move the
      // combined layout into its no-lyrics state.
    }
    setTimeout(poll, NOW_POLL_MS);
  }

  poll();
  pollSettings();
})();
