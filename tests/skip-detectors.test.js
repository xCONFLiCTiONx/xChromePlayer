'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const audioScanner = require('../audio-scanner.js');
const creditsDetectorMod = require('../credits-detector.js');
const introDetectorMod = require('../intro-detector.js');

const {
  classifyOpeningSilence,
  classifyMidSilence,
  parseMediaAudioIndex,
  extractAudioPackets,
  computeSpectralVector
} = audioScanner;

const {
  getSeriesKey,
  findSiblingEpisodes,
  cosineSimilarity,
  findSharedIntro
} = introDetectorMod;

const {
  FRAME_WIDTH,
  FRAME_HEIGHT,
  analyzeCreditsFramePair,
  createCreditsDetector
} = creditsDetectorMod;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('[PASS]', name);
  } catch (err) {
    failed++;
    console.error('[FAIL]', name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function makeBuckets(ranges) {
  const buckets = [];
  for (const r of ranges) {
    for (let t = r.start; t < r.end - 1e-6; t += 0.25) {
      buckets.push({
        time: Number(t.toFixed(2)),
        rms: r.rms,
        peak: r.peak !== undefined ? r.peak : r.rms * 1.4
      });
    }
  }
  return buckets;
}

function makeBlankFrame() {
  return new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT).fill(8);
}

function drawRect(frame, x0, y0, w, h, val) {
  for (let y = Math.max(0, y0); y < Math.min(FRAME_HEIGHT, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(FRAME_WIDTH, x0 + w); x++) {
      frame[y * FRAME_WIDTH + x] = val;
    }
  }
}

function drawTextLikeLine(frame, y, xStart, chars, val = 230) {
  for (let i = 0; i < chars; i++) {
    const x = xStart + i * 3;
    if (x + 1 < FRAME_WIDTH - 20) {
      drawRect(frame, x, y, 1, 4, val);
    }
  }
}

function createNodeFileAdapter(filePath) {
  const stat = fs.statSync(filePath);
  return {
    name: path.basename(filePath),
    size: stat.size,
    slice(start = 0, end = stat.size) {
      const s = Math.max(0, Math.min(stat.size, start));
      const e = Math.max(s, Math.min(stat.size, end));
      return {
        async arrayBuffer() {
          const len = e - s;
          const buf = Buffer.allocUnsafe(len);
          if (len > 0) {
            const fd = fs.openSync(filePath, 'r');
            try {
              fs.readSync(fd, buf, 0, len, s);
            } finally {
              fs.closeSync(fd);
            }
          }
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
      };
    }
  };
}

function decodeFfmpegBuckets(filePath, startSec, durationSec) {
  const pcm = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(startSec),
    '-t', String(durationSec),
    '-i', filePath,
    '-vn', '-ac', '1', '-ar', '8000',
    '-f', 'f32le', 'pipe:1'
  ], { maxBuffer: 64 * 1024 * 1024 });

  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
  const samplesPerBucket = 2000; // 0.25s at 8000 Hz
  const buckets = [];
  for (let i = 0; i + samplesPerBucket <= samples.length; i += samplesPerBucket) {
    let sumSq = 0;
    let peak = 0;
    for (let j = 0; j < samplesPerBucket; j++) {
      const v = samples[i + j];
      sumSq += v * v;
      const a = v < 0 ? -v : v;
      if (a > peak) peak = a;
    }
    const time = startSec + (i / 8000);
    buckets.push({
      time,
      rms: Math.sqrt(sumSq / samplesPerBucket),
      peak
    });
  }
  return buckets;
}

function grabFfmpegFrames(filePath, startSec, count, fps = 2) {
  const raw = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(startSec),
    '-i', filePath,
    '-vf', `fps=${fps},scale=${FRAME_WIDTH}:${FRAME_HEIGHT},format=gray`,
    '-frames:v', String(count),
    '-f', 'rawvideo', 'pipe:1'
  ], { maxBuffer: 32 * 1024 * 1024 });

  const frameSize = FRAME_WIDTH * FRAME_HEIGHT;
  const frames = [];
  for (let i = 0; i + frameSize <= raw.length; i += frameSize) {
    frames.push(new Uint8Array(raw.subarray(i, i + frameSize)));
  }
  return frames;
}

