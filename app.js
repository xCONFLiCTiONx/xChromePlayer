const DB_NAME = 'xChromePlayer';
const DB_VERSION = 1;
const CHECKPOINT_KEY = 'xChromePlayer.lastCheckpoint';
const THUMBNAIL_VERSION = 2;
const THUMBNAIL_TARGET_SECONDS = 60;
const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'ogv', 'ogg', 'mov', 'mkv',
  'avi', 'wmv', '3gp', 'mpeg', 'mpg', 'ts', 'm2ts'
]);

const state = {
  videos: [],
  recent: [],
  settings: {
    autoplay: false,
    shuffle: false,
    resume: true,
    skipOpeningSilence: true,
    detectIntro: true,
    autoSkipIntro: true,
    skipSilentSegments: true,
    detectCredits: true,
    autoSkipCredits: true
  },
  directoryHandle: null,
  currentId: null,
  queue: [],
  queueIndex: -1,
  filter: 'all',
  currentView: 'home',
  search: '',
  objectUrl: null,
  scanBusy: false
};

const $ = id => document.getElementById(id);
let db;
let lastPositionSaveMs = 0;
let thumbRunId = 0;
let creditsCanvas = null;
let creditsContext = null;
let creditsLastSample = 0;
let creditsDetectedFor = null;
let creditsDetector = typeof window.xcpCreditsDetector !== 'undefined'
  ? window.xcpCreditsDetector.createCreditsDetector()
  : null;
let creditsCountdownTimer = 0;
let creditsCancelledForSession = false;

let introRange = null;
let introScanStarted = false;
let introSkippedForSession = false;
let introCancelledForSession = false;
let introCountdownTimer = 0;
const introFingerprintCache = new Map();

