(function (root) {
  'use strict';

  const FRAME_WIDTH = 320;
  const FRAME_HEIGHT = 180;

  function rgbaToLuma(rgbaData, width = FRAME_WIDTH, height = FRAME_HEIGHT) {
    const out = new Uint8Array(width * height);
    const total = width * height;
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      out[i] = Math.round(
        0.2126 * rgbaData[p] +
        0.7152 * rgbaData[p + 1] +
        0.0722 * rgbaData[p + 2]
      );
    }
    return out;
  }

  function analyzeCreditsFramePair(prevLuma, currLuma, dtSec, width = FRAME_WIDTH, height = FRAME_HEIGHT) {
    const xMin = 20;
    const xMax = width - 20;
    const yMin = 18;
    const yMax = height - 18;

    let veryDark = 0;
    let midTone = 0;
    let bright = 0;
    let horizEdges = 0;
    let total = 0;
    const hist = new Uint32Array(16);

    for (let y = yMin; y < yMax; y++) {
      const rowOff = y * width;
      for (let x = xMin; x < xMax; x++) {
        const v = currLuma[rowOff + x];
        total++;
        hist[v >> 4]++;
        if (v < 45) veryDark++;
        else if (v < 85) midTone++;
        else bright++;

        const diff = v - currLuma[rowOff + x - 1];
        if (diff > 26 || diff < -26) horizEdges++;
      }
    }

    // Estimate background floor (~35th percentile luma) so credits over dark gray/colored backgrounds still correlate cleanly
    let bgFloor = 24;
    if (total > 0) {
      const target = total * 0.35;
      let acc = 0;
      for (let b = 0; b < 16; b++) {
        acc += hist[b];
        if (acc >= target) {
          bgFloor = Math.max(20, Math.min(80, b * 16 + 12));
          break;
        }
      }
    }

    const veryDarkRatio = total ? veryDark / total : 0;
    const midToneRatio = total ? midTone / total : 0;
    const brightRatio = total ? bright / total : 0;
    const edgePerBright = bright > 0 ? horizEdges / bright : 0;

    function shiftScore(dy) {
      let dot = 0;
      let normA = 0;
      let normB = 0;
      const ys = Math.max(yMin, yMin - dy);
      const ye = Math.min(yMax, yMax - dy);
      const yStep = Math.abs(dy) <= 2 ? 1 : 2;
      for (let y = ys; y < ye; y += yStep) {
        const rCurr = y * width;
        const rPrev = (y + dy) * width;
        for (let x = xMin; x < xMax; x += 2) {
          const a = prevLuma[rPrev + x] - bgFloor;
          const b = currLuma[rCurr + x] - bgFloor;
          const aa = a > 0 ? a : 0;
          const bb = b > 0 ? b : 0;
          dot += aa * bb;
          normA += aa * aa;
          normB += bb * bb;
        }
      }
      return (normA > 80 && normB > 80) ? dot / Math.sqrt(normA * normB) : 0;
    }

    const zeroScore = shiftScore(0);
    let bestUpScore = 0;
    let bestUpDy = 0;
    for (let dy = 1; dy <= 26; dy++) {
      const s = shiftScore(dy);
      if (s > bestUpScore) {
        bestUpScore = s;
        bestUpDy = dy;
      }
    }

    let bestDownScore = 0;
    for (let dy = -26; dy <= -1; dy++) {
      const s = shiftScore(dy);
      if (s > bestDownScore) bestDownScore = s;
    }

    const isDarkRollingMatch = (
      veryDarkRatio >= 0.40 &&
      midToneRatio <= 0.40 &&
      brightRatio >= 0.003 &&
      brightRatio <= 0.38 &&
      edgePerBright >= 0.25 &&
      bestUpScore >= 0.58 &&
      (bestUpScore - zeroScore) >= 0.12 &&
      (bestUpScore - bestDownScore) >= 0.10
    );

    const isOverlayRollingMatch = (
      brightRatio >= 0.004 &&
      brightRatio <= 0.45 &&
      edgePerBright >= 0.25 &&
      bestUpScore >= 0.78 &&
      (bestUpScore - zeroScore) >= 0.20 &&
      (bestUpScore - bestDownScore) >= 0.16
    );

    const isRollingMatch = isDarkRollingMatch || isOverlayRollingMatch;

    const isCardFrame = (
      veryDarkRatio >= 0.75 &&
      midToneRatio <= 0.18 &&
      brightRatio >= 0.002 &&
      brightRatio <= 0.18 &&
      edgePerBright >= 0.75
    );

    return {
      veryDarkRatio,
      midToneRatio,
      brightRatio,
      edgePerBright,
      zeroScore,
      bestUpDy,
      bestUpScore,
      bestDownScore,
      velocityPxPerSec: dtSec > 0 ? bestUpDy / dtSec : 0,
      isRollingMatch,
      isCardFrame,
      isCardStatic: zeroScore >= 0.90,
      isCardCut: zeroScore < 0.50
    };
  }

  function createCreditsDetector() {
    let prevLuma = null;
    let prevTime = -1;
    let rollingStreak = 0;
    let lastUpVel = null;
    let cardStreak = 0;
    let cardTransitions = 0;
    let wasCardStatic = false;
    let detected = false;
    let detectedMode = null;

    function reset() {
      prevLuma = null;
      prevTime = -1;
      rollingStreak = 0;
      lastUpVel = null;
      cardStreak = 0;
      cardTransitions = 0;
      wasCardStatic = false;
      detected = false;
      detectedMode = null;
    }

    function processFrame(lumaUint8, currentTime, duration) {
      if (detected) {
        return { detected: true, mode: detectedMode };
      }
      if (!Number.isFinite(duration) || duration < 120 || !Number.isFinite(currentTime)) {
        return { detected: false, mode: null };
      }

      const remaining = duration - currentTime;
      if (currentTime < duration * 0.78 || remaining > 900 || remaining < 4) {
        return { detected: false, mode: null };
      }

      const dt = currentTime - prevTime;
      if (!prevLuma || dt < 0.25 || dt > 2.0) {
        prevLuma = new Uint8Array(lumaUint8);
        prevTime = currentTime;
        rollingStreak = 0;
        lastUpVel = null;
        cardStreak = 0;
        cardTransitions = 0;
        wasCardStatic = false;
        return { detected: false, mode: null };
      }

      const metrics = analyzeCreditsFramePair(prevLuma, lumaUint8, dt, FRAME_WIDTH, FRAME_HEIGHT);
      prevLuma = new Uint8Array(lumaUint8);
      prevTime = currentTime;

      // 1. Rolling upward credits
      if (metrics.isRollingMatch) {
        const vel = metrics.velocityPxPerSec;
        if (lastUpVel === null || Math.abs(vel - lastUpVel) <= Math.max(4, lastUpVel * 0.40)) {
          rollingStreak++;
          lastUpVel = lastUpVel === null ? vel : (lastUpVel * 0.6 + vel * 0.4);
        } else {
          rollingStreak = 1;
          lastUpVel = vel;
        }
      } else {
        rollingStreak = Math.max(0, rollingStreak - 1);
        if (rollingStreak === 0) lastUpVel = null;
      }

      if (rollingStreak >= 3) {
        detected = true;
        detectedMode = 'rolling';
        return { detected: true, mode: 'rolling', metrics };
      }

      // 2. Static end-credit cards (restricted to last 15% and last 10 minutes)
      if (currentTime >= duration * 0.85 && remaining <= 600) {
        if (metrics.isCardFrame) {
          cardStreak++;
          if (metrics.isCardStatic) {
            wasCardStatic = true;
          } else if (wasCardStatic && metrics.isCardCut) {
            cardTransitions++;
            wasCardStatic = false;
          }
        } else {
          cardStreak = Math.max(0, cardStreak - 2);
          if (cardStreak === 0) {
            cardTransitions = 0;
            wasCardStatic = false;
          }
        }

        if ((cardStreak >= 12 && cardTransitions >= 2) || (cardStreak >= 16 && cardTransitions >= 1)) {
          detected = true;
          detectedMode = 'cards';
          return { detected: true, mode: 'cards', metrics };
        }
      }

      return { detected: false, mode: null, metrics };
    }

    return {
      reset,
      processFrame
    };
  }

  const api = {
    FRAME_WIDTH,
    FRAME_HEIGHT,
    rgbaToLuma,
    analyzeCreditsFramePair,
    createCreditsDetector
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.xcpCreditsDetector = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
