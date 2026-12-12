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
  settings: { autoplay: false, shuffle: false, resume: true, skipOpeningSilence: true, skipSilentSegments: true, detectCredits: true, autoSkipCredits: true },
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
let audioContext = null;
let audioAnalyser = null;
let audioSamples = null;
let audioScanFrame = 0;
let audioScanActive = false;
let audioScanLastSeek = 0;
let audioScanStart = 0;
let audioAudibleFrames = 0;
let audioAudibleStart = null;
let audioProbe = null;
let audioMuteGain = null;
let silenceProbe = null;
let silenceAnalyser = null;
let silenceSamples = null;
let silenceMuteGain = null;
let silenceContext = null;
let silenceScanFrame = 0;
let silenceScanActive = false;
let silenceSegmentStart = null;
let silenceLastProbeTime = 0;
const SILENT_SEGMENT_MIN_SECONDS = 30;
const SILENT_SEGMENT_RMS_MAX = 0.000008;
const SILENT_SEGMENT_PEAK_MAX = 0.00004;
let creditsCanvas = null;
let creditsContext = null;
let creditsLastSample = 0;
let creditsPreviousRows = null;
let creditsMotionStreak = 0;
let creditsDetectedFor = null;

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
  $('skip-silent-segments-setting').checked = state.settings.skipSilentSegments !== false;
  $('detect-credits-setting').checked = state.settings.detectCredits !== false;
  $('auto-skip-credits-setting').checked = !!state.settings.autoSkipCredits;
  $('auto-skip-credits-setting').disabled = state.settings.detectCredits === false;
  $('player-shuffle').classList.toggle('active', !!state.settings.shuffle);
  $('player-shuffle').style.color = state.settings.shuffle ? 'var(--bright)' : 'var(--muted)';
}