let playbackSessionId = 0;
let videoEndedHandledForSession = 0;
let activeScanAbortController = null;
let currentMediaFile = null;
let currentAudioIndex = null;
const audioIndexCache = new Map();
let openingSilenceHandled = false;
let checkedSilenceRanges = [];
let midSilenceScanBusy = false;
let liveAudioCtx = null;
let liveAudioSource = null;
let liveAnalyser = null;
let liveAudioBuf = null;
let liveSilenceTicks = 0;
let lastLiveCheckTime = -1;
let toastAutoHideTimer = 0;
let skipToastHandlers = { primary: null, secondary: null };

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const d = request.result;
      if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('videos')) d.createObjectStore('videos', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function store(name, mode = 'readonly') {
  return db.transaction(name, mode).objectStore(name);
}

function getRecord(name, key) {
  return new Promise((resolve, reject) => {
    const r = store(name).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function getAll(name) {
  return new Promise((resolve, reject) => {
    const r = store(name).getAll();
    r.onsuccess = () => resolve(r.result || []);
    r.onerror = () => reject(r.error);
  });
}

function putRecord(name, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function deleteAll(name) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    tx.objectStore(name).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h
    ? h + ':' + String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0')
    : m + ':' + String(r).padStart(2, '0');
}

function formatSize(bytes) {
  if (!bytes) return 'Local video';
  const gb = bytes / 1073741824;
  return gb >= 1 ? gb.toFixed(1) + ' GB' : Math.round(bytes / 1048576) + ' MB';
}

function safeText(value) {
  return String(value || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function extension(name) {
  return name.includes('.') ? name.split('.').pop().toLowerCase() : '';
}

function videoId(path, file) {
  return path + '|' + file.name + '|' + file.size + '|' + file.lastModified;
}

function isInProgress(video) {
  if (!video || !Number.isFinite(video.position) || video.position <= 5) return false;
  if (!Number.isFinite(video.duration) || video.duration <= 0) return true;
  const finishMargin = Math.min(20, video.duration * 0.1);
  return video.position < video.duration - finishMargin;
}

function getResumeCandidate() {
  return [...state.videos]
    .filter(v => v.lastPlayed && isInProgress(v))
    .sort((a, b) => b.lastPlayed - a.lastPlayed)[0] || null;
}

function writeCheckpoint(video) {
  if (!video) return;
  try {
    localStorage.setItem(CHECKPOINT_KEY, JSON.stringify({
      id: video.id,
      position: video.position || 0,
      duration: video.duration || 0,
      lastPlayed: video.lastPlayed || Date.now(),
      savedAt: Date.now()
    }));
  } catch {}
}

async function mergeCheckpoint() {
  try {
    const raw = localStorage.getItem(CHECKPOINT_KEY);
    if (!raw) return;
    const cp = JSON.parse(raw);
    if (!cp || !cp.id) return;
    const video = state.videos.find(v => v.id === cp.id);
    if (!video) return;
    if ((cp.lastPlayed || 0) >= (video.lastPlayed || 0)) {
      video.position = Number.isFinite(cp.position) ? cp.position : video.position;
      if (Number.isFinite(cp.duration) && cp.duration > 0) video.duration = cp.duration;
      if (Number.isFinite(cp.lastPlayed) && cp.lastPlayed > 0) video.lastPlayed = cp.lastPlayed;
      await putRecord('videos', video);
    }
  } catch {}
}

function setConnectedIndicator(connected) {
  const dot = document.querySelector('.status-dot');
  if (dot) dot.classList.toggle('connected', !!connected);
}

async function ensurePlayerWindow() {
  try {
    if (typeof chrome === 'undefined' || !chrome.windows || !chrome.tabs) return true;
    const appUrl = chrome.runtime.getURL('app.html');
    const currentTab = await chrome.tabs.getCurrent();
    const windows = await chrome.windows.getAll({ populate: true });

    for (const win of windows) {
      const otherTab = (win.tabs || []).find(t => t.url === appUrl && (!currentTab || t.id !== currentTab.id));
      if (otherTab) {
        const updateInfo = { focused: true };
        if (win.state !== 'maximized' && win.state !== 'fullscreen') {
          updateInfo.state = 'maximized';
        }
        await chrome.windows.update(win.id, updateInfo);
        await chrome.tabs.update(otherTab.id, { active: true });
        window.close();
        return false;
      }
    }

    const currentWin = await chrome.windows.getCurrent();
    if (currentWin && (currentWin.type === 'popup' || currentWin.type === 'app') && currentWin.state === 'normal') {
      await chrome.windows.update(currentWin.id, { state: 'maximized', focused: true });
    }
  } catch (error) {
    console.warn('Window maximize check skipped:', error);
  }
  return true;
}

async function chooseFolder() {
  if (!window.showDirectoryPicker) {
    setStatus('Folder access is not available in this version of Chrome.');
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ id: 'xChromePlayerMedia', mode: 'read' });
    state.directoryHandle = handle;
    await putRecord('settings', { key: 'directoryHandle', value: handle });
    await scanLibrary();
  } catch (error) {
    if (error.name !== 'AbortError') setStatus('Could not open folder: ' + error.message);
  }
}

async function reconnectOrChooseFolder() {
  if (state.directoryHandle) {
    const granted = await hasFolderPermission(state.directoryHandle, true);
    if (granted) {
      await scanLibrary();
      return;
    }
  }
  await chooseFolder();
}

async function hasFolderPermission(handle, request = false) {
  if (!handle) return false;
  try {
    let permission = await handle.queryPermission({ mode: 'read' });
    if (permission === 'granted') return true;
    if (request) permission = await handle.requestPermission({ mode: 'read' });
    return permission === 'granted';
  } catch {
    return false;
  }
}

async function scanLibrary() {
  if (!state.directoryHandle || state.scanBusy) return;
  const granted = await hasFolderPermission(state.directoryHandle, true);
  if (!granted) {
    setConnectedIndicator(false);
    $('folder-status').textContent = 'Permission needed';
    $('video-count').textContent = 'Click to reconnect folder';
    setStatus('Folder permission is required to scan.');
    return;
  }

  state.scanBusy = true;
  setStatus('Scanning your media folder…');
  $('folder-status').textContent = 'Scanning folder';
  try {
    const oldById = new Map(state.videos.map(v => [v.id, v]));
    const saved = await getAll('videos');
    for (const v of saved) oldById.set(v.id, v);

    const found = [];
    async function walk(dir, relative = '') {
      for await (const [name, entry] of dir.entries()) {
        if (entry.kind === 'directory') {
          await walk(entry, relative ? relative + '/' + name : name);
        } else if (VIDEO_EXTENSIONS.has(extension(name))) {
          const file = await entry.getFile();
          const path = relative ? relative + '/' + name : name;
          const id = videoId(path, file);
          const previous = oldById.get(id) || {};
          found.push({
            id,
            name,
            path,
            size: file.size,
            lastModified: file.lastModified,
            handle: entry,
            duration: previous.duration || 0,
            position: previous.position || 0,
            lastPlayed: previous.lastPlayed || 0,
            thumbnail: previous.thumbnail || '',
            thumbVersion: previous.thumbVersion || 0
          });
        }
      }
    }

    await walk(state.directoryHandle);
    found.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
    await deleteAll('videos');
    for (const video of found) await putRecord('videos', video);
    state.videos = found;
    await mergeCheckpoint();

    setConnectedIndicator(true);
    $('folder-status').textContent = state.directoryHandle.name;
    $('video-count').textContent = found.length + ' video' + (found.length === 1 ? '' : 's');
    $('settings-folder').textContent = state.directoryHandle.name;
    $('settings-scan').textContent = found.length + ' videos found';
    setStatus('Library ready · ' + found.length + ' videos');
    renderAll();
    void generateMissingThumbnails(found);
  } catch (error) {
    setConnectedIndicator(false);
    setStatus('Folder scan failed: ' + error.message);
    $('folder-status').textContent = 'Folder needs permission';
  } finally {
    state.scanBusy = false;
  }
}

function pickThumbnailTimes(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return [THUMBNAIL_TARGET_SECONDS, 5];
  const maxSafe = Math.max(0.5, duration - 1.5);
  const raw = duration > THUMBNAIL_TARGET_SECONDS + 5
    ? [
        THUMBNAIL_TARGET_SECONDS,
        Math.min(maxSafe, THUMBNAIL_TARGET_SECONDS * 2),
        Math.min(maxSafe, Math.max(THUMBNAIL_TARGET_SECONDS * 2.5, duration * 0.15))
      ]
    : [
        Math.min(maxSafe, Math.max(0.5, duration * 0.25)),
        Math.min(maxSafe, Math.max(0.5, duration * 0.5))
      ];
  const unique = [];
  for (const t of raw) {
    const clamped = Math.max(0.2, Math.min(maxSafe, t));
    if (!unique.some(existing => Math.abs(existing - clamped) < 1)) {
      unique.push(clamped);
    }
  }
  return unique.length ? unique : [Math.min(0.5, maxSafe)];
}

function measureFrameBrightness(ctx, width, height) {
  const data = ctx.getImageData(0, 0, width, height).data;
  let totalLuma = 0;
  let brightPixels = 0;
  let samples = 0;
  const step = 16;
  for (let y = 8; y < height; y += step) {
    for (let x = 8; x < width; x += step) {
      const idx = (y * width + x) * 4;
      const luma = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      totalLuma += luma;
      if (luma > 28) brightPixels++;
      samples++;
    }
  }
  if (!samples) return { avgLuma: 0, isDark: true };
  const avgLuma = totalLuma / samples;
  const isDark = avgLuma < 14 && brightPixels < samples * 0.05;
  return { avgLuma, isDark };
}

function updateVideoCardThumbnail(video) {
  if (!video) return;
  document.querySelectorAll('[data-video]').forEach(el => {
    if (el.dataset.video !== video.id) return;
    const poster = el.querySelector('.poster');
    if (!poster) return;
    if (video.thumbnail) {
      let img = poster.querySelector('img');
      if (img) {
        img.src = video.thumbnail;
      } else {
        const placeholder = poster.querySelector('.poster-placeholder');
        img = document.createElement('img');
        img.loading = 'lazy';
        img.alt = '';
        img.src = video.thumbnail;
        if (placeholder) placeholder.replaceWith(img);
        else poster.prepend(img);
      }
    }
    if (video.duration > 0) {
      let dur = poster.querySelector('.duration');
      if (!dur) {
        dur = document.createElement('span');
        dur.className = 'duration';
        poster.appendChild(dur);
      }
      dur.textContent = formatDuration(video.duration);
    }
  });
  document.querySelectorAll('[data-queue]').forEach(el => {
    if (el.dataset.queue !== video.id || !video.thumbnail) return;
    const thumb = el.querySelector('.queue-thumb');
    if (!thumb) return;
    let img = thumb.querySelector('img');
    if (!img) {
      thumb.textContent = '';
      img = document.createElement('img');
      img.alt = '';
      thumb.appendChild(img);
    }
    img.src = video.thumbnail;
  });
}

async function generateMissingThumbnails(videos) {
  const runId = ++thumbRunId;
  const pending = videos.filter(v => !v.thumbnail || v.thumbVersion !== THUMBNAIL_VERSION);
  if (!pending.length) return;

  let completed = 0;
  for (const video of pending) {
    if (runId !== thumbRunId) return;
    try {
      const file = await video.handle.getFile();
      const result = await createThumbnail(file);
      if (runId !== thumbRunId) return;
      if (result.duration > 0 && (!video.duration || video.duration <= 0)) {
        video.duration = result.duration;
      }
      if (result.thumbnail) {
        video.thumbnail = result.thumbnail;
        video.thumbVersion = THUMBNAIL_VERSION;
        await putRecord('videos', video);
        updateVideoCardThumbnail(video);
      }
    } catch {}
    completed++;
    if (runId !== thumbRunId) return;
    setStatus('Updating thumbnails… (' + completed + '/' + pending.length + ')');
    const player = $('video-player');
    const delay = player && !player.paused ? 350 : 120;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  if (runId === thumbRunId) {
    setStatus('Library ready · ' + state.videos.length + ' videos');
  }
}

async function refreshThumbnails() {
  if (!state.videos.length) return;
  const granted = await hasFolderPermission(state.directoryHandle, true);
  if (!granted) {
    setStatus('Folder permission is required to refresh thumbnails.');
    return;
  }
  for (const video of state.videos) {
    video.thumbnail = '';
    video.thumbVersion = 0;
    await putRecord('videos', video);
  }
  renderAll();
  void generateMissingThumbnails(state.videos);
}

function createThumbnail(file) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    v.src = url;

    let done = false;
    let candidates = [];
    let attempt = 0;
    let bestDataUrl = '';
    let bestLuma = -1;
    let detectedDuration = 0;

    const finish = thumbnail => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
      resolve({ thumbnail, duration: detectedDuration });
    };

    const timer = setTimeout(() => finish(bestDataUrl), 12000);

    const seekNext = () => {
      if (done) return;
      if (attempt >= candidates.length) {
        finish(bestDataUrl);
        return;
      }
      try {
        v.currentTime = candidates[attempt++];
      } catch {
        finish(bestDataUrl);
      }
    };

    v.onloadedmetadata = () => {
      if (Number.isFinite(v.duration) && v.duration > 0) {
        detectedDuration = v.duration;
      }
      candidates = pickThumbnailTimes(detectedDuration);
      seekNext();
    };

    v.onseeked = () => {
      if (done) return;
      try {
        const c = document.createElement('canvas');
        c.width = 320;
        c.height = 180;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(v, 0, 0, 320, 180);
        const { avgLuma, isDark } = measureFrameBrightness(ctx, 320, 180);
        const dataUrl = c.toDataURL('image/jpeg', 0.68);
        if (avgLuma > bestLuma) {
          bestLuma = avgLuma;
          bestDataUrl = dataUrl;
        }
        if (!isDark || attempt >= candidates.length) {
          finish(bestDataUrl);
        } else {
          seekNext();
        }
      } catch {
        finish(bestDataUrl);
      }
    };

    v.onerror = () => {
      finish(bestDataUrl);
    };
  });
}

function setStatus(message) {
  $('footer-status').textContent = message;
}

function filteredVideos() {
  let list = [...state.videos];
  if (state.search) list = list.filter(v => (v.name + ' ' + v.path).toLowerCase().includes(state.search));
  if (state.filter === 'unwatched') list = list.filter(v => !v.lastPlayed);
  if (state.filter === 'watched') list = list.filter(v => v.lastPlayed);
  return list;
}

function card(video) {
  const poster = video.thumbnail
    ? '<img loading="lazy" src="' + video.thumbnail + '" alt="">'
    : '<div class="poster-placeholder">▶</div>';
  const duration = video.duration ? '<span class="duration">' + formatDuration(video.duration) + '</span>' : '';
  const inProg = isInProgress(video);
  const progressPct = inProg && video.duration > 0
    ? Math.max(2, Math.min(98, Math.round((video.position / video.duration) * 100)))
    : 0;
  const progressBar = progressPct
    ? '<div class="poster-progress"><span style="width:' + progressPct + '%"></span></div>'
    : '';
  const meta = inProg
    ? 'Resume at ' + formatDuration(video.position)
    : video.lastPlayed
      ? 'Played ' + new Date(video.lastPlayed).toLocaleDateString()
      : formatSize(video.size);
  return (
    '<article class="video-card" data-video="' + safeText(video.id) + '">' +
      '<div class="poster">' + poster + duration + '<div class="poster-play">▶</div>' + progressBar + '</div>' +
      '<h3 title="' + safeText(video.name) + '">' + safeText(video.name) + '</h3>' +
      '<p>' + safeText(meta) + '</p>' +
    '</article>'
  );
}

function fillGrid(id, list, emptyId) {
  $(id).innerHTML = list.map(card).join('');
  if (emptyId) $(emptyId).hidden = list.length > 0;
}

function renderAll() {
  const recent = [...state.videos].filter(v => v.lastPlayed).sort((a, b) => b.lastPlayed - a.lastPlayed);
  state.recent = recent;

  const continueList = recent.filter(isInProgress).slice(0, 6);
  $('continue-section').hidden = continueList.length === 0;
  fillGrid('continue-grid', continueList);

  const featured =
    continueList[0] ||
    recent[0] ||
    state.videos.slice().sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))[0];

  if (featured) {
    $('hero-title').textContent = featured.name;
    const resumeInfo = isInProgress(featured)
      ? 'Resume at ' + formatDuration(featured.position) + ' · ' + formatSize(featured.size)
      : 'Ready when you are · ' + formatSize(featured.size);
    $('hero-description').textContent = resumeInfo;
    $('hero-action').textContent = isInProgress(featured) ? '▶  Continue watching' : '▶  Play video';
    $('hero-action').dataset.playId = featured.id;
  } else {
    $('hero-title').textContent = 'Your next favorite watch is waiting.';
    $('hero-description').textContent = 'Connect your video folder to build your personal library.';
    $('hero-action').textContent = 'Choose a folder';
    delete $('hero-action').dataset.playId;
  }

  const home = state.videos
    .slice()
    .sort((a, b) => b.lastModified - a.lastModified)
    .filter(v => !state.search || (v.name + ' ' + v.path).toLowerCase().includes(state.search))
    .slice(0, 12);
  fillGrid('home-grid', home, 'home-empty');

  const library = filteredVideos();
  fillGrid('library-grid', library, 'library-empty');
  $('library-subtitle').textContent = state.videos.length + ' videos in your collection';

  fillGrid(
    'recent-grid',
    recent.filter(v => !state.search || (v.name + ' ' + v.path).toLowerCase().includes(state.search)),
    'recent-empty'
  );

  $('autoplay-setting').checked = !!state.settings.autoplay;
  $('shuffle-setting').checked = !!state.settings.shuffle;
  $('resume-setting').checked = state.settings.resume !== false;
  $('skip-opening-silence-setting').checked = state.settings.skipOpeningSilence !== false;
  $('detect-intro-setting').checked = state.settings.detectIntro !== false;
  $('auto-skip-intro-setting').checked = state.settings.autoSkipIntro !== false;
  $('auto-skip-intro-setting').disabled = state.settings.detectIntro === false;
  $('skip-silent-segments-setting').checked = state.settings.skipSilentSegments !== false;
  $('detect-credits-setting').checked = state.settings.detectCredits !== false;
  $('auto-skip-credits-setting').checked = state.settings.autoSkipCredits !== false;
  $('auto-skip-credits-setting').disabled = state.settings.detectCredits === false;
  $('player-shuffle').classList.toggle('active', !!state.settings.shuffle);
  $('player-shuffle').style.color = state.settings.shuffle ? 'var(--bright)' : 'var(--muted)';
}

