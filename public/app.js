const STORAGE_KEY = 'openwave_studio_state_v1';
const EQ_FREQUENCIES = [60, 230, 910, 3600, 14000];
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0],
  bass: [6, 4, 0, -1, 1],
  clarity: [-2, 0, 3, 5, 4],
  warm: [4, 3, 1, -2, -3],
};

const state = {
  itemsById: new Map(),
  queue: [],
  queueIndex: -1,
  currentAudioItem: null,
  currentVideoItem: null,
  favorites: [],
  history: [],
  playlists: [{ id: 'default-chill', name: 'Open-Source Favorites', itemIds: [] }],
  shuffle: false,
  loop: false,
  eqGains: [0, 0, 0, 0, 0],
};

const el = {
  navBtns: document.querySelectorAll('.nav-btn'),
  views: document.querySelectorAll('.view'),
  workerStatus: document.getElementById('worker-status'),
  globalSearchForm: document.getElementById('global-search-form'),
  globalSearchInput: document.getElementById('global-search-input'),
  globalKindSelect: document.getElementById('global-kind-select'),
  discoverAudioGrid: document.getElementById('discover-audio-grid'),
  discoverVideoGrid: document.getElementById('discover-video-grid'),
  refreshDiscoverBtn: document.getElementById('refresh-discover-btn'),
  analyzeForm: document.getElementById('analyze-form'),
  analyzeUrlInput: document.getElementById('analyze-url-input'),
  analyzeResult: document.getElementById('analyze-result'),
  searchSourceFilter: document.getElementById('search-source-filter'),
  sourceStatusBar: document.getElementById('source-status-bar'),
  searchResultsGrid: document.getElementById('search-results-grid'),
  audioPlayer: document.getElementById('audio-player'),
  videoPlayer: document.getElementById('video-player'),
  embedIframe: document.getElementById('embed-iframe'),
  theaterPlaceholder: document.getElementById('theater-placeholder'),
  theaterTitle: document.getElementById('theater-title'),
  theaterSubtitle: document.getElementById('theater-subtitle'),
  theaterFormats: document.getElementById('theater-formats'),
  theaterDownloadBtn: document.getElementById('theater-download-btn'),
  pipBtn: document.getElementById('pip-btn'),
  videoSpeedSelect: document.getElementById('video-speed-select'),
  audioSpeedSelect: document.getElementById('audio-speed-select'),
  studioArt: document.getElementById('studio-art'),
  studioTitle: document.getElementById('studio-title'),
  studioCreator: document.getElementById('studio-creator'),
  studioLicense: document.getElementById('studio-license'),
  studioCopyAttrBtn: document.getElementById('studio-copy-attr-btn'),
  studioDownloadBtn: document.getElementById('studio-download-btn'),
  visualizerCanvas: document.getElementById('visualizer-canvas'),
  eqSliders: document.querySelectorAll('#eq-sliders input[type="range"]'),
  playerThumb: document.getElementById('player-thumb'),
  playerTitle: document.getElementById('player-title'),
  playerCreator: document.getElementById('player-creator'),
  playerFavBtn: document.getElementById('player-fav-btn'),
  playPauseBtn: document.getElementById('play-pause-btn'),
  prevBtn: document.getElementById('prev-btn'),
  nextBtn: document.getElementById('next-btn'),
  shuffleBtn: document.getElementById('shuffle-btn'),
  loopBtn: document.getElementById('loop-btn'),
  seekBar: document.getElementById('seek-bar'),
  timeCurrent: document.getElementById('time-current'),
  timeTotal: document.getElementById('time-total'),
  volumeBar: document.getElementById('volume-bar'),
  muteBtn: document.getElementById('mute-btn'),
  playerAttrBtn: document.getElementById('player-attr-btn'),
  playerDownloadBtn: document.getElementById('player-download-btn'),
  queueDrawer: document.getElementById('queue-drawer'),
  toggleQueueBtn: document.getElementById('toggle-queue-btn'),
  closeQueueBtn: document.getElementById('close-queue-btn'),
  clearQueueBtn: document.getElementById('clear-queue-btn'),
  queueList: document.getElementById('queue-list'),
  queueCount: document.getElementById('queue-count'),
  favoritesGrid: document.getElementById('favorites-grid'),
  favoritesCount: document.getElementById('favorites-count'),
  historyGrid: document.getElementById('history-grid'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),
  playlistsContainer: document.getElementById('playlists-container'),
  createPlaylistForm: document.getElementById('create-playlist-form'),
  newPlaylistName: document.getElementById('new-playlist-name'),
  exportLibraryBtn: document.getElementById('export-library-btn'),
  importLibraryInput: document.getElementById('import-library-input'),
  toast: document.getElementById('toast'),
};

