'use strict';

(() => {
  const iframe = document.querySelector('.preview__stage iframe');
  const form = document.getElementById('combined-form');
  const save = document.getElementById('combined-save');
  const reset = document.getElementById('combined-reset');
  const message = document.getElementById('combined-message');
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('ymnp-settings') : null;

  const els = {
    playerPosition: document.getElementById('combined-player-position'),
    autoHide: document.getElementById('combined-auto-hide'),
    autoHideSec: document.getElementById('combined-auto-hide-sec'),
    showCover: document.getElementById('combined-cover'),
    showProgress: document.getElementById('combined-progress'),
    showArtist: document.getElementById('combined-artist'),
    showBorder: document.getElementById('combined-border'),
    showLyricsTitle: document.getElementById('combined-lyrics-title'),
    showLyricsArtist: document.getElementById('combined-lyrics-artist'),
    lyricsAnimation: document.getElementById('combined-lyrics-animation'),
    autoHideSecOut: document.getElementById('combined-auto-hide-sec-out'),
  };

  const DEFAULTS = {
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
  };

  let settings = null;
  let saved = null;
  let flashTimer = 0;

  function flash(text) {
    message.textContent = text;
    message.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { message.hidden = true; }, 4500);
  }

  function currentCombined() {
    return {
      playerPosition: els.playerPosition.value,
      autoHide: els.autoHide.checked,
      autoHideSec: Number(els.autoHideSec.value),
      showCover: els.showCover.checked,
      showProgress: els.showProgress.checked,
      showArtist: els.showArtist.checked,
      showBorder: els.showBorder.checked,
      showLyricsTitle: els.showLyricsTitle.checked,
      showLyricsArtist: els.showLyricsArtist.checked,
      lyricsAnimation: els.lyricsAnimation.value,
    };
  }

  function currentSettings() {
    return { ...settings, combined: currentCombined() };
  }

  function fill(combined) {
    els.playerPosition.value = combined.playerPosition || DEFAULTS.playerPosition;
    els.autoHide.checked = combined.autoHide === true;
    els.autoHideSec.value = combined.autoHideSec || DEFAULTS.autoHideSec;
    els.showCover.checked = combined.showCover !== false;
    els.showProgress.checked = combined.showProgress !== false;
    els.showArtist.checked = combined.showArtist !== false;
    els.showBorder.checked = combined.showBorder !== false;
    els.showLyricsTitle.checked = combined.showLyricsTitle !== false;
    els.showLyricsArtist.checked = combined.showLyricsArtist !== false;
    els.lyricsAnimation.value = combined.lyricsAnimation || DEFAULTS.lyricsAnimation;
    els.autoHideSecOut.textContent = `${els.autoHideSec.value}с`;
  }

  function publish(draft) {
    iframe.contentWindow.postMessage({ type: 'ymnp-settings', settings: draft }, location.origin);
    if (channel) channel.postMessage(draft);
  }

  function updateSaveState() {
    save.disabled = !saved || JSON.stringify(currentSettings()) === JSON.stringify(saved);
  }

  function onInput() {
    els.autoHideSecOut.textContent = `${els.autoHideSec.value}с`;
    const draft = currentSettings();
    publish(draft);
    updateSaveState();
  }

  form.addEventListener('input', onInput);
  form.addEventListener('change', onInput);

  async function persist(draft) {
    const res = await fetch('/api/combined-settings', {
      method: 'POST',
      headers: { 'X-YMNP': '1' },
      cache: 'no-store',
      body: JSON.stringify(draft.combined),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const result = await res.json();
    if (!result || !['top', 'bottom'].includes(result.playerPosition)) {
      throw new Error('Сервер не обновлён. Полностью перезапустите его.');
    }
    return { ...draft, combined: result };
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled || !settings) return;
    save.disabled = true;
    try {
      saved = await persist(currentSettings());
      settings = saved;
      fill(saved.combined);
      publish(saved);
      flash('Настройки сохранены.');
    } catch (err) {
      flash(`Не удалось сохранить: ${err.message}`);
    } finally {
      updateSaveState();
    }
  });

  reset.addEventListener('click', async () => {
    if (!settings) return;
    fill(DEFAULTS);
    onInput();
    try {
      saved = await persist(currentSettings());
      settings = saved;
      fill(saved.combined);
      publish(saved);
      flash('Настройки плеера и текста сброшены.');
    } catch (err) {
      flash(`Не удалось сбросить: ${err.message}`);
    } finally {
      updateSaveState();
    }
  });

  (async function load() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      settings = await res.json();
      const supported = Boolean(settings.combined && typeof settings.combined === 'object'
        && ['top', 'bottom'].includes(settings.combined.playerPosition));
      settings.combined = { ...DEFAULTS, ...(settings.combined || {}) };
      saved = JSON.parse(JSON.stringify(settings));
      fill(settings.combined);
      publish(settings);
      updateSaveState();
      if (!supported) flash('Сервер не обновлён. Полностью перезапустите его, чтобы сохранить отдельные настройки.');
    } catch (err) {
      settings = { combined: { ...DEFAULTS } };
      fill(settings.combined);
      save.disabled = true;
      flash(`Не удалось загрузить настройки: ${err.message}`);
    }
  })();
})();