function showView(view) {
  if ($('player-view').classList.contains('active')) {
    clearCreditsCountdown();
    clearIntroCountdown();
    hideSkipToast();
    void savePosition();
    const player = $('video-player');
    if (player && !player.paused) player.pause();
  }
  state.currentView = view;
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('active', el.id === 'view-' + view));
  $('player-view').classList.remove('active');
  document.querySelectorAll('[data-view]').forEach(el => {
    el.classList.toggle('active', el.dataset.view === view && el.classList.contains('nav-item'));
  });
  $('page-heading').textContent = ({
    home: 'Home',
    library: 'Your library',
    recent: 'Recently played',
    settings: 'Settings'
  })[view] || 'Home';
  renderAll();
}

function shuffled(items, currentId) {
  const list = items.filter(v => v.id !== currentId);
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  const current = items.find(v => v.id === currentId);
  return current ? [current, ...list] : list;
}

function makeQueue(startId) {
  const all = [...state.videos];
  if (state.settings.shuffle) {
    state.queue = shuffled(all, startId);
  } else {
    all.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
    const index = all.findIndex(v => v.id === startId);
    state.queue = index < 0 ? all : [...all.slice(index), ...all.slice(0, index)];
  }
  state.queueIndex = 0;
}

function updateMediaSession(video) {
  if (!('mediaSession' in navigator) || !video) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: video.name,
      artist: 'xChromePlayer',
      album: state.directoryHandle ? state.directoryHandle.name : 'Local Media',
      artwork: video.thumbnail ? [{ src: video.thumbnail, sizes: '320x180', type: 'image/jpeg' }] : []
    });
    navigator.mediaSession.setActionHandler('nexttrack', () => void playNext());
    navigator.mediaSession.setActionHandler('previoustrack', () => void playPrevious());
  } catch {}
}

