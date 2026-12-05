'use strict';

/* Редактор вида оверлея: изменения сразу уходят в iframe с превью
   (postMessage), а на сервер и в OBS - по кнопке «Сохранить». */
(() => {
  const iframe = document.querySelector('.preview__stage iframe');
  const form = document.getElementById('form');
  const save = document.getElementById('save');
  const reset = document.getElementById('reset');
  const message = document.getElementById('message');
  const tabs = [...document.querySelectorAll('[data-tab]')];
  const tabPanels = [...document.querySelectorAll('[data-tab-panel]')];
  const settingsChannel = 'BroadcastChannel' in window
    ? new BroadcastChannel('ymnp-settings')
    : null;

  const els = {
    accent: document.getElementById('accent'),
    text: document.getElementById('text'),
    textDim: document.getElementById('textDim'),
    panelBg: document.getElementById('panelBg'),
    panelBgOpacity: document.getElementById('panelBgOpacity'),
    radius: document.getElementById('radius'),
    fontScale: document.getElementById('fontScale'),
    showCover: document.getElementById('showCover'),
    showProgress: document.getElementById('showProgress'),
    showArtist: document.getElementById('showArtist'),
    showLyricsTitle: document.getElementById('showLyricsTitle'),
    showLyricsArtist: document.getElementById('showLyricsArtist'),
    lyricsAnimation: document.getElementById('lyricsAnimation'),
    showBorder: document.getElementById('showBorder'),
    autoHide: document.getElementById('autoHide'),
    autoHideSec: document.getElementById('autoHideSec'),
    combinedAutoHide: document.getElementById('combinedAutoHide'),
    combinedAutoHideSec: document.getElementById('combinedAutoHideSec'),
    combinedShowCover: document.getElementById('combinedShowCover'),
    combinedShowProgress: document.getElementById('combinedShowProgress'),
    combinedShowArtist: document.getElementById('combinedShowArtist'),
    combinedShowBorder: document.getElementById('combinedShowBorder'),
    combinedShowLyricsTitle: document.getElementById('combinedShowLyricsTitle'),
    combinedShowLyricsArtist: document.getElementById('combinedShowLyricsArtist'),
    combinedLyricsAnimation: document.getElementById('combinedLyricsAnimation'),
    combinedPlayerPosition: document.getElementById('combinedPlayerPosition'),
    pauseMode: () => document.querySelector('input[name="pauseMode"]:checked'),
  };

  const outs = {
    panelBgOpacity: document.getElementById('panelBgOpacity-out'),
    radius: document.getElementById('radius-out'),
    fontScale: document.getElementById('fontScale-out'),
    autoHideSec: document.getElementById('autoHideSec-out'),
    combinedAutoHideSec: document.getElementById('combinedAutoHideSec-out'),
  };

  const DEFAULTS = {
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
    pauseMode: 'dim',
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

  const COMBINED_DEFAULTS = {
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

  let saved = { ...DEFAULTS };
  let flashTimer = 0;
  let combinedSaveTimer = 0;

  function activateTab(name) {
    for (const tab of tabs) {
      const active = tab.dataset.tab === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    for (const panel of tabPanels) panel.hidden = panel.dataset.tabPanel !== name;
    const isCombinedPreview = name === 'combined';
    const previewSrc = isCombinedPreview ? '/player-lyrics' : '/';
    if (iframe.dataset.previewSrc !== previewSrc) {
      iframe.dataset.previewSrc = previewSrc;
      iframe.src = previewSrc;
    }
    iframe.width = isCombinedPreview ? 520 : 420;
    iframe.height = isCombinedPreview ? 420 : 110;
    iframe.style.width = `${iframe.width}px`;
    iframe.style.height = `${iframe.height}px`;
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => activateTab(tab.dataset.tab));
  }

  function current() {
    return {
      accent: els.accent.value,
      text: els.text.value,
      textDim: els.textDim.value,
      panelBg: els.panelBg.value,
      panelBgOpacity: Number(els.panelBgOpacity.value),
      radius: Number(els.radius.value),
      fontScale: Number(els.fontScale.value),
      showCover: els.showCover.checked,
      showProgress: els.showProgress.checked,
      showArtist: els.showArtist.checked,
      showLyricsTitle: els.showLyricsTitle.checked,
      showLyricsArtist: els.showLyricsArtist.checked,
      lyricsAnimation: els.lyricsAnimation.value,
      showBorder: els.showBorder.checked,
      autoHide: els.autoHide.checked,
      autoHideSec: Number(els.autoHideSec.value),
      pauseMode: els.pauseMode() ? els.pauseMode().value : 'dim',
      combined: {
        playerPosition: els.combinedPlayerPosition.value,
        autoHide: els.combinedAutoHide.checked,
        autoHideSec: Number(els.combinedAutoHideSec.value),
        showCover: els.combinedShowCover.checked,
        showProgress: els.combinedShowProgress.checked,
        showArtist: els.combinedShowArtist.checked,
        showBorder: els.combinedShowBorder.checked,
        showLyricsTitle: els.combinedShowLyricsTitle.checked,
        showLyricsArtist: els.combinedShowLyricsArtist.checked,
        lyricsAnimation: els.combinedLyricsAnimation.value,
      },
    };
  }

  function fill(settings) {
    els.accent.value = settings.accent;
    els.text.value = settings.text;
    els.textDim.value = settings.textDim;
    els.panelBg.value = settings.panelBg;
    els.panelBgOpacity.value = settings.panelBgOpacity;
    els.radius.value = settings.radius;
    els.fontScale.value = settings.fontScale;
    els.showCover.checked = settings.showCover !== false;
    els.showProgress.checked = settings.showProgress !== false;
    els.showArtist.checked = settings.showArtist !== false;
    els.showLyricsTitle.checked = settings.showLyricsTitle !== false;
    els.showLyricsArtist.checked = settings.showLyricsArtist !== false;
    els.lyricsAnimation.value = settings.lyricsAnimation || DEFAULTS.lyricsAnimation;
    els.showBorder.checked = settings.showBorder !== false;
    els.autoHide.checked = settings.autoHide === true;
    els.autoHideSec.value = settings.autoHideSec;
    const combined = settings.combined || COMBINED_DEFAULTS;
    els.combinedPlayerPosition.value = combined.playerPosition || COMBINED_DEFAULTS.playerPosition;
    els.combinedAutoHide.checked = combined.autoHide === true;
    els.combinedAutoHideSec.value = combined.autoHideSec || COMBINED_DEFAULTS.autoHideSec;
    els.combinedShowCover.checked = combined.showCover !== false;
    els.combinedShowProgress.checked = combined.showProgress !== false;
    els.combinedShowArtist.checked = combined.showArtist !== false;
    els.combinedShowBorder.checked = combined.showBorder !== false;
    els.combinedShowLyricsTitle.checked = combined.showLyricsTitle !== false;
    els.combinedShowLyricsArtist.checked = combined.showLyricsArtist !== false;
    els.combinedLyricsAnimation.value = combined.lyricsAnimation || COMBINED_DEFAULTS.lyricsAnimation;
    document.querySelector(`input[name="pauseMode"][value="${settings.pauseMode}"]`).checked = true;
    updateOutputs();
  }

  function updateOutputs() {
    outs.panelBgOpacity.textContent = `${els.panelBgOpacity.value}%`;
    outs.radius.textContent = `${els.radius.value}px`;
    outs.fontScale.textContent = `${els.fontScale.value}%`;
    outs.autoHideSec.textContent = `${els.autoHideSec.value}с`;
    outs.combinedAutoHideSec.textContent = `${els.combinedAutoHideSec.value}с`;
  }

  function pushPreview(settings) {
    iframe.contentWindow.postMessage(
      { type: 'ymnp-settings', settings },
      location.origin
    );
    if (settingsChannel) settingsChannel.postMessage(settings);
  }

  function isDirty() {
    return JSON.stringify(current()) !== JSON.stringify(saved);
  }

  function hasLyricsOptions(settings) {
    return typeof settings.showLyricsTitle === 'boolean'
      && typeof settings.showLyricsArtist === 'boolean'
      && ['smooth', 'fade', 'karaoke', 'none'].includes(settings.lyricsAnimation)
      && settings.combined && typeof settings.combined === 'object'
      && ['top', 'bottom'].includes(settings.combined.playerPosition);
  }

  function updateSaveState() {
    save.disabled = !isDirty();
  }

  function flash(text) {
    message.textContent = text;
    message.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { message.hidden = true; }, 2500);
  }

  async function persist(settings) {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'X-YMNP': '1' },
      cache: 'no-store',
      body: JSON.stringify(settings),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    return res.json();
  }

  async function persistCombined(combined) {
    const res = await fetch('/api/combined-settings', {
      method: 'POST',
      headers: { 'X-YMNP': '1' },
      cache: 'no-store',
      body: JSON.stringify(combined),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const result = await res.json();
    saved = { ...saved, combined: result };
  }

  function onInput(event) {
    updateOutputs();
    const settings = current();
    pushPreview(settings);
    updateSaveState();
    if (event.target.closest('#panel-combined')) {
      clearTimeout(combinedSaveTimer);
      combinedSaveTimer = setTimeout(() => {
        persistCombined(current().combined).then(() => updateSaveState()).catch((err) => {
          flash(`Не удалось сохранить настройки плеера + текста: ${err.message}`);
        });
      }, 600);
    }
  }

  form.addEventListener('input', onInput);
  form.addEventListener('change', onInput);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    try {
      const submitted = current();
      saved = await persist(submitted);
      const lyricsUnsupported = !hasLyricsOptions(saved);
      if (lyricsUnsupported) {
        // A running older server can save the established settings but strips
        // the new lyrics options. Keep those controls as selected in the UI.
        saved.showLyricsTitle = submitted.showLyricsTitle;
        saved.showLyricsArtist = submitted.showLyricsArtist;
        saved.lyricsAnimation = submitted.lyricsAnimation;
        saved.combined = submitted.combined;
      }
      // Сервер возвращает нормализованные значения - показываем их.
      fill(saved);
      pushPreview(saved);
      flash(lyricsUnsupported
        ? 'Остальные настройки сохранены. Для новых параметров текста и расположения полностью перезапустите сервер.'
        : 'Сохранено.');
    } catch (err) {
      flash(`Не удалось сохранить: ${err.message}`);
    } finally {
      updateSaveState();
    }
  });

  reset.addEventListener('click', async () => {
    fill(DEFAULTS);
    const resetSettings = {
      ...DEFAULTS,
      combined: { ...COMBINED_DEFAULTS },
    };
    pushPreview(resetSettings);
    updateSaveState();
    try {
      const resetResult = await persist(resetSettings);
      const lyricsUnsupported = !hasLyricsOptions(resetResult);
      saved = lyricsUnsupported
        ? { ...resetResult, showLyricsTitle: DEFAULTS.showLyricsTitle, showLyricsArtist: DEFAULTS.showLyricsArtist, lyricsAnimation: DEFAULTS.lyricsAnimation, combined: resetSettings.combined }
        : resetResult;
      fill(saved);
      pushPreview(saved);
      flash(lyricsUnsupported
        ? 'Основные настройки сброшены. Отдельные настройки плеера + текста сохраняются при обновлённом сервере.'
        : 'Настройки сброшены.');
    } catch (err) {
      flash(`Не удалось сбросить: ${err.message}`);
    } finally {
      updateSaveState();
    }
  });

  (async function load() {
    let outdatedServer = false;
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error(`http ${res.status}`);
      saved = await res.json();
      outdatedServer = !hasLyricsOptions(saved);
    } catch {
      saved = { ...DEFAULTS };
    }
    fill(saved);
    pushPreview(saved);
    updateSaveState();
    if (outdatedServer) {
      flash('Сервер не обновлён. Полностью перезапустите его через service.sh stop, затем service.sh start.');
    }
  })();
})();