function showView(view) {
  if ($('player-view').classList.contains('active')) {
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
    const shouldResume = options.startFromBeginning !== true && state.settings.resume !== false && isInProgress(video);
    const resumeTarget = shouldResume ? video.position : 0;

    player.onloadedmetadata = () => {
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


function resetPlaybackDetection() {
  stopPlaybackDetection();
  audioScanActive = false;
  audioScanStart = 0;
  audioScanLastSeek = 0;
  audioAudibleFrames = 0;
  audioAudibleStart = null;
  stopSilentSegmentDetection();
  if (silenceProbe) {
    silenceProbe.pause();
    silenceProbe.removeAttribute('src');
    silenceProbe.load();
    silenceProbe.remove();
  }
  silenceProbe = null;
  silenceAnalyser = null;
  silenceSamples = null;
  silenceMuteGain = null;
  silenceContext = null;
  silenceSegmentStart = null;
  if (audioProbe) {
    audioProbe.pause();
    audioProbe.removeAttribute('src');
    audioProbe.load();
    audioProbe.remove();
  }
  audioProbe = null;
  audioAnalyser = null;
  audioMuteGain = null;
  audioSamples = null;
  creditsLastSample = 0;
  creditsPreviousRows = null;
  creditsMotionStreak = 0;
  creditsDetectedFor = null;
  $('credits-skip-button').hidden = true;
}

function setupAudioAnalyser() {
  if (audioAnalyser && audioProbe) return true;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return false;
    const player = $('video-player');
    audioProbe = document.createElement('video');
    audioProbe.preload = 'auto';
    audioProbe.playsInline = true;
    audioProbe.setAttribute('aria-hidden', 'true');
    audioProbe.tabIndex = -1;
    Object.assign(audioProbe.style, {
      position: 'fixed',
      width: '1px',
      height: '1px',
      left: '-10000px',
      top: '0',
      opacity: '0',
      pointerEvents: 'none'
    });
    // Keep the probe attached to the document: Chrome can throttle or
    // refuse playback from a detached media element.
    document.body.appendChild(audioProbe);
    audioProbe.playbackRate = 8;
    audioContext = audioContext || new AudioContextClass();
    const source = audioContext.createMediaElementSource(audioProbe);
    audioProbe.src = player.currentSrc || player.src;
    audioAnalyser = audioContext.createAnalyser();
    audioAnalyser.fftSize = 2048;
    audioAnalyser.smoothingTimeConstant = 0.05;
    audioSamples = new Float32Array(audioAnalyser.fftSize);
    audioMuteGain = audioContext.createGain();
    audioMuteGain.gain.value = 0;
    source.connect(audioAnalyser);
    audioAnalyser.connect(audioMuteGain);
    audioMuteGain.connect(audioContext.destination);
    // Keep the probe's Web Audio graph active while muting its output.
    return true;
  } catch (error) {
    console.warn('Opening-silence detection unavailable:', error);
    audioAnalyser = null;
    audioProbe = null;
    return false;
  }
}

async function startAudioDetection() {
  const player = $('video-player');
  if (state.settings.skipOpeningSilence === false || !audioScanActive) return;
  if (!setupAudioAnalyser()) { audioScanActive = false; return; }
  try {
    if (audioContext.state === 'suspended') await audioContext.resume();
    if (audioProbe.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise((resolve, reject) => {
        audioProbe.addEventListener('loadedmetadata', resolve, { once: true });
        audioProbe.addEventListener('error', reject, { once: true });
        audioProbe.load();
      });
    }
    audioProbe.currentTime = audioScanStart;
    await audioProbe.play();
  } catch (error) {
    console.warn('Opening audio scan could not start:', error);
    audioScanActive = false;
    return;
  }
  if (!audioScanFrame) audioScanFrame = requestAnimationFrame(monitorOpeningAudio);
}

function monitorOpeningAudio() {
  audioScanFrame = 0;
  const player = $('video-player');
  const probe = audioProbe;
  if (!audioScanActive || !probe || probe.paused || probe.ended || !audioAnalyser || !audioSamples) return;
  if (probe.currentTime - audioScanStart > 120) {
    audioScanActive = false;
    audioScanStart = -1;
    probe.pause();
    return;
  }

  audioAnalyser.getFloatTimeDomainData(audioSamples);
  let energy = 0;
  for (let i = 0; i < audioSamples.length; i++) energy += audioSamples[i] * audioSamples[i];
  const rms = Math.sqrt(energy / audioSamples.length);

  if (rms >= 0.002) {
    if (audioAudibleStart === null) {
      // Remember the first audible sample so confirmation frames don't leave
      // playback partway into the opening sound.
      audioAudibleStart = probe.currentTime;
    }
    audioAudibleFrames++;
    if (audioAudibleFrames >= 3) {
      audioScanActive = false;
      audioScanStart = -1;
      probe.pause();
      // One seek on the live player; it keeps playing at normal speed.
      player.currentTime = Math.max(0, audioAudibleStart - 0.12);
      return;
    }
  } else {
    audioAudibleFrames = 0;
    audioAudibleStart = null;
    // The separate probe scans ahead; never seek or alter the real player while scanning.
  }
  audioScanFrame = requestAnimationFrame(monitorOpeningAudio);
}

function stopSilentSegmentDetection() {
  if (silenceScanFrame) cancelAnimationFrame(silenceScanFrame);
  silenceScanFrame = 0;
  silenceScanActive = false;
  silenceSegmentStart = null;
  if (silenceProbe && !silenceProbe.paused) silenceProbe.pause();
}

async function startSilentSegmentDetection() {
  const player = $('video-player');
  if (state.settings.skipSilentSegments === false || !state.currentId || player.paused || !player.currentSrc) return;
  if (!silenceProbe) {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      silenceContext = new AudioContextClass();
      silenceProbe = document.createElement('video');
      silenceProbe.preload = 'auto';
      silenceProbe.playsInline = true;
      silenceProbe.playbackRate = 4;
      silenceProbe.muted = false;
      silenceProbe.setAttribute('aria-hidden', 'true');
      silenceProbe.tabIndex = -1;
      Object.assign(silenceProbe.style, { position: 'fixed', width: '1px', height: '1px', left: '-10000px', top: '0', opacity: '0', pointerEvents: 'none' });
      document.body.appendChild(silenceProbe);
      const source = silenceContext.createMediaElementSource(silenceProbe);
      silenceAnalyser = silenceContext.createAnalyser();
      silenceAnalyser.fftSize = 2048;
      silenceAnalyser.smoothingTimeConstant = 0;
      silenceSamples = new Float32Array(silenceAnalyser.fftSize);
      silenceMuteGain = silenceContext.createGain();
      silenceMuteGain.gain.value = 0;
      source.connect(silenceAnalyser);
      silenceAnalyser.connect(silenceMuteGain);
      silenceMuteGain.connect(silenceContext.destination);
      silenceProbe.src = player.currentSrc;
    } catch (error) {
      console.warn('Silent-segment detection unavailable:', error);
      stopSilentSegmentDetection();
      return;
    }
  }
  if (silenceScanActive) return;
  silenceScanActive = true;
  try {
    if (silenceContext.state === 'suspended') await silenceContext.resume();
    if (silenceProbe.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise((resolve, reject) => {
        silenceProbe.addEventListener('loadedmetadata', resolve, { once: true });
        silenceProbe.addEventListener('error', reject, { once: true });
        silenceProbe.load();
      });
    }
    if (player.paused || !silenceScanActive) return;
    silenceProbe.currentTime = Math.max(0, player.currentTime);
    silenceLastProbeTime = silenceProbe.currentTime;
    await silenceProbe.play();
    silenceScanFrame = requestAnimationFrame(monitorSilentSegmentAudio);
  } catch (error) {
    console.warn('Silent-segment scan could not start:', error);
    silenceScanActive = false;
  }
}

function monitorSilentSegmentAudio() {
  silenceScanFrame = 0;
  const player = $('video-player');
  const probe = silenceProbe;
  if (!silenceScanActive || !probe || probe.paused || probe.ended || !silenceAnalyser || !silenceSamples) return;
  silenceAnalyser.getFloatTimeDomainData(silenceSamples);
  let energy = 0;
  let peak = 0;
  for (let i = 0; i < silenceSamples.length; i++) {
    const sample = Math.abs(silenceSamples[i]);
    energy += sample * sample;
    if (sample > peak) peak = sample;
  }
  const rms = Math.sqrt(energy / silenceSamples.length);
  const now = probe.currentTime;
  const advanced = now > silenceLastProbeTime + 0.002;
  silenceLastProbeTime = now;
  const isDigitalSilence = advanced && rms <= SILENT_SEGMENT_RMS_MAX && peak <= SILENT_SEGMENT_PEAK_MAX;
  if (isDigitalSilence) {
    if (silenceSegmentStart === null) silenceSegmentStart = now;
    if (now - silenceSegmentStart >= SILENT_SEGMENT_MIN_SECONDS) {
      const skipTo = Math.min((Number.isFinite(player.duration) ? player.duration : now) - 0.1, now + 0.35);
      if (skipTo > player.currentTime + 1) {
        player.currentTime = skipTo;
        setStatus('Skipped ' + SILENT_SEGMENT_MIN_SECONDS + '+ seconds of digital silence');
      }
      silenceSegmentStart = null;
    }
  } else {
    silenceSegmentStart = null;
  }
  silenceScanFrame = requestAnimationFrame(monitorSilentSegmentAudio);
}

function stopPlaybackDetection() {
  stopSilentSegmentDetection();
  if (audioScanFrame) cancelAnimationFrame(audioScanFrame);
  audioScanFrame = 0;
  if (audioProbe && !audioProbe.paused) audioProbe.pause();
}

function startPlaybackDetection() {
  if (state.settings.skipSilentSegments !== false) void startSilentSegmentDetection();
  if (state.settings.skipOpeningSilence !== false && audioScanStart === 0 && $('video-player').currentTime <= 2) {
    audioScanActive = true;
    audioScanStart = $('video-player').currentTime;
    void startAudioDetection();
  }
  if (state.settings.detectCredits !== false) {
    creditsLastSample = 0;
    creditsPreviousRows = null;
    creditsMotionStreak = 0;
  }
  if (!window.__xcpCreditsTimer) {
    window.__xcpCreditsTimer = window.setInterval(detectCreditsFrame, 1200);
  }
}

function analyzeCreditsFrame() {
  const player = $('video-player');
  if (!Number.isFinite(player.duration) || player.duration < 90) return false;
  const remaining = player.duration - player.currentTime;
  if (player.currentTime < player.duration * 0.62 || remaining < 5) return false;

  if (!creditsCanvas) {
    creditsCanvas = document.createElement('canvas');
    creditsCanvas.width = 320;
    creditsCanvas.height = 180;
    creditsContext = creditsCanvas.getContext('2d', { willReadFrequently: true });
  }
  try {
    creditsContext.drawImage(player, 0, 0, creditsCanvas.width, creditsCanvas.height);
    const pixels = creditsContext.getImageData(0, 0, creditsCanvas.width, creditsCanvas.height).data;
    const rows = new Float32Array(creditsCanvas.height);
    let dark = 0;
    let bright = 0;
    const total = creditsCanvas.width * creditsCanvas.height;
    for (let y = 0; y < creditsCanvas.height; y++) {
      let rowBright = 0;
      for (let x = 0; x < creditsCanvas.width; x++) {
        const i = (y * creditsCanvas.width + x) * 4;
        const luminance = (pixels[i] * 0.2126 + pixels[i + 1] * 0.7152 + pixels[i + 2] * 0.0722);
        if (luminance < 45) dark++;
        if (luminance > 185) {
          bright++;
          rowBright++;
        }
      }
      rows[y] = rowBright / creditsCanvas.width;
    }
    const darkRatio = dark / total;
    const brightRatio = bright / total;
    if (darkRatio < 0.48 || brightRatio < 0.002 || brightRatio > 0.14) {
      creditsPreviousRows = rows;
      return false;
    }
    if (!creditsPreviousRows) {
      creditsPreviousRows = rows;
      return false;
    }

    let best = 0;
    for (let shift = -7; shift <= 7; shift++) {
      if (shift === 0) continue;
      let dot = 0, a = 0, b = 0;
      for (let y = 8; y < rows.length - 8; y++) {
        const prior = creditsPreviousRows[y];
        const current = rows[y + shift] || 0;
        dot += prior * current;
        a += prior * prior;
        b += current * current;
      }
      const score = a && b ? dot / Math.sqrt(a * b) : 0;
      if (score > best) best = score;
    }
    creditsPreviousRows = rows;
    return best > 0.76;
  } catch {
    return false;
  }
}

function detectCreditsFrame() {
  const player = $('video-player');
  if (!player || player.paused || player.ended || state.settings.detectCredits === false || !state.currentId) return;
  if (!Number.isFinite(player.duration) || player.currentTime < player.duration * 0.62) return;
  const now = performance.now();
  if (now - creditsLastSample < 1000) return;
  creditsLastSample = now;

  if (analyzeCreditsFrame()) creditsMotionStreak++;
  else creditsMotionStreak = Math.max(0, creditsMotionStreak - 1);

  if (creditsMotionStreak >= 4 && creditsDetectedFor !== state.currentId) {
    creditsDetectedFor = state.currentId;
    $('credits-skip-button').hidden = false;
    $('credits-skip-button').textContent = 'Skip credits';
    if (state.settings.autoSkipCredits) skipDetectedCredits();
  }
}

function skipDetectedCredits() {
  const player = $('video-player');
  if (!player || !Number.isFinite(player.duration)) return;
  player.currentTime = Math.max(0, player.duration - 1.25);
  $('credits-skip-button').hidden = true;
  creditsDetectedFor = state.currentId;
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
  $('playback-notice').addEventListener('click', () => {
    $('playback-notice').hidden = true;
    player.play().catch(() => {});
  });

  player.addEventListener('play', () => {
    $('playback-notice').hidden = true;
    startPlaybackDetection();
  });

  player.addEventListener('pause', () => {
    stopPlaybackDetection();
    void savePosition();
  });

  $('credits-skip-button').addEventListener('click', () => skipDetectedCredits());

  player.addEventListener('timeupdate', () => {
    if (!state.currentId || player.currentTime <= 0) return;
    const now = Date.now();
    if (now - lastPositionSaveMs >= 3000) {
      lastPositionSaveMs = now;
      void savePosition();
    }
  });

  player.addEventListener('seeked', () => void savePosition());
  player.addEventListener('ended', () => void handleVideoEnded());

  document.addEventListener('keydown', e => {
    if (!$('player-view').classList.contains('active')) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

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