async function playVideo(id, options = {}) {
  const video = state.videos.find(v => v.id === id);
  if (!video) return;

  if (state.currentId && state.currentId !== id) {
    await savePosition();
  }

  if (!options.fromQueue) {
    makeQueue(id);
  } else {
    const index = state.queue.findIndex(v => v.id === id);
    if (index >= 0) state.queueIndex = index;
  }

  const permission = await hasFolderPermission(state.directoryHandle, true);
  if (!permission) {
    setConnectedIndicator(false);
    showNotice('Folder access is needed. Choose your media folder again.');
    return;
  }
  setConnectedIndicator(true);

  state.currentId = id;
  lastPositionSaveMs = 0;

  try {
    const file = await video.handle.getFile();
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = URL.createObjectURL(file);

    const player = $('video-player');
    resetPlaybackDetection();
    const sessionId = playbackSessionId;
    currentMediaFile = file;
    const shouldResume = options.startFromBeginning !== true && state.settings.resume !== false && isInProgress(video);
    const resumeTarget = shouldResume ? video.position : 0;

    player.onloadedmetadata = () => {
      if (sessionId !== playbackSessionId) return;
      if (Number.isFinite(player.duration) && player.duration > 0) {
        video.duration = player.duration;
      }
      if (resumeTarget > 0 && (!Number.isFinite(player.duration) || resumeTarget < player.duration - 2)) {
        try {
          player.currentTime = resumeTarget;
        } catch {}
      }
      void putRecord('videos', video);
      writeCheckpoint(video);
      if (resumeTarget <= 2 && state.settings.skipOpeningSilence !== false && !openingSilenceHandled) {
        void runOpeningSilenceCheck(sessionId, video, file, player.duration);
      }
      if (state.settings.detectIntro !== false && !introScanStarted) {
        void runIntroDetectionCheck(sessionId, video, file, player.duration);
      }
      if (options.autoplay !== false) {
        player.play().catch(() => {
          showNotice('Press Play to begin. Chrome is waiting for a playback interaction.');
        });
      }
    };

    player.src = state.objectUrl;
    player.load();

    $('player-title').textContent = video.name;
    $('player-meta').textContent = formatSize(video.size) + ' · ' + video.path;
    $('playback-notice').hidden = true;
    document.querySelectorAll('.view').forEach(el => el.classList.remove('active'));
    $('player-view').classList.add('active');
    $('page-heading').textContent = 'Now playing';

    video.lastPlayed = Date.now();
    await putRecord('videos', video);
    writeCheckpoint(video);
    updateMediaSession(video);
    renderQueue();
    renderAll();
  } catch (error) {
    showNotice('Unable to play this file: ' + error.message);
  }
}


function clearCreditsCountdown() {
  if (creditsCountdownTimer) {
    clearInterval(creditsCountdownTimer);
    creditsCountdownTimer = 0;
  }
}

function clearIntroCountdown() {
  if (introCountdownTimer) {
    clearInterval(introCountdownTimer);
    introCountdownTimer = 0;
  }
}

function hideSkipToast() {
  if (toastAutoHideTimer) {
    clearTimeout(toastAutoHideTimer);
    toastAutoHideTimer = 0;
  }
  skipToastHandlers = { primary: null, secondary: null };
  const toast = $('skip-toast');
  if (toast) toast.hidden = true;
}

function showSkipToast({ text, primaryLabel, onPrimary, secondaryLabel, onSecondary, autoHideMs = 0 }) {
  hideSkipToast();
  const toast = $('skip-toast');
  const textEl = $('skip-toast-text');
  const primaryEl = $('skip-toast-primary');
  const secondaryEl = $('skip-toast-secondary');
  if (!toast || !textEl || !primaryEl || !secondaryEl) return;

  textEl.textContent = text;
  if (primaryLabel) {
    primaryEl.textContent = primaryLabel;
    primaryEl.hidden = false;
    skipToastHandlers.primary = onPrimary || null;
  } else {
    primaryEl.hidden = true;
  }

  if (secondaryLabel) {
    secondaryEl.textContent = secondaryLabel;
    secondaryEl.hidden = false;
    skipToastHandlers.secondary = onSecondary || null;
  } else {
    secondaryEl.hidden = true;
  }

  toast.hidden = false;
  if (autoHideMs > 0) {
    toastAutoHideTimer = window.setTimeout(() => hideSkipToast(), autoHideMs);
  }
}

function resetPlaybackDetection() {
  playbackSessionId++;
  if (activeScanAbortController) {
    activeScanAbortController.abort();
  }
  activeScanAbortController = new AbortController();
  clearCreditsCountdown();
  clearIntroCountdown();
  hideSkipToast();
  creditsLastSample = 0;
  creditsDetectedFor = null;
  creditsCancelledForSession = false;
  if (creditsDetector) creditsDetector.reset();
  introRange = null;
  introScanStarted = false;
  introSkippedForSession = false;
  introCancelledForSession = false;
  currentMediaFile = null;
  currentAudioIndex = null;
  openingSilenceHandled = false;
  checkedSilenceRanges = [];
  midSilenceScanBusy = false;
  liveSilenceTicks = 0;
  lastLiveCheckTime = -1;
  $('intro-skip-button').hidden = true;
  $('credits-skip-button').hidden = true;
}

function ensureLiveAudioAnalyser() {
  if (liveAnalyser && liveAudioCtx) return true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;
    const player = $('video-player');
    if (!player) return false;
    liveAudioCtx = liveAudioCtx || new AudioCtx();
    if (!liveAudioSource) {
      liveAudioSource = liveAudioCtx.createMediaElementSource(player);
      liveAnalyser = liveAudioCtx.createAnalyser();
      liveAnalyser.fftSize = 2048;
      liveAnalyser.smoothingTimeConstant = 0;
      liveAudioBuf = new Float32Array(liveAnalyser.fftSize);
      liveAudioSource.connect(liveAnalyser);
      liveAnalyser.connect(liveAudioCtx.destination);
    }
    return true;
  } catch (error) {
    console.warn('Live audio analyser unavailable:', error);
    return false;
  }
}

async function getOrParseAudioIndex(video, file, signal) {
  if (currentAudioIndex) return currentAudioIndex;
  if (video && audioIndexCache.has(video.id)) {
    currentAudioIndex = audioIndexCache.get(video.id);
    return currentAudioIndex;
  }
  if (!window.xcpAudioScanner || !file) return null;
  const idx = await window.xcpAudioScanner.parseMediaAudioIndex(file, signal);
  if (video && idx) {
    if (audioIndexCache.size > 40) {
      const oldest = audioIndexCache.keys().next().value;
      audioIndexCache.delete(oldest);
    }
    audioIndexCache.set(video.id, idx);
  }
  currentAudioIndex = idx;
  return idx;
}

function isTimeInCheckedRanges(t) {
  for (let i = 0; i < checkedSilenceRanges.length; i++) {
    const [start, end] = checkedSilenceRanges[i];
    if (t >= start - 0.5 && t <= end + 0.5) return true;
  }
  return false;
}