let audioCtx = null;
let analyserNode = null;
let eqFilters = [];
let webAudioInitialized = false;
let webAudioConnected = false;

function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.toast.classList.add('hidden'), 3200);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '0:00';
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

function saveState() {
  try {
    const payload = {
      favorites: state.favorites,
      history: state.history.slice(0, 24),
      playlists: state.playlists,
      items: Object.fromEntries(
        [...state.favorites, ...state.history, ...state.playlists.flatMap((p) => p.itemIds)]
          .filter((id) => state.itemsById.has(id))
          .map((id) => [id, state.itemsById.get(id)])
      ),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.items) {
      for (const [id, item] of Object.entries(parsed.items)) {
        state.itemsById.set(id, item);
      }
    }
    if (Array.isArray(parsed.favorites)) state.favorites = parsed.favorites;
    if (Array.isArray(parsed.history)) state.history = parsed.history;
    if (Array.isArray(parsed.playlists) && parsed.playlists.length > 0) {
      state.playlists = parsed.playlists;
    }
  } catch {
    // Ignore corrupt local state
  }
}

function registerItems(items) {
  for (const item of items) {
    state.itemsById.set(item.id, item);
  }
}

function switchView(viewName) {
  el.navBtns.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  el.views.forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
}

function triggerDownload(item, formatObj = null) {
  if (!item || item.embedOnly || !item.license?.downloadAllowed) {
    showToast('Direct download is disabled for proprietary / non-open items.');
    return;
  }
  const targetUrl = formatObj?.url || item.downloadUrl || item.streamUrl;
  if (!targetUrl) {
    showToast('No downloadable file URL found.');
    return;
  }
  const downloadHref = `/api/download?url=${encodeURIComponent(targetUrl)}&filename=${encodeURIComponent(item.title)}`;
  const a = document.createElement('a');
  a.href = downloadHref;
  a.download = item.title;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast(`Starting legal download (${item.license.name})...`);
}

async function copyAttribution(item) {
  if (!item) return;
  try {
    await navigator.clipboard.writeText(item.license.attributionText);
    showToast('License attribution copied to clipboard.');
  } catch {
    showToast(item.license.attributionText);
  }
}

function isFavorite(id) {
  return state.favorites.includes(id);
}

function toggleFavorite(item) {
  if (!item) return;
  state.itemsById.set(item.id, item);
  if (isFavorite(item.id)) {
    state.favorites = state.favorites.filter((id) => id !== item.id);
    showToast('Removed from Favorites.');
  } else {
    state.favorites.unshift(item.id);
    showToast('Saved to Favorites.');
  }
  saveState();
  renderLibrary();
  updatePlayerFavoriteButton();
}

function addToHistory(item) {
  state.itemsById.set(item.id, item);
  state.history = [item.id, ...state.history.filter((id) => id !== item.id)].slice(0, 20);
  saveState();
  renderLibrary();
}

function addToPlaylist(item) {
  state.itemsById.set(item.id, item);
  const first = state.playlists[0];
  if (!first) return;
  if (!first.itemIds.includes(item.id)) {
    first.itemIds.unshift(item.id);
    saveState();
    renderLibrary();
    showToast(`Added to "${first.name}".`);
  } else {
    showToast(`Already in "${first.name}".`);
  }
}

function enqueueItem(item, playNow = false) {
  state.itemsById.set(item.id, item);
  if (!state.queue.includes(item.id)) {
    state.queue.push(item.id);
  }
  if (playNow) {
    state.queueIndex = state.queue.indexOf(item.id);
    playItem(item);
  }
  renderQueue();
}