async function run() {
  // ---- Unit tests: Opening Silence ----
  await test('classifyOpeningSilence: skips 46s digital silence intro', () => {
    const buckets = makeBuckets([
      { start: 0, end: 46, rms: 0 },
      { start: 46, end: 52, rms: 0.04 }
    ]);
    const res = classifyOpeningSilence(buckets, 6600);
    assert.strictEqual(res.shouldSkip, true);
    assert.ok(res.skipTo >= 45.5 && res.skipTo <= 46.0);
  });

  await test('classifyOpeningSilence: ignores short 1.5s silence', () => {
    const buckets = makeBuckets([
      { start: 0, end: 1.5, rms: 0 },
      { start: 1.5, end: 10, rms: 0.03 }
    ]);
    const res = classifyOpeningSilence(buckets, 6600);
    assert.strictEqual(res.shouldSkip, false);
  });

  await test('classifyOpeningSilence: preserves quiet ambient intro', () => {
    const buckets = makeBuckets([
      { start: 0, end: 40, rms: 0.002, peak: 0.01 },
      { start: 40, end: 50, rms: 0.04 }
    ]);
    const res = classifyOpeningSilence(buckets, 6600);
    assert.strictEqual(res.shouldSkip, false);
  });

  await test('classifyOpeningSilence: never skips silence reaching end of video', () => {
    const buckets = makeBuckets([{ start: 0, end: 55, rms: 0 }]);
    const res = classifyOpeningSilence(buckets, 60);
    assert.strictEqual(res.shouldSkip, false);
  });

  // ---- Unit tests: Mid-Video Digital Silence ----
  await test('classifyMidSilence: skips 30s digital silence segment', () => {
    const buckets = makeBuckets([
      { start: 2590, end: 2595, rms: 0.03 },
      { start: 2595, end: 2625, rms: 0 },
      { start: 2625, end: 2635, rms: 0.04 }
    ]);
    const res = classifyMidSilence(buckets, 2598, 6970);
    assert.strictEqual(res.shouldSkip, true);
    assert.ok(res.silenceDuration >= 29.5);
    assert.ok(res.skipTo >= 2624.5 && res.skipTo <= 2625.0);
  });

  await test('classifyMidSilence: ignores 7.7s silence (too short)', () => {
    const buckets = makeBuckets([
      { start: 10, end: 20, rms: 0.04 },
      { start: 20, end: 27.75, rms: 0 },
      { start: 27.75, end: 35, rms: 0.04 }
    ]);
    const res = classifyMidSilence(buckets, 23, 6000);
    assert.strictEqual(res.shouldSkip, false);
    assert.strictEqual(res.reason, 'too-short');
  });

  await test('classifyMidSilence: preserves quiet movie scene audio', () => {
    const buckets = makeBuckets([
      { start: 1000, end: 1040, rms: 0.0005, peak: 0.004 }
    ]);
    const res = classifyMidSilence(buckets, 1010, 6000);
    assert.strictEqual(res.shouldSkip, false);
  });

  await test('classifyMidSilence: never skips silence reaching end of movie', () => {
    const buckets = makeBuckets([
      { start: 6835, end: 6840, rms: 0.03 },
      { start: 6840, end: 6970, rms: 0 }
    ]);
    const res = classifyMidSilence(buckets, 6845, 6972);
    assert.strictEqual(res.shouldSkip, false);
    assert.strictEqual(res.reason, 'reaches-end');
  });

  // ---- Unit tests: Credits Detector ----
  await test('creditsDetector: detects synthetic upward rolling credits', () => {
    const det = createCreditsDetector();
    const duration = 6000;
    let detected = null;
    for (let step = 0; step < 12; step++) {
      const f = makeBlankFrame();
      const offset = step * 8; // 8 px/frame -> 16 px/s at 2fps
      for (let line = 0; line < 8; line++) {
        const y = 140 - offset + line * 16;
        const widthChars = 8 + ((line * 7) % 23);
        const xStart = 140 - Math.floor((widthChars * 3) / 2);
        if (y >= 22 && y <= 154) drawTextLikeLine(f, y, xStart, widthChars);
      }
      const res = det.processFrame(f, 5800 + step * 0.5, duration);
      if (res.detected) {
        detected = res;
        break;
      }
    }
    assert.ok(detected && detected.detected);
    assert.strictEqual(detected.mode, 'rolling');
  });

  await test('creditsDetector: detects synthetic end credit cards', () => {
    const det = createCreditsDetector();
    const duration = 6000;
    let detected = null;
    for (let step = 0; step < 20; step++) {
      const f = makeBlankFrame();
      const cardIdx = Math.floor(step / 5);
      drawTextLikeLine(f, 55 + cardIdx * 18, 85, 22);
      drawTextLikeLine(f, 70 + cardIdx * 18, 95, 18);
      const res = det.processFrame(f, 5750 + step * 0.5, duration);
      if (res.detected) {
        detected = res;
        break;
      }
    }
    assert.ok(detected && detected.detected);
    assert.strictEqual(detected.mode, 'cards');
  });

  await test('creditsDetector: ignores dark low-edge moving blobs and static titles', () => {
    const det = createCreditsDetector();
    const duration = 6000;
    // Moving smooth grey blobs (no crisp text edges)
    for (let step = 0; step < 12; step++) {
      const f = makeBlankFrame();
      drawRect(f, 90, 120 - step * 6, 80, 30, 130);
      const res = det.processFrame(f, 5300 + step * 0.5, duration);
      assert.strictEqual(res.detected, false);
    }
    det.reset();
    // Static white title on black (must NOT be classified as rolling!)
    for (let step = 0; step < 12; step++) {
      const f = makeBlankFrame();
      drawTextLikeLine(f, 85, 90, 20);
      const res = det.processFrame(f, 5300 + step * 0.5, duration);
      assert.strictEqual(res.detected, false);
    }
    // Before 78% of duration -> never triggers
    det.reset();
    const pairCheck = analyzeCreditsFramePair(makeBlankFrame(), makeBlankFrame(), 0.5);
    assert.strictEqual(pairCheck.isRollingMatch, false);
  });

  await test('creditsDetector: detects slow and gray/textured-background rolling credits', () => {
    // Gray text (luma 120) on dark-gray background (luma 42), slow 1px/frame scroll
    const det = createCreditsDetector();
    const duration = 2700;
    let detected = null;
    for (let step = 0; step < 8; step++) {
      const f = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT).fill(42);
      const offset = step * 1;
      for (let line = 0; line < 7; line++) {
        const y = 40 - offset + line * 16;
        const widthChars = 10 + ((line * 5) % 18);
        const xStart = 140 - Math.floor((widthChars * 3) / 2);
        if (y >= 22 && y <= 154) drawTextLikeLine(f, y, xStart, widthChars, 120);
      }
      const res = det.processFrame(f, 2500 + step * 0.5, duration);
      if (res.detected) {
        detected = res;
        break;
      }
    }
    assert.ok(detected && detected.detected, 'Should detect slow gray-on-dark-gray rolling credits');
    assert.strictEqual(detected.mode, 'rolling');
  });

  // ---- Unit tests: TV Show Intro Detector ----
  await test('introDetector: groups sibling episodes by series name and folder', () => {
    const videos = [
      { id: '1', path: 'Shows/Breaking Bad/Breaking.Bad.S01E01.mkv' },
      { id: '2', path: 'Shows/Breaking Bad/Breaking.Bad.S01E02.mkv' },
      { id: '3', path: 'Shows/Breaking Bad/Breaking.Bad.S01E03.mkv' },
      { id: '4', path: 'Movies/Inception.mp4' }
    ];
    assert.strictEqual(getSeriesKey(videos[0]), getSeriesKey(videos[1]));
    assert.notStrictEqual(getSeriesKey(videos[0]), getSeriesKey(videos[3]));
    const sibs = findSiblingEpisodes(videos[1], videos, 2);
    assert.strictEqual(sibs.length, 2);
    assert.ok(sibs.some(s => s.id === '1') && sibs.some(s => s.id === '3'));
  });

  await test('introDetector: finds shared intro across variable cold opens', () => {
    function makeDeterministicVec(seed) {
      const vec = new Float32Array(12);
      let mean = 0;
      for (let i = 0; i < 12; i++) {
        const h = Math.sin(seed * 127.1 + i * 311.7) * 43758.5453;
        const v = (h - Math.floor(h)) * 2 - 1;
        vec[i] = v;
        mean += v;
      }
      mean /= 12;
      let normSq = 0;
      for (let i = 0; i < 12; i++) {
        vec[i] -= mean;
        normSq += vec[i] * vec[i];
      }
      const norm = Math.sqrt(normSq) || 1;
      for (let i = 0; i < 12; i++) vec[i] /= norm;
      return vec;
    }

    // Create 300 frames (150s at 0.5s/frame) for Ep1 and Ep2
    // Shared 40s intro (80 frames): Ep1 at 20s..60s (frames 40..120), Ep2 at 55s..95s (frames 110..190)
    const theme = Array.from({ length: 80 }, (_, k) => makeDeterministicVec(1000 + k));
    const ep1 = Array.from({ length: 300 }, (_, i) => ({
      time: i * 0.5,
      vec: (i >= 40 && i < 120) ? theme[i - 40] : makeDeterministicVec(100 + i),
      silent: false
    }));
    const ep2 = Array.from({ length: 300 }, (_, i) => ({
      time: i * 0.5,
      vec: (i >= 110 && i < 190) ? theme[i - 110] : makeDeterministicVec(5000 + i),
      silent: false
    }));

    const res = findSharedIntro(ep1, ep2);
    assert.strictEqual(res.found, true);
    assert.strictEqual(res.introStart, 20);
    assert.strictEqual(res.introEnd, 60);
    assert.strictEqual(res.siblingStart, 55);
    assert.strictEqual(res.siblingEnd, 95);
    assert.ok(res.confidence >= 0.99);
  });

  await test('introDetector: ignores unrelated videos and silent sections', () => {
    function makeVec(seed) {
      const vec = new Float32Array(12);
      let mean = 0;
      for (let i = 0; i < 12; i++) {
        const h = Math.sin(seed * 127.1 + i * 311.7) * 43758.5453;
        const v = (h - Math.floor(h)) * 2 - 1;
        vec[i] = v;
        mean += v;
      }
      mean /= 12;
      let normSq = 0;
      for (let i = 0; i < 12; i++) {
        vec[i] -= mean;
        normSq += vec[i] * vec[i];
      }
      const norm = Math.sqrt(normSq) || 1;
      for (let i = 0; i < 12; i++) vec[i] /= norm;
      return vec;
    }
    const a = Array.from({ length: 200 }, (_, i) => ({ time: i * 0.5, vec: makeVec(i + 1), silent: i < 80 }));
    const b = Array.from({ length: 200 }, (_, i) => ({ time: i * 0.5, vec: makeVec(i + 900), silent: i < 80 }));
    const res = findSharedIntro(a, b);
    assert.strictEqual(res.found, false);
  });

  await test('audioScanner: computeSpectralVector distinguishes frequencies', () => {
    const sr = 8000;
    const len = 4000;
    const toneA = new Float32Array(len);
    const toneB = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      toneA[i] = 0.5 * Math.sin(2 * Math.PI * 260 * i / sr);
      toneB[i] = 0.5 * Math.sin(2 * Math.PI * 2100 * i / sr);
    }
    const specA1 = computeSpectralVector(toneA, len, sr);
    const specA2 = computeSpectralVector(toneA, len, sr);
    const specB = computeSpectralVector(toneB, len, sr);
    assert.strictEqual(specA1.silent, false);
    assert.ok(cosineSimilarity(specA1.vec, specA2.vec) > 0.99);
    assert.ok(cosineSimilarity(specA1.vec, specB.vec) < 0.5);
  });

  // ---- Real-media integration tests (when XCP_TEST_MEDIA_DIR is set) ----
  const mediaDir = process.env.XCP_TEST_MEDIA_DIR;
  if (mediaDir && fs.existsSync(mediaDir)) {
    await test('MP4 demuxing on 8 Mile (2002).mp4 & Edge of Tomorrow.mp4', async () => {
      for (const name of ['8 Mile (2002).mp4', 'Edge of Tomorrow.mp4']) {
        const p = path.join(mediaDir, name);
        if (!fs.existsSync(p)) continue;
        const file = createNodeFileAdapter(p);
        const idx = await parseMediaAudioIndex(file);
        assert.ok(idx, 'Failed to parse MP4 index: ' + name);
        assert.strictEqual(idx.container, 'mp4');
        assert.ok(idx.codec.startsWith('mp4a'), 'Unexpected codec: ' + idx.codec);
        assert.ok(idx.description && idx.description.length >= 2, 'Missing AudioSpecificConfig');
        const pkts = await extractAudioPackets(file, idx, 0, 5);
        assert.ok(pkts.length > 50, 'Expected audio packets for ' + name);
      }
    });

    await test('WebM/MKV demuxing & Cues seeking on real movies', async () => {
      for (const name of [
        'Heads of State.webm',
        'Around the World in 80 Days.webm',
        'Blade Runner 2049.mkv',
        'CRANK.mkv'
      ]) {
        const p = path.join(mediaDir, name);
        if (!fs.existsSync(p)) continue;
        const file = createNodeFileAdapter(p);
        const idx = await parseMediaAudioIndex(file);
        assert.ok(idx, 'Failed to parse EBML index: ' + name);
        assert.strictEqual(idx.container, 'ebml');
        assert.ok(idx.cues && idx.cues.length > 10, 'Missing cues in ' + name);
        const pktsStart = await extractAudioPackets(file, idx, 0, 10);
        assert.ok(pktsStart.length > 50, 'Expected opening packets for ' + name);
        const pktsMid = await extractAudioPackets(file, idx, 2595, 2605);
        assert.ok(pktsMid.length > 50, 'Expected mid-file packets via cues for ' + name);
      }
    });

    await test('Real ffmpeg audio profiles: 8 Mile, Around the World, Star Wars III, Heads of State', () => {
      const milePath = path.join(mediaDir, '8 Mile (2002).mp4');
      if (fs.existsSync(milePath)) {
        const buckets = decodeFfmpegBuckets(milePath, 0, 55);
        const res = classifyOpeningSilence(buckets, 6627.84);
        assert.strictEqual(res.shouldSkip, true);
        assert.ok(res.skipTo >= 45.0 && res.skipTo <= 47.5, '8 Mile skipTo=' + res.skipTo);
      }

      const worldPath = path.join(mediaDir, 'Around the World in 80 Days.webm');
      if (fs.existsSync(worldPath)) {
        const buckets = decodeFfmpegBuckets(worldPath, 0, 25);
        const res = classifyOpeningSilence(buckets, 6449.08);
        assert.strictEqual(res.shouldSkip, true);
        assert.ok(res.skipTo >= 16.0 && res.skipTo <= 17.2, 'Around the World skipTo=' + res.skipTo);
      }

      const sw3Path = path.join(mediaDir, 'Star Wars# Episode III - Revenge of the Sith (2005).webm');
      if (fs.existsSync(sw3Path)) {
        const buckets = decodeFfmpegBuckets(sw3Path, 15, 20);
        const res = classifyMidSilence(buckets, 24, 8349.82);
        assert.strictEqual(res.shouldSkip, false, 'Star Wars III 7.7s card must NOT skip');
      }

      const hosPath = path.join(mediaDir, 'Heads of State.webm');
      if (fs.existsSync(hosPath)) {
        const b30 = decodeFfmpegBuckets(hosPath, 2592, 40);
        const r30 = classifyMidSilence(b30, 2600, 6972.87);
        assert.strictEqual(r30.shouldSkip, true, 'Heads of State 30s silence must skip');

        const b85 = decodeFfmpegBuckets(hosPath, 20, 100);
        const r85 = classifyMidSilence(b85, 30, 6972.87);
        assert.strictEqual(r85.shouldSkip, true, 'Heads of State 85s silence must skip');

        const bEnd = decodeFfmpegBuckets(hosPath, 6835, 138);
        const rEnd = classifyMidSilence(bEnd, 6850, 6972.87);
        assert.strictEqual(rEnd.shouldSkip, false, 'Heads of State silent end must NOT trigger next');
      }
    });

    await test('Real ffmpeg frame analysis: dark scenes do not false-positive, credits do trigger', () => {
      const milePath = path.join(mediaDir, '8 Mile (2002).mp4');
      if (fs.existsSync(milePath)) {
        const dur = 6627.84;
        for (const sec of [3300, 5700]) {
          const det = createCreditsDetector();
          const frames = grabFfmpegFrames(milePath, sec, 12, 2);
          for (let i = 0; i < frames.length; i++) {
            const r = det.processFrame(frames[i], sec + i * 0.5, dur);
            assert.strictEqual(r.detected, false, '8 Mile dark scene false positive at ' + sec);
          }
        }

        const detCards = createCreditsDetector();
        const cardFrames = grabFfmpegFrames(milePath, 6395, 24, 2);
        let cardHit = false;
        for (let i = 0; i < cardFrames.length; i++) {
          const r = detCards.processFrame(cardFrames[i], 6395 + i * 0.5, dur);
          if (r.detected) {
            cardHit = true;
            assert.strictEqual(r.mode, 'cards');
            break;
          }
        }
        assert.strictEqual(cardHit, true, '8 Mile end credit cards should be detected');
      }

      const eotPath = path.join(mediaDir, 'Edge of Tomorrow.mp4');
      if (fs.existsSync(eotPath)) {
        const dur = 6809.53;
        const detDark = createCreditsDetector();
        const darkFrames = grabFfmpegFrames(eotPath, 5950, 12, 2);
        for (let i = 0; i < darkFrames.length; i++) {
          const r = detDark.processFrame(darkFrames[i], 5950 + i * 0.5, dur);
          assert.strictEqual(r.detected, false, 'Edge of Tomorrow Louvre dark scene false positive');
        }

        const detRoll = createCreditsDetector();
        const rollFrames = grabFfmpegFrames(eotPath, 6560, 14, 2);
        let rollHit = false;
        for (let i = 0; i < rollFrames.length; i++) {
          const r = detRoll.processFrame(rollFrames[i], 6560 + i * 0.5, dur);
          if (r.detected) {
            rollHit = true;
            assert.strictEqual(r.mode, 'rolling');
            break;
          }
        }
        assert.strictEqual(rollHit, true, 'Edge of Tomorrow rolling credits should be detected');
      }

      const hosPath = path.join(mediaDir, 'Heads of State.webm');
      if (fs.existsSync(hosPath)) {
        const dur = 6972.87;
        const detRoll = createCreditsDetector();
        const rollFrames = grabFfmpegFrames(hosPath, 6750, 14, 2);
        let rollHit = false;
        for (let i = 0; i < rollFrames.length; i++) {
          const r = detRoll.processFrame(rollFrames[i], 6750 + i * 0.5, dur);
          if (r.detected) {
            rollHit = true;
            assert.strictEqual(r.mode, 'rolling');
            break;
          }
        }
        assert.strictEqual(rollHit, true, 'Heads of State rolling credits should be detected');
      }
    });
  } else {
    console.log('[INFO] XCP_TEST_MEDIA_DIR not set; skipping real-media integration tests.');
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run();