async function runOpeningSilenceCheck(sessionId, video, file, duration) {
  if (!window.xcpAudioScanner || state.settings.skipOpeningSilence === false || openingSilenceHandled) return;
  const signal = activeScanAbortController ? activeScanAbortController.signal : null;
  const player = $('video-player');
  if (!player) return;

  try {
    const index = await getOrParseAudioIndex(video, file, signal);
    if (sessionId !== playbackSessionId) return;

    let res = index
      ? await window.xcpAudioScanner.scanOpeningSilence(file, index, duration, signal)
      : { shouldSkip: false, reason: 'unsupported-container' };

    if (
      sessionId === playbackSessionId &&
      !res.shouldSkip &&
      (res.reason === 'unsupported-container' || res.reason === 'decoder-unavailable') &&
      !player.paused &&
      state.objectUrl
    ) {
      res = await window.xcpAudioScanner.fallbackProbeSilence(
        state.objectUrl, 0, 120, 'opening', duration, signal
      );
    }

    if (sessionId !== playbackSessionId) return;
    openingSilenceHandled = true;
    if (!res || !res.shouldSkip) return;
    if (player.currentTime > 3 || player.currentTime >= res.skipTo - 1) return;

    checkedSilenceRanges.push([0, res.silenceEnd]);
    player.currentTime = res.skipTo;
    lastLiveCheckTime = res.skipTo;
    liveSilenceTicks = 0;

    const label = formatDuration(Math.max(1, Math.round(res.silenceDuration))) || (Math.round(res.silenceDuration) + 's');
    setStatus('Skipped ' + label + ' silent intro');
    showSkipToast({
      text: 'Skipped ' + label + ' silent intro',
      primaryLabel: 'Undo',
      onPrimary: () => {
        if (sessionId !== playbackSessionId) return;
        player.currentTime = 0;
        lastLiveCheckTime = 0;
        liveSilenceTicks = 0;
        hideSkipToast();
      },
      autoHideMs: 7000
    });
  } catch (err) {
    if (err && err.name !== 'AbortError') {
      console.warn('Opening silence scan skipped:', err);
    }
  }
}

async function triggerMidSilenceCheck(sessionId, triggerTime) {
  if (!window.xcpAudioScanner || !currentMediaFile || midSilenceScanBusy) return;
  const player = $('video-player');
  const video = state.videos.find(v => v.id === state.currentId);
  const signal = activeScanAbortController ? activeScanAbortController.signal : null;
  if (!player || !video) return;

  midSilenceScanBusy = true;
  try {
    const duration = player.duration;
    const index = await getOrParseAudioIndex(video, currentMediaFile, signal);
    if (sessionId !== playbackSessionId) return;

    let res = index
      ? await window.xcpAudioScanner.scanMidSilence(currentMediaFile, index, triggerTime, duration, signal)
      : { shouldSkip: false, reason: 'unsupported-container' };

    if (
      sessionId === playbackSessionId &&
      !res.shouldSkip &&
      (res.reason === 'unsupported-container' || res.reason === 'decoder-unavailable') &&
      state.objectUrl
    ) {
      res = await window.xcpAudioScanner.fallbackProbeSilence(
        state.objectUrl, triggerTime, 180, 'mid', duration, signal
      );
    }

    if (sessionId !== playbackSessionId) return;

    if (Number.isFinite(res.silenceStart) && Number.isFinite(res.silenceEnd) && res.silenceEnd > res.silenceStart) {
      checkedSilenceRanges.push([res.silenceStart, res.silenceEnd]);
    } else if (res.reason === 'not-digital-silence' || res.reason === 'quiet-scene-audio') {
      checkedSilenceRanges.push([Math.max(0, triggerTime - 1), triggerTime + 10]);
    }

    if (!res.shouldSkip) return;
    if (player.paused || player.ended) return;
    if (player.currentTime < res.silenceStart - 1 || player.currentTime >= res.skipTo - 1) return;

    const beforeSkip = player.currentTime;
    player.currentTime = res.skipTo;
    lastLiveCheckTime = res.skipTo;
    liveSilenceTicks = 0;

    const label = formatDuration(Math.max(1, Math.round(res.silenceDuration))) || (Math.round(res.silenceDuration) + 's');
    setStatus('Skipped ' + label + ' silent segment');
    showSkipToast({
      text: 'Skipped ' + label + ' silent segment',
      primaryLabel: 'Undo',
      onPrimary: () => {
        if (sessionId !== playbackSessionId) return;
        player.currentTime = beforeSkip;
        lastLiveCheckTime = beforeSkip;
        liveSilenceTicks = 0;
        hideSkipToast();
      },
      autoHideMs: 7000
    });
  } catch (err) {
    if (err && err.name !== 'AbortError') {
      console.warn('Mid-video silence scan skipped:', err);
    }
  } finally {
    midSilenceScanBusy = false;
  }
}

function monitorLiveSilence() {
  if (state.settings.skipSilentSegments === false || midSilenceScanBusy || !currentMediaFile) return;
  const player = $('video-player');
  if (!player || player.paused || player.ended || player.seeking || player.readyState < 3) {
    liveSilenceTicks = 0;
    return;
  }
  if (player.muted || player.volume < 0.05) {
    liveSilenceTicks = 0;
    return;
  }
  if (!liveAudioCtx || liveAudioCtx.state !== 'running' || !liveAnalyser || !liveAudioBuf) {
    liveSilenceTicks = 0;
    return;
  }
  const nowTime = player.currentTime;
  if (!Number.isFinite(player.duration) || nowTime <= 3 || nowTime >= player.duration - 15) {
    liveSilenceTicks = 0;
    lastLiveCheckTime = nowTime;
    return;
  }
  if (lastLiveCheckTime >= 0 && nowTime - lastLiveCheckTime < 0.05) {
    return;
  }
  lastLiveCheckTime = nowTime;

  if (isTimeInCheckedRanges(nowTime)) {
    liveSilenceTicks = 0;
    return;
  }

  liveAnalyser.getFloatTimeDomainData(liveAudioBuf);
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < liveAudioBuf.length; i++) {
    const v = liveAudioBuf[i];
    sumSq += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSq / liveAudioBuf.length);
  const rmsMax = window.xcpAudioScanner ? window.xcpAudioScanner.MID_SILENCE_RMS_MAX : 0.00018;
  const peakMax = window.xcpAudioScanner ? window.xcpAudioScanner.MID_SILENCE_PEAK_MAX : 0.0006;

  if (rms <= rmsMax && peak <= peakMax) {
    liveSilenceTicks++;
    if (liveSilenceTicks >= 10) {
      liveSilenceTicks = 0;
      void triggerMidSilenceCheck(playbackSessionId, nowTime);
    }
  } else {
    liveSilenceTicks = 0;
  }
}

function startPlaybackDetection() {
  ensureLiveAudioAnalyser();
  if (liveAudioCtx && liveAudioCtx.state === 'suspended') {
    liveAudioCtx.resume().catch(() => {});
  }
  const player = $('video-player');
  const video = state.videos.find(v => v.id === state.currentId);
  if (
    player &&
    video &&
    currentMediaFile &&
    !openingSilenceHandled &&
    player.currentTime <= 3 &&
    state.settings.skipOpeningSilence !== false
  ) {
    void runOpeningSilenceCheck(playbackSessionId, video, currentMediaFile, player.duration);
  }
  if (!window.__xcpDetectionTimer) {
    window.__xcpDetectionTimer = window.setInterval(() => {
      monitorLiveSilence();
      monitorDetectedIntro();
      detectCreditsFrame();
    }, 250);
  }
}

async function getOrScanIntroFingerprint(video, file, duration, signal) {
  if (!video || !file || !window.xcpAudioScanner) return null;
  if (introFingerprintCache.has(video.id)) {
    return introFingerprintCache.get(video.id);
  }
  const index = (video.id === state.currentId && currentAudioIndex)
    ? currentAudioIndex
    : await window.xcpAudioScanner.parseMediaAudioIndex(file, signal);
  if (!index) return null;
  const maxSec = Number.isFinite(duration) && duration > 0
    ? Math.min(window.xcpAudioScanner.INTRO_MAX_SCAN_SEC, duration * 0.45)
    : window.xcpAudioScanner.INTRO_MAX_SCAN_SEC;
  const frames = await window.xcpAudioScanner.scanIntroFingerprint(file, index, maxSec, signal);
  if (frames && frames.length) {
    if (introFingerprintCache.size > 16) {
      const oldestKey = introFingerprintCache.keys().next().value;
      introFingerprintCache.delete(oldestKey);
    }
    introFingerprintCache.set(video.id, frames);
  }
  return frames;
}