function updateMediaSession(item) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.title,
      artist: item.creator,
      album: `OpenWave • ${item.license.name}`,
      artwork: item.thumbnailUrl ? [{ src: item.thumbnailUrl, sizes: '512x512' }] : [],
    });
    navigator.mediaSession.setActionHandler('play', () => el.audioPlayer.play());
    navigator.mediaSession.setActionHandler('pause', () => el.audioPlayer.pause());
    navigator.mediaSession.setActionHandler('previoustrack', playPrev);
    navigator.mediaSession.setActionHandler('nexttrack', playNext);
  } catch {
    // Ignore unsupported media session actions
  }
}

function initWebAudioIfPossible() {
  if (webAudioInitialized) return;
  webAudioInitialized = true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioCtx = new AudioCtx();
    const source = audioCtx.createMediaElementSource(el.audioPlayer);
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 128;

    eqFilters = EQ_FREQUENCIES.map((freq, idx) => {
      const filter = audioCtx.createBiquadFilter();
      filter.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQUENCIES.length - 1 ? 'highshelf' : 'peaking';
      filter.frequency.value = freq;
      filter.Q.value = 1.2;
      filter.gain.value = state.eqGains[idx];
      return filter;
    });

    let node = source;
    for (const f of eqFilters) {
      node.connect(f);
      node = f;
    }
    node.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);
    webAudioConnected = true;
  } catch {
    webAudioConnected = false;
  }
}

function playItem(item) {
  if (!item) return;
  state.itemsById.set(item.id, item);
  addToHistory(item);

  if (item.embedOnly || item.kind === 'video') {
    el.audioPlayer.pause();
    loadTheaterItem(item);
    switchView('theater');
    return;
  }

  if (!item.streamUrl) {
    showToast('No playable stream URL available for this item.');
    return;
  }

  state.currentAudioItem = item;
  el.audioPlayer.src = item.streamUrl;
  el.audioPlayer.playbackRate = Number(el.audioSpeedSelect.value || 1);
  el.audioPlayer.play().catch(() => {
    showToast('Tap Play in the player bar to start audio.');
  });

  el.playerTitle.textContent = item.title;
  el.playerCreator.textContent = `${item.creator} • ${item.license.name}`;
  el.playerThumb.innerHTML = item.thumbnailUrl
    ? `<img src="${escapeHtml(item.thumbnailUrl)}" alt="" />`
    : '♫';

  el.studioTitle.textContent = item.title;
  el.studioCreator.textContent = item.creator;
  el.studioLicense.textContent = item.license.name;
  el.studioArt.innerHTML = item.thumbnailUrl
    ? `<img src="${escapeHtml(item.thumbnailUrl)}" alt="" />`
    : '♫';

  el.playPauseBtn.disabled = false;
  el.seekBar.disabled = false;
  el.playerFavBtn.disabled = false;
  el.playerAttrBtn.disabled = false;
  el.studioCopyAttrBtn.disabled = false;
  el.playerDownloadBtn.disabled = !item.license.downloadAllowed;
  el.studioDownloadBtn.disabled = !item.license.downloadAllowed;

  updatePlayerFavoriteButton();
  updateMediaSession(item);
  renderQueue();
}

function loadTheaterItem(item) {
  state.currentVideoItem = item;
  el.theaterTitle.textContent = item.title;
  el.theaterSubtitle.textContent = `${item.creator} • ${item.license.name}`;
  el.theaterPlaceholder.classList.add('hidden');

  if (item.embedOnly && item.embedUrl) {
    el.videoPlayer.pause();
    el.videoPlayer.classList.add('hidden');
    el.embedIframe.src = item.embedUrl;
    el.embedIframe.classList.remove('hidden');
    el.pipBtn.disabled = true;
    el.theaterDownloadBtn.disabled = true;
  } else {
    el.embedIframe.src = '';
    el.embedIframe.classList.add('hidden');
    el.videoPlayer.src = item.streamUrl || '';
    el.videoPlayer.playbackRate = Number(el.videoSpeedSelect.value || 1);
    el.videoPlayer.classList.remove('hidden');
    el.videoPlayer.play().catch(() => {});
    el.pipBtn.disabled = !document.pictureInPictureEnabled;
    el.theaterDownloadBtn.disabled = !item.license.downloadAllowed;
  }

  el.theaterFormats.innerHTML = item.formats
    .map(
      (fmt) => `
        <button class="btn btn-ghost btn-sm" data-format-url="${escapeHtml(fmt.url)}">
          ${escapeHtml(fmt.qualityLabel)}${fmt.sizeBytes ? ` (${formatBytes(fmt.sizeBytes)})` : ''}
        </button>
      `
    )
    .join('');

  el.theaterFormats.querySelectorAll('button').forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const fmt = item.formats[idx];
      if (!fmt) return;
      if (item.embedOnly) {
        showToast('Official embed player selected.');
      } else {
        el.videoPlayer.src = fmt.url;
        el.videoPlayer.play().catch(() => {});
        showToast(`Switched stream to ${fmt.qualityLabel}`);
      }
    });
  });
}

