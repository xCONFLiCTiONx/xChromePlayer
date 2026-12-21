(function (root) {
  'use strict';

  const DEFAULT_FRAME_SEC = 0.5;
  const DEFAULT_MIN_INTRO_SEC = 15;
  const DEFAULT_MAX_INTRO_SEC = 150;
  const DEFAULT_SIM_THRESHOLD = 0.84;
  const MAX_GAP_FRAMES = 3; // allow up to 1.5s brief dip (e.g. voiceover or FX)

  // Extract a normalized series key from a video path/title to group TV episodes
  function getSeriesKey(video) {
    if (!video) return null;
    const rawPath = String(video.path || video.name || video.title || '').replace(/\\/g, '/');
    const parts = rawPath.split('/').filter(Boolean);
    const fileName = parts[parts.length - 1] || '';
    const stem = fileName.replace(/\.[^.]+$/, '');

    // Match common episode patterns: S01E02, 1x02, Episode 2, Ep 02, E02
    const epRegex = /[\s._-]*(?:s\d{1,2}\s*e\d{1,3}|s\d{1,2}|e\d{2,3}|\d{1,2}x\d{2,3}|ep(?:isode)?\s*\d{1,3})\b.*/i;
    const match = stem.match(epRegex);
    if (match) {
      const prefix = stem.slice(0, match.index).replace(/[\s._-]+/g, ' ').trim().toLowerCase();
      if (prefix.length >= 2) {
        const dir = parts.length > 1 ? parts.slice(0, -1).join('/').toLowerCase() : '';
        return dir ? (dir + '::' + prefix) : prefix;
      }
    }

    // Fallback: if inside a subfolder (not root), group by parent folder
    if (parts.length >= 2) {
      return 'dir::' + parts.slice(0, -1).join('/').toLowerCase();
    }
    return null;
  }

  function findSiblingEpisodes(currentVideo, allVideos, maxSiblings = 2) {
    if (!currentVideo || !Array.isArray(allVideos)) return [];
    const key = getSeriesKey(currentVideo);
    if (!key) return [];

    const sameSeries = allVideos.filter(v => v && v.id !== currentVideo.id && getSeriesKey(v) === key);
    if (!sameSeries.length) return [];

    // Prefer episodes closest in name/order to currentVideo
    const sorted = sameSeries.slice().sort((a, b) =>
      String(a.path || a.title || '').localeCompare(String(b.path || b.title || ''), undefined, { numeric: true })
    );
    const curStr = String(currentVideo.path || currentVideo.title || '');
    let insertIdx = sorted.findIndex(v =>
      String(v.path || v.title || '').localeCompare(curStr, undefined, { numeric: true }) > 0
    );
    if (insertIdx === -1) insertIdx = sorted.length;

    const picked = [];
    for (let offset = 0; picked.length < maxSiblings && picked.length < sorted.length; offset++) {
      const right = insertIdx + offset;
      const left = insertIdx - 1 - offset;
      if (right < sorted.length && !picked.includes(sorted[right])) picked.push(sorted[right]);
      if (picked.length < maxSiblings && left >= 0 && !picked.includes(sorted[left])) picked.push(sorted[left]);
    }
    return picked;
  }

  function cosineSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let dot = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
    }
    return dot;
  }

  /**
   * Finds the longest/strongest shared intro segment between two episodes'
   * spectral frame sequences (each frame: { time, vec: Float32Array (unit norm), silent: boolean }).
   */
  function findSharedIntro(framesA, framesB, options = {}) {
    const frameSec = options.frameSec || DEFAULT_FRAME_SEC;
    const minIntroSec = options.minIntroSec || DEFAULT_MIN_INTRO_SEC;
    const maxIntroSec = options.maxIntroSec || DEFAULT_MAX_INTRO_SEC;
    const simThreshold = options.simThreshold || DEFAULT_SIM_THRESHOLD;

    if (!Array.isArray(framesA) || !Array.isArray(framesB)) {
      return { found: false, reason: 'no-frames' };
    }

    const minFrames = Math.ceil(minIntroSec / frameSec);
    const maxFrames = Math.floor(maxIntroSec / frameSec);
    if (framesA.length < minFrames || framesB.length < minFrames) {
      return { found: false, reason: 'too-short' };
    }

    const nA = framesA.length;
    const nB = framesB.length;
    let best = null;

    // Scan diagonals d = j - i
    for (let d = -(nA - minFrames); d <= nB - minFrames; d++) {
      const iStart = Math.max(0, -d);
      const iEnd = Math.min(nA, nB - d);
      if (iEnd - iStart < minFrames) continue;

      let runStart = -1;
      let runEnd = -1;
      let gap = 0;
      let simSum = 0;
      let matchCount = 0;

      const flushRun = () => {
        if (runStart === -1) return;
        const len = runEnd - runStart + 1;
        if (len >= minFrames && len <= maxFrames && matchCount >= minFrames * 0.85) {
          const avgSim = simSum / matchCount;
          const score = len * avgSim;
          if (!best || score > best.score) {
            best = {
              startA: runStart,
              endA: runEnd + 1,
              startB: runStart + d,
              endB: runEnd + 1 + d,
              avgSim,
              score
            };
          }
        }
        runStart = -1;
        runEnd = -1;
        gap = 0;
        simSum = 0;
        matchCount = 0;
      };

      for (let i = iStart; i < iEnd; i++) {
        const fa = framesA[i];
        const fb = framesB[i + d];
        const valid = fa && fb && !fa.silent && !fb.silent;
        const sim = valid ? cosineSimilarity(fa.vec, fb.vec) : 0;

        if (sim >= simThreshold) {
          if (runStart === -1) {
            runStart = i;
          }
          runEnd = i;
          gap = 0;
          simSum += sim;
          matchCount++;
        } else if (runStart !== -1) {
          gap++;
          if (gap > MAX_GAP_FRAMES) {
            flushRun();
          }
        }
      }
      flushRun();
    }

    if (!best) {
      return { found: false, reason: 'no-match' };
    }

    const introStart = framesA[best.startA].time;
    const introEnd = best.endA < nA
      ? framesA[best.endA].time
      : framesA[nA - 1].time + frameSec;
    const siblingStart = framesB[best.startB].time;
    const siblingEnd = best.endB < nB
      ? framesB[best.endB].time
      : framesB[nB - 1].time + frameSec;

    return {
      found: true,
      introStart,
      introEnd,
      siblingStart,
      siblingEnd,
      duration: introEnd - introStart,
      confidence: Number(best.avgSim.toFixed(4))
    };
  }

  const api = {
    DEFAULT_FRAME_SEC,
    DEFAULT_MIN_INTRO_SEC,
    DEFAULT_MAX_INTRO_SEC,
    DEFAULT_SIM_THRESHOLD,
    getSeriesKey,
    findSiblingEpisodes,
    cosineSimilarity,
    findSharedIntro
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.xcpIntroDetector = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