async function runIntroDetectionCheck(sessionId, video, file, duration) {
  if (
    !window.xcpIntroDetector ||
    !window.xcpAudioScanner ||
    state.settings.detectIntro === false ||
    introScanStarted
  ) {
    return;
  }
  introScanStarted = true;

  // Use cached intro range if already detected for this episode
  if (
    video &&
    Number.isFinite(video.introStart) &&
    Number.isFinite(video.introEnd) &&
    video.introEnd - video.introStart >= 15
  ) {
    introRange = { start: video.introStart, end: video.introEnd };
    return;
  }

  const siblings = window.xcpIntroDetector.findSiblingEpisodes(video, state.videos, 2);
  if (!siblings.length) return;

  const signal = activeScanAbortController ? activeScanAbortController.signal : null;
  try {
    const currentFrames = await getOrScanIntroFingerprint(video, file, duration, signal);
    if (sessionId !== playbackSessionId || !currentFrames || !currentFrames.length) return;

    for (const sibling of siblings) {
      if (sessionId !== playbackSessionId || (signal && signal.aborted)) return;
      if (!sibling.handle) continue;
      let sibFile;
      try {
        sibFile = await sibling.handle.getFile();
      } catch {
        continue;
      }
      const sibFrames = await getOrScanIntroFingerprint(sibling, sibFile, sibling.duration, signal);
      if (sessionId !== playbackSessionId || !sibFrames || !sibFrames.length) continue;

      const match = window.xcpIntroDetector.findSharedIntro(currentFrames, sibFrames);
      if (match && match.found) {
        introRange = { start: match.introStart, end: match.introEnd };
        video.introStart = match.introStart;
        video.introEnd = match.introEnd;
        void putRecord('videos', video);

        if (!Number.isFinite(sibling.introStart) || !Number.isFinite(sibling.introEnd)) {
          sibling.introStart = match.siblingStart;
          sibling.introEnd = match.siblingEnd;
          void putRecord('videos', sibling);
        }
        return;
      }
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
  }
}

function startIntroCountdown() {
  const sessionId = playbackSessionId;
  clearIntroCountdown();
  let secondsLeft = 3;

  const update = () => {
    if (sessionId !== playbackSessionId) {
      clearIntroCountdown();
      return;
    }
    showSkipToast({
      text: 'Intro detected · Skipping in ' + secondsLeft + 's',
      primaryLabel: 'Skip intro',
      onPrimary: () => skipDetectedIntro(),
      secondaryLabel: 'Watch intro',
      onSecondary: () => {
        clearIntroCountdown();
        introCancelledForSession = true;
        hideSkipToast();
        $('intro-skip-button').hidden = false;
      }
    });
  };

  update();
  introCountdownTimer = window.setInterval(() => {
    const player = $('video-player');
    if (sessionId !== playbackSessionId || !player || player.paused || player.ended) {
      clearIntroCountdown();
      return;
    }
    secondsLeft -= 1;
    if (secondsLeft <= 0) {
      clearIntroCountdown();
      skipDetectedIntro();
      return;
    }
    update();
  }, 1000);
}

function skipDetectedIntro() {
  const player = $('video-player');
  clearIntroCountdown();
  hideSkipToast();
  $('intro-skip-button').hidden = true;
  if (!player || !introRange) return;
  introSkippedForSession = true;
  player.currentTime = Math.min(
    Number.isFinite(player.duration) ? Math.max(0, player.duration - 1) : introRange.end,
    introRange.end
  );
  showSkipToast({
    text: 'Skipped intro',
    autoHideMs: 2500
  });
}

function monitorDetectedIntro() {
  const player = $('video-player');
  if (
    !player ||
    player.paused ||
    player.ended ||
    player.seeking ||
    state.settings.detectIntro === false ||
    !introRange
  ) {
    return;
  }

  const t = player.currentTime;
  const inIntro = t >= Math.max(0, introRange.start - 0.5) && t < introRange.end - 1.5;

  if (!inIntro) {
    if (!$('intro-skip-button').hidden) $('intro-skip-button').hidden = true;
    if (introCountdownTimer) {
      clearIntroCountdown();
      hideSkipToast();
    }
    return;
  }

  if (introSkippedForSession) return;

  if (state.settings.autoSkipIntro !== false && !introCancelledForSession) {
    if (!introCountdownTimer) {
      startIntroCountdown();
    }
  } else if ($('intro-skip-button').hidden) {
    $('intro-skip-button').hidden = false;
  }
}

function hasNextQueueItem() {
  const hasNextInQueue = state.queueIndex >= 0 && state.queueIndex + 1 < state.queue.length;
  const canShuffleNext = !!(state.settings.shuffle && state.videos.length > 1);
  return hasNextInQueue || canShuffleNext;
}

function startCreditsCountdown(mode) {
  const sessionId = playbackSessionId;
  clearCreditsCountdown();
  const label = mode === 'cards' ? 'End credits detected' : 'Rolling credits detected';
  const hasNext = hasNextQueueItem();
  let secondsLeft = 4;

  const update = () => {
    if (sessionId !== playbackSessionId) {
      clearCreditsCountdown();
      return;
    }
    const actionLabel = hasNext ? 'Next video in ' + secondsLeft + 's' : 'Skipping in ' + secondsLeft + 's';
    showSkipToast({
      text: label + ' · ' + actionLabel,
      primaryLabel: 'Skip now',
      onPrimary: () => skipDetectedCredits(),
      secondaryLabel: 'Keep watching',
      onSecondary: () => {
        clearCreditsCountdown();
        creditsCancelledForSession = true;
        hideSkipToast();
        $('credits-skip-button').hidden = false;
        $('credits-skip-button').textContent = 'Skip credits';
      }
    });
  };

  update();
  creditsCountdownTimer = window.setInterval(() => {
    const player = $('video-player');
    if (sessionId !== playbackSessionId || !player || player.paused || player.ended) {
      clearCreditsCountdown();
      return;
    }
    secondsLeft -= 1;
    if (secondsLeft <= 0) {
      clearCreditsCountdown();
      skipDetectedCredits();
      return;
    }
    update();
  }, 1000);
}

function detectCreditsFrame() {
  const player = $('video-player');
  if (
    !player ||
    player.paused ||
    player.ended ||
    player.seeking ||
    player.readyState < 2 ||
    state.settings.detectCredits === false ||
    !state.currentId ||
    creditsDetectedFor === state.currentId ||
    creditsCancelledForSession ||
    !creditsDetector ||
    !window.xcpCreditsDetector
  ) {
    return;
  }
  if (!Number.isFinite(player.duration) || player.duration < 120) return;
  const remaining = player.duration - player.currentTime;
  if (player.currentTime < player.duration * 0.78 || remaining < 4) return;

  const now = performance.now();
  if (now - creditsLastSample < 450) return;
  creditsLastSample = now;

  if (!creditsCanvas) {
    creditsCanvas = document.createElement('canvas');
    creditsCanvas.width = window.xcpCreditsDetector.FRAME_WIDTH;
    creditsCanvas.height = window.xcpCreditsDetector.FRAME_HEIGHT;
    creditsContext = creditsCanvas.getContext('2d', { willReadFrequently: true });
  }

  try {
    creditsContext.drawImage(player, 0, 0, creditsCanvas.width, creditsCanvas.height);
    const pixels = creditsContext.getImageData(0, 0, creditsCanvas.width, creditsCanvas.height).data;
    const luma = window.xcpCreditsDetector.rgbaToLuma(pixels, creditsCanvas.width, creditsCanvas.height);
    const result = creditsDetector.processFrame(luma, player.currentTime, player.duration);
    if (result && result.detected) {
      creditsDetectedFor = state.currentId;
      if (state.settings.autoSkipCredits !== false) {
        startCreditsCountdown(result.mode);
      } else {
        $('credits-skip-button').hidden = false;
        $('credits-skip-button').textContent = 'Skip credits';
      }
    }
  } catch {}
}

function skipDetectedCredits() {
  const player = $('video-player');
  clearCreditsCountdown();
  hideSkipToast();
  $('credits-skip-button').hidden = true;
  if (!player || !Number.isFinite(player.duration)) return;
  creditsDetectedFor = state.currentId;
  if (hasNextQueueItem()) {
    void handleVideoEnded();
  } else {
    player.currentTime = Math.max(0, player.duration - 0.5);
  }
}

function showNotice(message) {
  $('playback-notice').textContent = message;
  $('playback-notice').hidden = false;
}

function renderQueue() {
  const upcoming = state.queue.slice(state.queueIndex + 1, state.queueIndex + 9);
  $('queue-list').innerHTML =
    upcoming
      .map(
        v =>
          '<div class="queue-item" data-queue="' + safeText(v.id) + '">' +
            '<div class="queue-thumb">' + (v.thumbnail ? '<img src="' + v.thumbnail + '" alt="">' : '▶') + '</div>' +
            '<div><strong>' + safeText(v.name) + '</strong><small>' + formatSize(v.size) + '</small></div>' +
          '</div>'
      )
      .join('') || '<p class="muted">You are all caught up.</p>';
}

async function playNext() {
  if (!state.videos.length) return;
  if (!state.queue.length && state.currentId) {
    makeQueue(state.currentId);
  }

  const nextIndex = state.queueIndex + 1;
  if (nextIndex < state.queue.length) {
    state.queueIndex = nextIndex;
    await playVideo(state.queue[nextIndex].id, { fromQueue: true, startFromBeginning: true });
    return;
  }

  if (state.settings.shuffle && state.videos.length > 1) {
    const others = state.videos.filter(v => v.id !== state.currentId);
    const nextFirst = others[Math.floor(Math.random() * others.length)];
    state.queue = shuffled(state.videos, nextFirst.id);
    state.queueIndex = 0;
    await playVideo(state.queue[0].id, { fromQueue: true, startFromBeginning: true });
  }
}

async function playPrevious() {
  const player = $('video-player');
  if (player && player.currentTime > 4) {
    player.currentTime = 0;
    return;
  }
  if (state.queueIndex > 0) {
    state.queueIndex -= 1;
    await playVideo(state.queue[state.queueIndex].id, { fromQueue: true });
  }
}

async function savePosition(overridePosition = null) {
  const video = state.videos.find(v => v.id === state.currentId);
  const player = $('video-player');
  if (!video || !player || !player.src) return;
  const pos = overridePosition !== null ? overridePosition : player.currentTime;
  if (!Number.isFinite(pos)) return;
  video.position = pos;
  if (Number.isFinite(player.duration) && player.duration > 0) {
    video.duration = player.duration;
  }
  video.lastPlayed = Date.now();
  writeCheckpoint(video);
  try {
    await putRecord('videos', video);
  } catch {}
}

async function handleVideoEnded() {
  if (videoEndedHandledForSession === playbackSessionId) return;
  videoEndedHandledForSession = playbackSessionId;
  clearCreditsCountdown();
  clearIntroCountdown();
  hideSkipToast();
  await savePosition(0);
  await playNext();
}

async function setSetting(key, value) {
  state.settings[key] = value;
  await putRecord('settings', { key: 'preferences', value: state.settings });
  if (key === 'shuffle' && state.currentId) {
    makeQueue(state.currentId);
    renderQueue();
  }
  if (key === 'detectIntro' && value === false) {
    clearIntroCountdown();
    hideSkipToast();
    $('intro-skip-button').hidden = true;
  }
  if (key === 'autoSkipIntro' && value === false && introCountdownTimer) {
    clearIntroCountdown();
    hideSkipToast();
    if (introRange && !introSkippedForSession) {
      $('intro-skip-button').hidden = false;
    }
  }
  if (key === 'detectCredits' && value === false) {
    clearCreditsCountdown();
    hideSkipToast();
    $('credits-skip-button').hidden = true;
    if (creditsDetector) creditsDetector.reset();
  }
  if (key === 'autoSkipCredits' && value === false && creditsCountdownTimer) {
    clearCreditsCountdown();
    hideSkipToast();
    if (creditsDetectedFor === state.currentId) {
      $('credits-skip-button').hidden = false;
      $('credits-skip-button').textContent = 'Skip credits';
    }
  }
  if (key === 'skipSilentSegments' && value === false) {
    liveSilenceTicks = 0;
  }
  renderAll();
}

function startupAutoplay() {
  if (!state.settings.autoplay || !state.videos.length) return;
  let candidate = null;

  if (state.settings.resume !== false) {
    candidate = getResumeCandidate();
  }

  if (!candidate) {
    if (state.settings.shuffle) {
      candidate = state.videos[Math.floor(Math.random() * state.videos.length)];
    } else {
      candidate = state.videos
        .slice()
        .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))[0];
    }
  }

  if (candidate) {
    void playVideo(candidate.id, { autoplay: true });
  }
}