function updatePlayerFavoriteButton() {
  const item = state.currentAudioItem;
  if (!item) return;
  el.playerFavBtn.textContent = isFavorite(item.id) ? '♥' : '♡';
  el.playerFavBtn.classList.toggle('active', isFavorite(item.id));
}

function playNext() {
  if (state.queue.length === 0) return;
  if (state.shuffle && state.queue.length > 1) {
    state.queueIndex = Math.floor(Math.random() * state.queue.length);
  } else {
    state.queueIndex = (state.queueIndex + 1) % state.queue.length;
  }
  const nextItem = state.itemsById.get(state.queue[state.queueIndex]);
  if (nextItem) playItem(nextItem);
}

function playPrev() {
  if (state.queue.length === 0) return;
  state.queueIndex = (state.queueIndex - 1 + state.queue.length) % state.queue.length;
  const prevItem = state.itemsById.get(state.queue[state.queueIndex]);
  if (prevItem) playItem(prevItem);
}

function renderMediaCards(container, items, emptyMessage = 'No items found.') {
  registerItems(items);
  if (!items || items.length === 0) {
    container.innerHTML = `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`;
    return;
  }

  container.innerHTML = items
    .map((item) => {
      const badgeClass = item.embedOnly ? 'badge-embed' : 'badge-open';
      const kindIcon = item.kind === 'video' ? '▶' : '♫';
      const durText = item.durationSeconds ? ` • ${formatTime(item.durationSeconds)}` : '';
      return `
        <article class="media-card" data-id="${escapeHtml(item.id)}">
          <div class="card-cover">
            ${
              item.thumbnailUrl
                ? `<img src="${escapeHtml(item.thumbnailUrl)}" alt="" loading="lazy" />`
                : `<div class="card-cover-fallback">${kindIcon}</div>`
            }
            <div class="card-badges">
              <span class="badge">${escapeHtml(item.kind.toUpperCase())}${durText}</span>
              <span class="badge ${badgeClass}">${escapeHtml(item.embedOnly ? 'Official Embed' : item.formats[0]?.format || 'OPEN')}</span>
            </div>
          </div>
          <div class="card-body">
            <div class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
            <div class="card-meta">${escapeHtml(item.creator)} • ${escapeHtml(item.source)}</div>
            <div class="card-license">${escapeHtml(item.license.name)}</div>
            <div class="card-actions">
              <button class="btn btn-primary btn-sm action-play">${item.embedOnly ? 'Open Embed' : 'Play'}</button>
              ${
                item.kind === 'audio' && !item.embedOnly
                  ? '<button class="btn btn-ghost btn-sm action-queue">+ Queue</button>'
                  : ''
              }
              ${
                item.license.downloadAllowed
                  ? '<button class="btn btn-ghost btn-sm action-download">Download</button>'
                  : ''
              }
              <button class="btn btn-ghost btn-sm action-fav" title="Favorite">${isFavorite(item.id) ? '♥' : '♡'}</button>
              <button class="btn btn-ghost btn-sm action-playlist" title="Add to playlist">+ List</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  container.querySelectorAll('.media-card').forEach((card) => {
    const item = state.itemsById.get(card.dataset.id);
    if (!item) return;
    card.querySelector('.action-play')?.addEventListener('click', () => enqueueItem(item, true));
    card.querySelector('.action-queue')?.addEventListener('click', () => {
      enqueueItem(item, false);
      showToast(`Queued "${item.title}".`);
    });
    card.querySelector('.action-download')?.addEventListener('click', () => triggerDownload(item));
    card.querySelector('.action-fav')?.addEventListener('click', (e) => {
      toggleFavorite(item);
      e.currentTarget.textContent = isFavorite(item.id) ? '♥' : '♡';
    });
    card.querySelector('.action-playlist')?.addEventListener('click', () => addToPlaylist(item));
  });
}

function renderQueue() {
  el.queueCount.textContent = String(state.queue.length);
  if (state.queue.length === 0) {
    el.queueList.innerHTML = '<div class="empty-state">Your queue is empty.</div>';
    return;
  }
  el.queueList.innerHTML = state.queue
    .map((id, idx) => {
      const item = state.itemsById.get(id);
      if (!item) return '';
      return `
        <div class="queue-item ${idx === state.queueIndex ? 'active' : ''}" data-idx="${idx}">
          <div style="min-width:0;">
            <div class="player-title">${escapeHtml(item.title)}</div>
            <div class="player-creator">${escapeHtml(item.creator)}</div>
          </div>
          <button class="icon-btn remove-q" data-idx="${idx}" title="Remove">✕</button>
        </div>
      `;
    })
    .join('');

  el.queueList.querySelectorAll('.queue-item').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.classList.contains('remove-q')) return;
      const idx = Number(row.dataset.idx);
      state.queueIndex = idx;
      const item = state.itemsById.get(state.queue[idx]);
      if (item) playItem(item);
    });
  });

  el.queueList.querySelectorAll('.remove-q').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      state.queue.splice(idx, 1);
      if (state.queueIndex >= state.queue.length) state.queueIndex = state.queue.length - 1;
      renderQueue();
    });
  });
}

function renderLibrary() {
  const favItems = state.favorites.map((id) => state.itemsById.get(id)).filter(Boolean);
  const histItems = state.history.map((id) => state.itemsById.get(id)).filter(Boolean);
  el.favoritesCount.textContent = String(favItems.length);
  renderMediaCards(el.favoritesGrid, favItems, 'Tap ♡ on any song or video to save it here.');
  renderMediaCards(el.historyGrid, histItems, 'Items you play appear here.');

  el.playlistsContainer.innerHTML = state.playlists
    .map((pl) => {
      const tracks = pl.itemIds.map((id) => state.itemsById.get(id)).filter(Boolean);
      return `
        <div class="playlist-box" data-pl="${escapeHtml(pl.id)}">
          <div class="section-header">
            <strong>${escapeHtml(pl.name)}</strong>
            <span class="badge">${tracks.length} items</span>
          </div>
          <div class="muted small-note">${
            tracks.length ? tracks.slice(0, 3).map((t) => escapeHtml(t.title)).join(' • ') : 'Empty playlist'
          }</div>
          <div style="display:flex;gap:8px;margin-top:auto;">
            <button class="btn btn-primary btn-sm play-pl" ${tracks.length ? '' : 'disabled'}>Play All</button>
          </div>
        </div>
      `;
    })
    .join('');

  el.playlistsContainer.querySelectorAll('.play-pl').forEach((btn) => {
    btn.addEventListener('click', () => {
      const box = btn.closest('.playlist-box');
      const pl = state.playlists.find((p) => p.id === box?.dataset.pl);
      if (!pl || pl.itemIds.length === 0) return;
      state.queue = [...pl.itemIds];
      state.queueIndex = 0;
      const first = state.itemsById.get(state.queue[0]);
      if (first) playItem(first);
      showToast(`Playing "${pl.name}"`);
    });
  });
}

async function loadHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    el.workerStatus.textContent = data.ok ? 'Edge API Online' : 'Degraded';
  } catch {
    el.workerStatus.textContent = 'Offline';
  }
}

async function loadDiscover() {
  el.discoverAudioGrid.innerHTML = '<div class="empty-state">Loading open-license audio from Cloudflare Edge...</div>';
  el.discoverVideoGrid.innerHTML = '<div class="empty-state">Loading open-license videos from Cloudflare Edge...</div>';
  try {
    const res = await fetch('/api/discover');
    const data = await res.json();
    renderMediaCards(el.discoverAudioGrid, data.audio || [], 'No featured audio found right now.');
    renderMediaCards(el.discoverVideoGrid, data.video || [], 'No featured videos found right now.');
  } catch (err) {
    el.discoverAudioGrid.innerHTML = `<div class="empty-state">Unable to load feed: ${escapeHtml(err.message)}</div>`;
    el.discoverVideoGrid.innerHTML = '';
  }
}

async function runSearch(query, kind = 'all', source = 'all') {
  switchView('search');
  el.searchResultsGrid.innerHTML = '<div class="empty-state">Searching open-license archives...</div>';
  try {
    const params = new URLSearchParams({ q: query, kind, source });
    const res = await fetch(`/api/search?${params.toString()}`);
    const data = await res.json();
    el.sourceStatusBar.innerHTML = (data.sources || [])
      .map(
        (s) =>
          `<span class="badge ${s.ok ? 'badge-open' : ''}">${escapeHtml(s.source)}: ${s.count}${
            s.note ? ` (${escapeHtml(s.note)})` : ''
          }</span>`
      )
      .join('');
    renderMediaCards(el.searchResultsGrid, data.items || [], 'No matching open-license media found.');
  } catch (err) {
    el.searchResultsGrid.innerHTML = `<div class="empty-state">Search error: ${escapeHtml(err.message)}</div>`;
  }
}

async function runAnalyze(rawUrl) {
  switchView('search');
  el.analyzeUrlInput.value = rawUrl;
  el.analyzeResult.classList.remove('hidden');
  el.analyzeResult.innerHTML = '<div class="muted">Analyzing URL metadata, formats, and license terms...</div>';

  try {
    const res = await fetch(`/api/analyze?url=${encodeURIComponent(rawUrl)}`);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Analysis failed');
    }
    const { item, analysis } = data;
    registerItems([item]);

    el.analyzeResult.innerHTML = `
      <div class="section-header">
        <div>
          <span class="badge ${item.embedOnly ? 'badge-embed' : 'badge-open'}">${escapeHtml(analysis.detectedSource)} • ${escapeHtml(item.license.name)}</span>
          <h3 style="margin:8px 0 4px;">${escapeHtml(item.title)}</h3>
          <div class="muted">${escapeHtml(item.creator)}</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="ar-play-btn" class="btn btn-primary btn-sm">${item.embedOnly ? 'Open Official Embed' : 'Play Now'}</button>
          <button id="ar-copy-btn" class="btn btn-ghost btn-sm">Copy Attribution</button>
          ${
            item.license.downloadAllowed
              ? '<button id="ar-dl-btn" class="btn btn-ghost btn-sm">Download Best File</button>'
              : ''
          }
        </div>
      </div>
      <p style="margin:0;font-size:13.5px;color:#cbd5e1;">${escapeHtml(analysis.legalSummary)}</p>
      <div class="format-pills">
        ${item.formats
          .map(
            (f, i) => `
          <button class="btn btn-ghost btn-sm ar-fmt-btn" data-idx="${i}">
            ${escapeHtml(f.qualityLabel)}${f.sizeBytes ? ` (${formatBytes(f.sizeBytes)})` : ''}
          </button>
        `
          )
          .join('')}
      </div>
    `;

    document.getElementById('ar-play-btn')?.addEventListener('click', () => enqueueItem(item, true));
    document.getElementById('ar-copy-btn')?.addEventListener('click', () => copyAttribution(item));
    document.getElementById('ar-dl-btn')?.addEventListener('click', () => triggerDownload(item));
    el.analyzeResult.querySelectorAll('.ar-fmt-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fmt = item.formats[Number(btn.dataset.idx)];
        if (!fmt) return;
        if (item.license.downloadAllowed) {
          triggerDownload(item, fmt);
        } else {
          enqueueItem(item, true);
        }
      });
    });
  } catch (err) {
    el.analyzeResult.innerHTML = `<div style="color:var(--danger);">${escapeHtml(err.message)}</div>`;
  }
}

function drawVisualizer() {
  const canvas = el.visualizerCanvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const barCount = 48;
  const gap = 4;
  const barWidth = (w - gap * (barCount - 1)) / barCount;
  let dataArray = null;

  if (webAudioConnected && analyserNode) {
    dataArray = new Uint8Array(analyserNode.frequencyBinCount);
    analyserNode.getByteFrequencyData(dataArray);
  }

  const isPlaying = !el.audioPlayer.paused && !el.audioPlayer.ended;
  const t = performance.now() * 0.004;

  for (let i = 0; i < barCount; i += 1) {
    let ratio;
    if (dataArray && dataArray.some((v) => v > 0)) {
      ratio = dataArray[i] / 255;
    } else if (isPlaying) {
      ratio = 0.25 + 0.55 * Math.abs(Math.sin(t + i * 0.35) * Math.cos(t * 0.6 + i * 0.12));
    } else {
      ratio = 0.06;
    }
    const barH = Math.max(4, ratio * (h - 14));
    const x = i * (barWidth + gap);
    const y = h - barH;
    const grad = ctx.createLinearGradient(0, y, 0, h);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(1, '#818cf8');
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, barWidth, barH);
  }

  requestAnimationFrame(drawVisualizer);
}

function bindEvents() {
  el.navBtns.forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  el.globalSearchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = el.globalSearchInput.value.trim();
    if (!val) return;
    if (/^https?:\/\//i.test(val)) {
      runAnalyze(val);
    } else {
      runSearch(val, el.globalKindSelect.value, el.searchSourceFilter.value);
    }
  });

  document.querySelectorAll('#topic-chips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      el.globalSearchInput.value = chip.dataset.query;
      el.globalKindSelect.value = chip.dataset.kind;
      runSearch(chip.dataset.query, chip.dataset.kind, el.searchSourceFilter.value);
    });
  });

  el.refreshDiscoverBtn.addEventListener('click', loadDiscover);

  el.analyzeForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = el.analyzeUrlInput.value.trim();
    if (val) runAnalyze(val);
  });

  document.querySelectorAll('.sample-links .link-btn').forEach((btn) => {
    btn.addEventListener('click', () => runAnalyze(btn.dataset.sample));
  });

  el.searchSourceFilter.addEventListener('change', () => {
    const val = el.globalSearchInput.value.trim();
    if (val && !/^https?:\/\//i.test(val)) {
      runSearch(val, el.globalKindSelect.value, el.searchSourceFilter.value);
    }
  });

  // Audio player controls
  el.playPauseBtn.addEventListener('click', () => {
    if (el.audioPlayer.paused) {
      el.audioPlayer.play().catch(() => {});
    } else {
      el.audioPlayer.pause();
    }
  });

  el.audioPlayer.addEventListener('play', () => {
    el.playPauseBtn.textContent = '⏸';
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  });
  el.audioPlayer.addEventListener('pause', () => {
    el.playPauseBtn.textContent = '▶';
  });
  el.audioPlayer.addEventListener('ended', () => {
    if (state.loop) {
      el.audioPlayer.currentTime = 0;
      el.audioPlayer.play().catch(() => {});
    } else {
      playNext();
    }
  });
  el.audioPlayer.addEventListener('timeupdate', () => {
    const cur = el.audioPlayer.currentTime || 0;
    const dur = el.audioPlayer.duration || 0;
    el.timeCurrent.textContent = formatTime(cur);
    el.timeTotal.textContent = formatTime(dur);
    if (dur > 0) {
      el.seekBar.value = String((cur / dur) * 100);
    }
  });

  el.seekBar.addEventListener('input', () => {
    const dur = el.audioPlayer.duration || 0;
    if (dur > 0) {
      el.audioPlayer.currentTime = (Number(el.seekBar.value) / 100) * dur;
    }
  });

  el.volumeBar.addEventListener('input', () => {
    el.audioPlayer.volume = Number(el.volumeBar.value);
    el.muteBtn.textContent = el.audioPlayer.volume === 0 ? '🔇' : '🔊';
  });

  el.muteBtn.addEventListener('click', () => {
    el.audioPlayer.muted = !el.audioPlayer.muted;
    el.muteBtn.textContent = el.audioPlayer.muted ? '🔇' : '🔊';
  });

  el.prevBtn.addEventListener('click', playPrev);
  el.nextBtn.addEventListener('click', playNext);
  el.shuffleBtn.addEventListener('click', () => {
    state.shuffle = !state.shuffle;
    el.shuffleBtn.classList.toggle('active', state.shuffle);
  });
  el.loopBtn.addEventListener('click', () => {
    state.loop = !state.loop;
    el.loopBtn.classList.toggle('active', state.loop);
  });

  el.playerFavBtn.addEventListener('click', () => toggleFavorite(state.currentAudioItem));
  el.playerAttrBtn.addEventListener('click', () => copyAttribution(state.currentAudioItem));
  el.studioCopyAttrBtn.addEventListener('click', () => copyAttribution(state.currentAudioItem));
  el.playerDownloadBtn.addEventListener('click', () => triggerDownload(state.currentAudioItem));
  el.studioDownloadBtn.addEventListener('click', () => triggerDownload(state.currentAudioItem));
  el.theaterDownloadBtn.addEventListener('click', () => triggerDownload(state.currentVideoItem));

  el.audioSpeedSelect.addEventListener('change', () => {
    el.audioPlayer.playbackRate = Number(el.audioSpeedSelect.value);
  });
  el.videoSpeedSelect.addEventListener('change', () => {
    el.videoPlayer.playbackRate = Number(el.videoSpeedSelect.value);
  });

  el.pipBtn.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (el.videoPlayer.requestPictureInPicture) {
        await el.videoPlayer.requestPictureInPicture();
      }
    } catch {
      showToast('Picture-in-Picture requires a loaded native video.');
    }
  });

  // EQ sliders & presets
  el.eqSliders.forEach((slider) => {
    slider.addEventListener('input', () => {
      initWebAudioIfPossible();
      const idx = Number(slider.dataset.band);
      const val = Number(slider.value);
      state.eqGains[idx] = val;
      document.getElementById(`eq-val-${idx}`).textContent = `${val > 0 ? '+' : ''}${val} dB`;
      if (eqFilters[idx]) eqFilters[idx].gain.value = val;
    });
  });

  document.querySelectorAll('.eq-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      initWebAudioIfPossible();
      const gains = EQ_PRESETS[btn.dataset.preset] || EQ_PRESETS.flat;
      gains.forEach((g, idx) => {
        state.eqGains[idx] = g;
        el.eqSliders[idx].value = String(g);
        document.getElementById(`eq-val-${idx}`).textContent = `${g > 0 ? '+' : ''}${g} dB`;
        if (eqFilters[idx]) eqFilters[idx].gain.value = g;
      });
      showToast(`EQ preset: ${btn.textContent}`);
    });
  });

  // Queue drawer
  el.toggleQueueBtn.addEventListener('click', () => el.queueDrawer.classList.toggle('hidden'));
  el.closeQueueBtn.addEventListener('click', () => el.queueDrawer.classList.add('hidden'));
  el.clearQueueBtn.addEventListener('click', () => {
    state.queue = [];
    state.queueIndex = -1;
    renderQueue();
  });

  // Playlists & export/import
  el.createPlaylistForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = el.newPlaylistName.value.trim();
    if (!name) return;
    state.playlists.push({ id: `pl-${Date.now()}`, name, itemIds: [] });
    el.newPlaylistName.value = '';
    saveState();
    renderLibrary();
    showToast(`Created playlist "${name}".`);
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    state.history = [];
    saveState();
    renderLibrary();
  });

  el.exportLibraryBtn.addEventListener('click', () => {
    const data = localStorage.getItem(STORAGE_KEY) || '{}';
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'openwave-library.json';
    a.click();
    URL.revokeObjectURL(url);
  });

  el.importLibraryInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      JSON.parse(text);
      localStorage.setItem(STORAGE_KEY, text);
      loadState();
      renderLibrary();
      showToast('Library imported.');
    } catch {
      showToast('Invalid library JSON file.');
    }
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.code === 'Space' && state.currentAudioItem) {
      e.preventDefault();
      el.playPauseBtn.click();
    } else if (e.code === 'ArrowRight' && state.currentAudioItem) {
      el.audioPlayer.currentTime = Math.min(el.audioPlayer.duration || 0, el.audioPlayer.currentTime + 5);
    } else if (e.code === 'ArrowLeft' && state.currentAudioItem) {
      el.audioPlayer.currentTime = Math.max(0, el.audioPlayer.currentTime - 5);
    } else if (e.key.toLowerCase() === 'm') {
      el.muteBtn.click();
    }
  });
}

loadState();
bindEvents();
renderQueue();
renderLibrary();
loadHealth();
loadDiscover();
requestAnimationFrame(drawVisualizer);