async function restore() {
  const shouldContinue = await ensurePlayerWindow();
  if (!shouldContinue) return false;

  db = await openDatabase();
  const pref = await getRecord('settings', 'preferences');
  if (pref && pref.value) state.settings = { ...state.settings, ...pref.value };

  const dir = await getRecord('settings', 'directoryHandle');
  let hasPermission = false;
  if (dir && dir.value) {
    state.directoryHandle = dir.value;
    hasPermission = await hasFolderPermission(state.directoryHandle, false);
    if (hasPermission) {
      await scanLibrary();
    } else {
      setConnectedIndicator(false);
      $('folder-status').textContent = 'Permission needed';
      $('video-count').textContent = 'Click to reconnect folder';
      $('settings-folder').textContent = state.directoryHandle.name + ' (permission needed)';
      setStatus('Click folder status to reconnect your media folder');
    }
  } else {
    setConnectedIndicator(false);
  }

  if (!state.videos.length) {
    state.videos = await getAll('videos');
    await mergeCheckpoint();
  }
  renderAll();

  if (state.directoryHandle && hasPermission) {
    startupAutoplay();
  }
  return true;
}

function closePlayerContextMenu() {
  const menu = $('player-context-menu');
  if (menu) menu.hidden = true;
}

function togglePlayerPiP() {
  const player = $('video-player');
  if (!player || !player.src || !player.videoWidth || !player.videoHeight) {
    setStatus('Play a video before opening Picture-in-Picture.');
    return;
  }

  if (document.pictureInPictureElement === player) {
    document.exitPictureInPicture().catch(error => {
      setStatus('Could not close Picture-in-Picture: ' + error.message);
    });
    return;
  }

  if (!document.pictureInPictureEnabled || typeof player.requestPictureInPicture !== 'function') {
    setStatus('Picture-in-Picture is not available for this video.');
    return;
  }

  // Keep this call directly inside the menu click handler so Chrome receives
  // the user's activation required by requestPictureInPicture().
  player.requestPictureInPicture().then(() => {
    setStatus('Picture-in-Picture is active.');
  }).catch(error => {
    setStatus('Could not open Picture-in-Picture: ' + (error.message || error.name));
  });
}

function installPlayerContextMenu() {
  const player = $('video-player');
  if (!player) return;

  const menu = document.createElement('div');
  menu.id = 'player-context-menu';
  menu.className = 'player-context-menu';
  menu.hidden = true;
  menu.innerHTML = '<button type="button" role="menuitem">Toggle Picture-in-Picture</button>';
  document.body.appendChild(menu);

  player.addEventListener('contextmenu', event => {
    if (!player.src) return;
    event.preventDefault();
    event.stopPropagation();

    const width = 224;
    const height = 48;
    menu.style.left = Math.max(8, Math.min(event.clientX, window.innerWidth - width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(event.clientY, window.innerHeight - height - 8)) + 'px';
    menu.hidden = false;
  });

  menu.querySelector('button').addEventListener('click', () => {
    closePlayerContextMenu();
    togglePlayerPiP();
  });

  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target)) closePlayerContextMenu();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closePlayerContextMenu();
  });
  player.addEventListener('leavepictureinpicture', () => {
    setStatus('Picture-in-Picture closed.');
  });
}

function wireEvents() {
  document.querySelectorAll('[data-view]').forEach(el => {
    el.addEventListener('click', () => showView(el.dataset.view));
  });
  ['choose-folder', 'choose-folder-top', 'empty-choose', 'library-choose', 'change-folder'].forEach(id => {
    $(id).addEventListener('click', () => void chooseFolder());
  });
  const statusBox = document.querySelector('.library-status');
  if (statusBox) {
    statusBox.addEventListener('click', () => void reconnectOrChooseFolder());
  }
  $('hero-action').addEventListener('click', () => {
    const id = $('hero-action').dataset.playId;
    if (id) void playVideo(id);
    else void chooseFolder();
  });
  $('rescan-button').addEventListener('click', () => void scanLibrary());
  $('settings-rescan').addEventListener('click', () => void scanLibrary());
  $('refresh-thumbs').addEventListener('click', () => void refreshThumbnails());
  $('autoplay-setting').addEventListener('change', e => void setSetting('autoplay', e.target.checked));
  $('shuffle-setting').addEventListener('change', e => void setSetting('shuffle', e.target.checked));
  $('resume-setting').addEventListener('change', e => void setSetting('resume', e.target.checked));
  $('skip-opening-silence-setting').addEventListener('change', e => void setSetting('skipOpeningSilence', e.target.checked));
  $('detect-intro-setting').addEventListener('change', e => void setSetting('detectIntro', e.target.checked));
  $('auto-skip-intro-setting').addEventListener('change', e => void setSetting('autoSkipIntro', e.target.checked));
  $('skip-silent-segments-setting').addEventListener('change', e => void setSetting('skipSilentSegments', e.target.checked));
  $('detect-credits-setting').addEventListener('change', e => void setSetting('detectCredits', e.target.checked));
  $('auto-skip-credits-setting').addEventListener('change', e => void setSetting('autoSkipCredits', e.target.checked));
  $('search-input').addEventListener('input', e => {
    state.search = e.target.value.trim().toLowerCase();
    renderAll();
  });
  document.querySelectorAll('.filter-pill').forEach(el => {
    el.addEventListener('click', () => {
      state.filter = el.dataset.filter;
      document.querySelectorAll('.filter-pill').forEach(p => p.classList.toggle('active', p === el));
      renderAll();
    });
  });

  document.body.addEventListener('click', e => {
    const cardEl = e.target.closest('[data-video]');
    if (cardEl) void playVideo(cardEl.dataset.video);
    const queueEl = e.target.closest('[data-queue]');
    if (queueEl) void playVideo(queueEl.dataset.queue, { fromQueue: true });
  });

  $('back-from-player').addEventListener('click', () => showView('library'));
  $('player-next').addEventListener('click', () => void playNext());
  $('player-shuffle').addEventListener('click', () => void setSetting('shuffle', !state.settings.shuffle));

  const player = $('video-player');
  installPlayerContextMenu();
  $('playback-notice').addEventListener('click', () => {
    $('playback-notice').hidden = true;
    player.play().catch(() => {});
  });

  player.addEventListener('play', () => {
    $('playback-notice').hidden = true;
    startPlaybackDetection();
  });

  player.addEventListener('pause', () => {
    if (introCountdownTimer) {
      clearIntroCountdown();
      hideSkipToast();
      if (!introCancelledForSession && introRange) {
        $('intro-skip-button').hidden = false;
      }
    }
    if (creditsCountdownTimer) {
      clearCreditsCountdown();
      hideSkipToast();
      if (!creditsCancelledForSession && creditsDetectedFor === state.currentId) {
        $('credits-skip-button').hidden = false;
        $('credits-skip-button').textContent = 'Skip credits';
      }
    }
    void savePosition();
  });

  $('intro-skip-button').addEventListener('click', () => skipDetectedIntro());
  $('credits-skip-button').addEventListener('click', () => skipDetectedCredits());
  $('skip-toast-primary').addEventListener('click', () => {
    if (typeof skipToastHandlers.primary === 'function') skipToastHandlers.primary();
  });
  $('skip-toast-secondary').addEventListener('click', () => {
    if (typeof skipToastHandlers.secondary === 'function') skipToastHandlers.secondary();
  });

  player.addEventListener('timeupdate', () => {
    if (!state.currentId || player.currentTime <= 0) return;
    const now = Date.now();
    if (now - lastPositionSaveMs >= 3000) {
      lastPositionSaveMs = now;
      void savePosition();
    }
  });

  player.addEventListener('seeked', () => {
    if (creditsDetector) creditsDetector.reset();
    liveSilenceTicks = 0;
    lastLiveCheckTime = player.currentTime;
    if (creditsCountdownTimer && Number.isFinite(player.duration) && player.currentTime < player.duration * 0.80) {
      clearCreditsCountdown();
      hideSkipToast();
      creditsDetectedFor = null;
      $('credits-skip-button').hidden = true;
    }
    void savePosition();
  });
  player.addEventListener('ended', () => void handleVideoEnded());

  document.addEventListener('keydown', e => {
    if (!$('player-view').classList.contains('active')) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (e.key === 'Escape' && $('skip-toast') && !$('skip-toast').hidden) {
      e.preventDefault();
      if (typeof skipToastHandlers.secondary === 'function') skipToastHandlers.secondary();
      else hideSkipToast();
      return;
    }

    const key = e.key.toLowerCase();
    if (key === 'k' || (e.code === 'Space' && document.activeElement !== player)) {
      e.preventDefault();
      if (player.paused) player.play().catch(() => {});
      else player.pause();
    } else if (key === 'f') {
      e.preventDefault();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else player.requestFullscreen().catch(() => {});
    } else if (key === 'm') {
      e.preventDefault();
      player.muted = !player.muted;
    } else if (key === 'n') {
      e.preventDefault();
      void playNext();
    } else if (e.key === 'ArrowRight' && document.activeElement !== player) {
      e.preventDefault();
      player.currentTime = Math.min(player.duration || player.currentTime + 5, player.currentTime + 5);
    } else if (e.key === 'ArrowLeft' && document.activeElement !== player) {
      e.preventDefault();
      player.currentTime = Math.max(0, player.currentTime - 5);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void savePosition();
  });

  const handleExit = () => {
    void savePosition();
    if (state.objectUrl) {
      URL.revokeObjectURL(state.objectUrl);
      state.objectUrl = null;
    }
  };
  window.addEventListener('pagehide', handleExit);
  window.addEventListener('beforeunload', handleExit);
}

(async () => {
  try {
    const active = await restore();
    if (active) wireEvents();
  } catch (error) {
    console.error(error);
    setStatus('Startup error: ' + error.message);
  }
})();
