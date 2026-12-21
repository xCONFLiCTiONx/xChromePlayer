(function (root) {
  'use strict';

  const OPENING_SILENCE_RMS_MAX = 0.0002;
  const OPENING_SILENCE_PEAK_MAX = 0.0008;
  const OPENING_AUDIBLE_RMS_MIN = 0.001;
  const OPENING_MIN_SILENCE_SEC = 3.0;
  const OPENING_MAX_SCAN_SEC = 180;

  const MID_SILENCE_RMS_MAX = 0.00018;
  const MID_SILENCE_PEAK_MAX = 0.0006;
  const MID_AUDIBLE_RMS_MIN = 0.0008;
  const MID_MIN_SILENCE_SEC = 15.0;
  const MID_MAX_SCAN_SEC = 240;

  const DEFAULT_BUCKET_SEC = 0.25;
  const MAX_MOOV_BYTES = 64 * 1024 * 1024;
  const MAX_CLUSTER_BYTES = 48 * 1024 * 1024;

  function throwIfAborted(signal) {
    if (signal && signal.aborted) {
      const err = new Error('Scan aborted');
      err.name = 'AbortError';
      throw err;
    }
  }

  async function readSlice(file, start, end, signal) {
    throwIfAborted(signal);
    const clampedStart = Math.max(0, Math.floor(start));
    const clampedEnd = Math.min(file.size, Math.floor(end));
    if (clampedEnd <= clampedStart) return new Uint8Array(0);
    const buf = await file.slice(clampedStart, clampedEnd).arrayBuffer();
    throwIfAborted(signal);
    return new Uint8Array(buf);
  }

  function readU32BE(u8, pos) {
    return (
      ((u8[pos] << 24) >>> 0) +
      (u8[pos + 1] << 16) +
      (u8[pos + 2] << 8) +
      u8[pos + 3]
    );
  }

  function readU16BE(u8, pos) {
    return (u8[pos] << 8) | u8[pos + 1];
  }

  function readI16BE(u8, pos) {
    const v = (u8[pos] << 8) | u8[pos + 1];
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  function readU64BE(u8, pos) {
    const hi = readU32BE(u8, pos);
    const lo = readU32BE(u8, pos + 4);
    return hi * 4294967296 + lo;
  }

  function readAscii(u8, pos, len) {
    let s = '';
    const end = Math.min(u8.length, pos + len);
    for (let i = pos; i < end; i++) {
      if (u8[i] === 0) break;
      s += String.fromCharCode(u8[i]);
    }
    return s;
  }

  // -------------------- MP4 / ISO BMFF Parser --------------------

  function readBoxHeader(u8, pos, end) {
    if (pos + 8 > end) return null;
    let size = readU32BE(u8, pos);
    const type = String.fromCharCode(u8[pos + 4], u8[pos + 5], u8[pos + 6], u8[pos + 7]);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) return null;
      size = readU64BE(u8, pos + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) return null;
    return { type, size, hdr, dataStart: pos + hdr, boxEnd: pos + size };
  }

  function findChildBox(u8, start, end, targetType) {
    let pos = start;
    while (pos + 8 <= end) {
      const box = readBoxHeader(u8, pos, end);
      if (!box) break;
      if (box.type === targetType) return box;
      pos = box.boxEnd;
    }
    return null;
  }

  function readIsoVarLen(u8, pos, end) {
    let len = 0;
    let count = 0;
    while (pos < end && count < 4) {
      const b = u8[pos++];
      len = (len << 7) | (b & 0x7f);
      count++;
      if ((b & 0x80) === 0) {
        return { len, next: pos };
      }
    }
    return null;
  }

  function parseEsds(u8, start, end) {
    // FullBox: 4 bytes version + flags
    let pos = start + 4;
    if (pos >= end) return null;
    if (u8[pos] !== 0x03) return null;
    pos++;
    const esLen = readIsoVarLen(u8, pos, end);
    if (!esLen) return null;
    pos = esLen.next;
    const esEnd = Math.min(end, pos + esLen.len);
    if (pos + 3 > esEnd) return null;
    pos += 2; // ES_ID
    const flags = u8[pos++];
    if (flags & 0x80) pos += 2;
    if (flags & 0x40) {
      if (pos >= esEnd) return null;
      pos += 1 + u8[pos];
    }
    if (flags & 0x20) pos += 2;

    let objectTypeIndication = 0x40;
    let description = null;

    while (pos + 2 <= esEnd) {
      const tag = u8[pos++];
      const dLen = readIsoVarLen(u8, pos, esEnd);
      if (!dLen) break;
      pos = dLen.next;
      const dEnd = Math.min(esEnd, pos + dLen.len);
      if (tag === 0x04 && pos + 13 <= dEnd) {
        objectTypeIndication = u8[pos];
        pos += 13;
        while (pos + 2 <= dEnd) {
          const subTag = u8[pos++];
          const subLen = readIsoVarLen(u8, pos, dEnd);
          if (!subLen) break;
          pos = subLen.next;
          const subEnd = Math.min(dEnd, pos + subLen.len);
          if (subTag === 0x05) {
            description = u8.slice(pos, subEnd);
            break;
          }
          pos = subEnd;
        }
        break;
      }
      pos = dEnd;
    }

    return { objectTypeIndication, description };
  }

  function findEsdsRecursive(u8, start, end) {
    let pos = start;
    while (pos + 8 <= end) {
      const box = readBoxHeader(u8, pos, end);
      if (!box) break;
      if (box.type === 'esds') return parseEsds(u8, box.dataStart, box.boxEnd);
      if (box.type === 'wave') {
        const inner = findEsdsRecursive(u8, box.dataStart, box.boxEnd);
        if (inner) return inner;
      }
      pos = box.boxEnd;
    }
    return null;
  }

  function deriveMp4CodecString(entryType, esdsInfo) {
    if (entryType === 'mp4a') {
      const oti = esdsInfo ? esdsInfo.objectTypeIndication : 0x40;
      if (oti === 0x40 && esdsInfo && esdsInfo.description && esdsInfo.description.length > 0) {
        let aot = (esdsInfo.description[0] >> 3) & 0x1f;
        if (aot === 31 && esdsInfo.description.length >= 2) {
          aot = 32 + (((esdsInfo.description[0] & 0x07) << 3) | (esdsInfo.description[1] >> 5));
        }
        if (aot > 0) return 'mp4a.40.' + aot;
      }
      if (oti === 0x6b || oti === 0x69) return 'mp3';
      return 'mp4a.' + oti.toString(16).padStart(2, '0') + '.2';
    }
    if (entryType === 'Opus') return 'opus';
    if (entryType === 'fLaC') return 'flac';
    return entryType;
  }

  function parseMp4Stbl(moov, stbl) {
    const stsd = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'stsd');
    const stts = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'stts');
    const stsc = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'stsc');
    const stsz = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'stsz');
    const stco = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'stco');
    const co64 = findChildBox(moov, stbl.dataStart, stbl.boxEnd, 'co64');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) return null;

    // Parse first audio sample entry in stsd
    if (stsd.dataStart + 8 > stsd.boxEnd) return null;
    const entryCount = readU32BE(moov, stsd.dataStart + 4);
    if (entryCount < 1) return null;
    const entryBox = readBoxHeader(moov, stsd.dataStart + 8, stsd.boxEnd);
    if (!entryBox || entryBox.dataStart + 28 > entryBox.boxEnd) return null;

    const entryType = entryBox.type;
    const soundVersion = readU16BE(moov, entryBox.dataStart + 8);
    const numberOfChannels = readU16BE(moov, entryBox.dataStart + 16) || 2;
    const sampleRate = (readU32BE(moov, entryBox.dataStart + 24) >>> 16) || 48000;
    let childOffset = entryBox.dataStart + 28;
    if (soundVersion === 1) childOffset += 16;
    else if (soundVersion === 2) childOffset += 36;

    const esdsInfo = childOffset < entryBox.boxEnd
      ? findEsdsRecursive(moov, childOffset, entryBox.boxEnd)
      : null;

    const codec = deriveMp4CodecString(entryType, esdsInfo);
    const description = esdsInfo && esdsInfo.description ? esdsInfo.description : null;

    // stts
    const sttsCount = readU32BE(moov, stts.dataStart + 4);
    const sttsEntries = [];
    let p = stts.dataStart + 8;
    for (let i = 0; i < sttsCount && p + 8 <= stts.boxEnd; i++) {
      sttsEntries.push({
        count: readU32BE(moov, p),
        delta: readU32BE(moov, p + 4)
      });
      p += 8;
    }

    // stsc
    const stscCount = readU32BE(moov, stsc.dataStart + 4);
    const stscEntries = [];
    p = stsc.dataStart + 8;
    for (let i = 0; i < stscCount && p + 12 <= stsc.boxEnd; i++) {
      stscEntries.push({
        firstChunk: readU32BE(moov, p),
        samplesPerChunk: readU32BE(moov, p + 4)
      });
      p += 12;
    }

    // stsz
    const constantSampleSize = readU32BE(moov, stsz.dataStart + 4);
    const sampleCount = readU32BE(moov, stsz.dataStart + 8);
    let sampleSizes = null;
    if (constantSampleSize === 0) {
      sampleSizes = new Uint32Array(sampleCount);
      p = stsz.dataStart + 12;
      for (let i = 0; i < sampleCount && p + 4 <= stsz.boxEnd; i++) {
        sampleSizes[i] = readU32BE(moov, p);
        p += 4;
      }
    }

    // stco / co64
    let chunkOffsets;
    if (stco) {
      const n = readU32BE(moov, stco.dataStart + 4);
      chunkOffsets = new Float64Array(n);
      p = stco.dataStart + 8;
      for (let i = 0; i < n && p + 4 <= stco.boxEnd; i++) {
        chunkOffsets[i] = readU32BE(moov, p);
        p += 4;
      }
    } else {
      const n = readU32BE(moov, co64.dataStart + 4);
      chunkOffsets = new Float64Array(n);
      p = co64.dataStart + 8;
      for (let i = 0; i < n && p + 8 <= co64.boxEnd; i++) {
        chunkOffsets[i] = readU64BE(moov, p);
        p += 8;
      }
    }

    if (!sampleCount || !chunkOffsets.length || !stscEntries.length) return null;

    return {
      codec,
      description,
      sampleRate,
      numberOfChannels,
      sttsEntries,
      stscEntries,
      constantSampleSize,
      sampleSizes,
      sampleCount,
      chunkOffsets
    };
  }

  async function parseMp4AudioIndex(file, signal) {
    let pos = 0;
    let moovBytes = null;
    while (pos + 8 <= file.size) {
      const hdr = await readSlice(file, pos, Math.min(file.size, pos + 16), signal);
      if (hdr.length < 8) break;
      let size = readU32BE(hdr, 0);
      const type = String.fromCharCode(hdr[4], hdr[5], hdr[6], hdr[7]);
      let boxHdr = 8;
      if (size === 1) {
        if (hdr.length < 16) break;
        size = readU64BE(hdr, 8);
        boxHdr = 16;
      } else if (size === 0) {
        size = file.size - pos;
      }
      if (size < boxHdr) break;
      if (type === 'moov') {
        if (size > MAX_MOOV_BYTES) return null;
        moovBytes = await readSlice(file, pos, pos + size, signal);
        break;
      }
      pos += size;
    }
    if (!moovBytes) return null;

    const moovBox = readBoxHeader(moovBytes, 0, moovBytes.length);
    if (!moovBox) return null;

    let o = moovBox.dataStart;
    while (o + 8 <= moovBox.boxEnd) {
      const box = readBoxHeader(moovBytes, o, moovBox.boxEnd);
      if (!box) break;
      if (box.type === 'trak') {
        const mdia = findChildBox(moovBytes, box.dataStart, box.boxEnd, 'mdia');
        if (mdia) {
          const hdlr = findChildBox(moovBytes, mdia.dataStart, mdia.boxEnd, 'hdlr');
          if (hdlr && hdlr.dataStart + 12 <= hdlr.boxEnd) {
            const handler = String.fromCharCode(
              moovBytes[hdlr.dataStart + 8],
              moovBytes[hdlr.dataStart + 9],
              moovBytes[hdlr.dataStart + 10],
              moovBytes[hdlr.dataStart + 11]
            );
            if (handler === 'soun') {
              const mdhd = findChildBox(moovBytes, mdia.dataStart, mdia.boxEnd, 'mdhd');
              let timescale = 48000;
              if (mdhd && mdhd.dataStart + 16 <= mdhd.boxEnd) {
                const ver = moovBytes[mdhd.dataStart];
                timescale = ver === 1 && mdhd.dataStart + 24 <= mdhd.boxEnd
                  ? readU32BE(moovBytes, mdhd.dataStart + 20)
                  : readU32BE(moovBytes, mdhd.dataStart + 12);
                if (!timescale) timescale = 48000;
              }
              const minf = findChildBox(moovBytes, mdia.dataStart, mdia.boxEnd, 'minf');
              const stbl = minf ? findChildBox(moovBytes, minf.dataStart, minf.boxEnd, 'stbl') : null;
              const parsed = stbl ? parseMp4Stbl(moovBytes, stbl) : null;
              if (parsed) {
                return {
                  container: 'mp4',
                  timescale,
                  codec: parsed.codec,
                  description: parsed.description,
                  sampleRate: parsed.sampleRate,
                  numberOfChannels: parsed.numberOfChannels,
                  sttsEntries: parsed.sttsEntries,
                  stscEntries: parsed.stscEntries,
                  constantSampleSize: parsed.constantSampleSize,
                  sampleSizes: parsed.sampleSizes,
                  sampleCount: parsed.sampleCount,
                  chunkOffsets: parsed.chunkOffsets
                };
              }
            }
          }
        }
      }
      o = box.boxEnd;
    }
    return null;
  }

  function buildMp4SampleTable(index, startSec, endSec) {
    const startTicks = Math.max(0, startSec) * index.timescale;
    const endTicks = Math.max(0, endSec) * index.timescale;

    // 1. Walk stts to find sample index range [firstSample, lastSample) and per-sample timing
    let tick = 0;
    let sampleIdx = 0;
    let firstSample = -1;
    let lastSample = index.sampleCount;
    const timings = [];

    for (let i = 0; i < index.sttsEntries.length && sampleIdx < index.sampleCount; i++) {
      const { count, delta } = index.sttsEntries[i];
      const safeDelta = delta || 1024;
      const runEndTick = tick + count * safeDelta;
      if (firstSample === -1 && runEndTick <= startTicks) {
        tick = runEndTick;
        sampleIdx += count;
        continue;
      }
      for (let j = 0; j < count && sampleIdx < index.sampleCount; j++) {
        const sampleEnd = tick + safeDelta;
        if (firstSample === -1 && sampleEnd > startTicks) {
          firstSample = sampleIdx;
        }
        if (firstSample !== -1) {
          if (tick > endTicks) {
            lastSample = sampleIdx;
            break;
          }
          timings.push({
            sampleIdx,
            timestampUs: Math.round((tick / index.timescale) * 1e6),
            durationUs: Math.round((safeDelta / index.timescale) * 1e6)
          });
        }
        tick = sampleEnd;
        sampleIdx++;
      }
      if (sampleIdx >= lastSample || tick > endTicks) break;
    }

    if (firstSample === -1 || !timings.length) return [];

    // 2. Walk stsc + chunkOffsets up to lastSample to attach byte offset & size
    const spans = [];
    let curSample = 0;
    let timingCursor = 0;
    let stscIdx = 0;
    const numChunks = index.chunkOffsets.length;

    for (let chunkIdx = 0; chunkIdx < numChunks && curSample < lastSample; chunkIdx++) {
      const chunkNum1 = chunkIdx + 1;
      while (
        stscIdx + 1 < index.stscEntries.length &&
        index.stscEntries[stscIdx + 1].firstChunk <= chunkNum1
      ) {
        stscIdx++;
      }
      const samplesInChunk = index.stscEntries[stscIdx].samplesPerChunk;
      if (curSample + samplesInChunk <= firstSample) {
        curSample += samplesInChunk;
        continue;
      }

      let offset = index.chunkOffsets[chunkIdx];
      for (let k = 0; k < samplesInChunk && curSample < lastSample; k++) {
        const size = index.constantSampleSize > 0
          ? index.constantSampleSize
          : index.sampleSizes[curSample];
        if (curSample >= firstSample && timingCursor < timings.length) {
          const t = timings[timingCursor++];
          if (size > 0) {
            spans.push({
              offset,
              size,
              timestampUs: t.timestampUs,
              durationUs: t.durationUs
            });
          }
        }
        offset += size;
        curSample++;
      }
    }

    return spans;
  }

  async function extractMp4AudioPackets(file, index, startSec, endSec, signal) {
    const spans = buildMp4SampleTable(index, startSec, endSec);
    if (!spans.length) return [];

    // Coalesce nearby byte spans into batched reads (max 1 MB per slice, gap <= 64 KB)
    const packets = [];
    let batchStart = 0;
    while (batchStart < spans.length) {
      let rangeStart = spans[batchStart].offset;
      let rangeEnd = rangeStart + spans[batchStart].size;
      let batchEnd = batchStart + 1;

      while (batchEnd < spans.length) {
        const next = spans[batchEnd];
        const nextEnd = next.offset + next.size;
        if (next.offset - rangeEnd <= 65536 && nextEnd - rangeStart <= 1048576) {
          rangeEnd = Math.max(rangeEnd, nextEnd);
          batchEnd++;
        } else {
          break;
        }
      }

      const chunkBytes = await readSlice(file, rangeStart, rangeEnd, signal);
      for (let i = batchStart; i < batchEnd; i++) {
        const sp = spans[i];
        const rel = sp.offset - rangeStart;
        if (rel >= 0 && rel + sp.size <= chunkBytes.length) {
          packets.push({
            timestampUs: sp.timestampUs,
            durationUs: sp.durationUs,
            data: chunkBytes.slice(rel, rel + sp.size)
          });
        }
      }
      batchStart = batchEnd;
    }

    return packets;
  }

  // -------------------- WebM / Matroska EBML Parser --------------------

  function readVint(u8, pos, keepMarker) {
    if (pos >= u8.length) return null;
    const b = u8[pos];
    if (b === 0) return null;
    let len = 1;
    let mask = 0x80;
    while (len <= 8 && (b & mask) === 0) {
      len++;
      mask >>= 1;
    }
    if (len > 8 || pos + len > u8.length) return null;
    let val = keepMarker ? b : (b & (mask - 1));
    let allOnes = !keepMarker && (b & (mask - 1)) === (mask - 1);
    for (let i = 1; i < len; i++) {
      const byte = u8[pos + i];
      val = val * 256 + byte;
      if (!keepMarker && byte !== 0xff) allOnes = false;
    }
    return { val, len, unknownSize: allOnes };
  }

  function readEbmlUint(u8, pos, len) {
    let v = 0;
    for (let i = 0; i < len; i++) v = v * 256 + u8[pos + i];
    return v;
  }

  function readEbmlFloat(u8, pos, len) {
    const view = new DataView(u8.buffer, u8.byteOffset + pos, len);
    if (len === 4) return view.getFloat32(0, false);
    if (len === 8) return view.getFloat64(0, false);
    return 0;
  }

  function mapEbmlCodec(codecId) {
    if (!codecId) return null;
    if (codecId === 'A_OPUS') return 'opus';
    if (codecId === 'A_VORBIS') return 'vorbis';
    if (codecId === 'A_FLAC') return 'flac';
    if (codecId === 'A_MPEG/L3') return 'mp3';
    if (codecId.startsWith('A_AAC')) return 'mp4a.40.2';
    return null;
  }

  function parseSeekHead(u8, start, end, segDataOffset) {
    const seeks = {};
    let pos = start;
    while (pos < end) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const dataStart = pos + id.len + sz.len;
      const elemEnd = Math.min(end, dataStart + sz.val);
      if (id.val === 0x4dbb) {
        let cp = dataStart;
        let targetId = 0;
        let targetPos = -1;
        while (cp < elemEnd) {
          const cid = readVint(u8, cp, true);
          if (!cid) break;
          const csz = readVint(u8, cp + cid.len, false);
          if (!csz) break;
          const cData = cp + cid.len + csz.len;
          const cEnd = Math.min(elemEnd, cData + csz.val);
          if (cid.val === 0x53ab) targetId = readEbmlUint(u8, cData, cEnd - cData);
          else if (cid.val === 0x53ac) targetPos = readEbmlUint(u8, cData, cEnd - cData);
          cp = cEnd;
        }
        if (targetId && targetPos >= 0) {
          seeks[targetId] = segDataOffset + targetPos;
        }
      }
      pos = elemEnd;
    }
    return seeks;
  }

  function parseEbmlInfo(u8, start, end) {
    let timestampScale = 1000000;
    let durationTicks = 0;
    let pos = start;
    while (pos < end) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const dataStart = pos + id.len + sz.len;
      const elemEnd = Math.min(end, dataStart + sz.val);
      if (id.val === 0x2ad7b1) {
        timestampScale = readEbmlUint(u8, dataStart, elemEnd - dataStart) || 1000000;
      } else if (id.val === 0x4489) {
        durationTicks = readEbmlFloat(u8, dataStart, elemEnd - dataStart);
      }
      pos = elemEnd;
    }
    return {
      timestampScale,
      durationSec: durationTicks > 0 ? (durationTicks * timestampScale) / 1e9 : 0
    };
  }

  function parseEbmlTracks(u8, start, end) {
    let pos = start;
    while (pos < end) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const dataStart = pos + id.len + sz.len;
      const elemEnd = Math.min(end, dataStart + sz.val);
      if (id.val === 0xae) {
        let ep = dataStart;
        let trackNumber = 0;
        let trackType = 0;
        let codecId = '';
        let description = null;
        let sampleRate = 48000;
        let numberOfChannels = 2;
        while (ep < elemEnd) {
          const cid = readVint(u8, ep, true);
          if (!cid) break;
          const csz = readVint(u8, ep + cid.len, false);
          if (!csz) break;
          const cData = ep + cid.len + csz.len;
          const cEnd = Math.min(elemEnd, cData + csz.val);
          if (cid.val === 0xd7) trackNumber = readEbmlUint(u8, cData, cEnd - cData);
          else if (cid.val === 0x83) trackType = readEbmlUint(u8, cData, cEnd - cData);
          else if (cid.val === 0x86) codecId = readAscii(u8, cData, cEnd - cData);
          else if (cid.val === 0x63a2) description = u8.slice(cData, cEnd);
          else if (cid.val === 0xe1) {
            let ap = cData;
            while (ap < cEnd) {
              const aid = readVint(u8, ap, true);
              if (!aid) break;
              const asz = readVint(u8, ap + aid.len, false);
              if (!asz) break;
              const aData = ap + aid.len + asz.len;
              const aEnd = Math.min(cEnd, aData + asz.val);
              if (aid.val === 0xb5) sampleRate = Math.round(readEbmlFloat(u8, aData, aEnd - aData)) || 48000;
              else if (aid.val === 0x9f) numberOfChannels = readEbmlUint(u8, aData, aEnd - aData) || 2;
              ap = aEnd;
            }
          }
          ep = cEnd;
        }
        if (trackType === 2 && trackNumber > 0) {
          const codec = mapEbmlCodec(codecId);
          if (codec) {
            return {
              trackNumber,
              codecId,
              codec,
              description,
              sampleRate,
              numberOfChannels
            };
          }
        }
      }
      pos = elemEnd;
    }
    return null;
  }

  function parseEbmlCues(u8, start, end, segDataOffset, timestampScale, preferredTrack) {
    const cues = [];
    let pos = start;
    while (pos < end) {
      const id = readVint(u8, pos, true);
      if (!id) break;
      const sz = readVint(u8, pos + id.len, false);
      if (!sz) break;
      const dataStart = pos + id.len + sz.len;
      const elemEnd = Math.min(end, dataStart + sz.val);
      if (id.val === 0xbb) {
        let cp = dataStart;
        let cueTime = -1;
        let fallbackPos = -1;
        let trackPos = -1;
        while (cp < elemEnd) {
          const cid = readVint(u8, cp, true);
          if (!cid) break;
          const csz = readVint(u8, cp + cid.len, false);
          if (!csz) break;
          const cData = cp + cid.len + csz.len;
          const cEnd = Math.min(elemEnd, cData + csz.val);
          if (cid.val === 0xb3) {
            cueTime = readEbmlUint(u8, cData, cEnd - cData);
          } else if (cid.val === 0xb7) {
            let tp = cData;
            let tNum = 0;
            let cPos = -1;
            while (tp < cEnd) {
              const tid = readVint(u8, tp, true);
              if (!tid) break;
              const tsz = readVint(u8, tp + tid.len, false);
              if (!tsz) break;
              const tData = tp + tid.len + tsz.len;
              const tEnd = Math.min(cEnd, tData + tsz.val);
              if (tid.val === 0xf7) tNum = readEbmlUint(u8, tData, tEnd - tData);
              else if (tid.val === 0xf1) cPos = readEbmlUint(u8, tData, tEnd - tData);
              tp = tEnd;
            }
            if (cPos >= 0) {
              if (fallbackPos < 0) fallbackPos = cPos;
              if (tNum === preferredTrack) trackPos = cPos;
            }
          }
          cp = cEnd;
        }
        const chosenPos = trackPos >= 0 ? trackPos : fallbackPos;
        if (cueTime >= 0 && chosenPos >= 0) {
          cues.push({
            timeSec: (cueTime * timestampScale) / 1e9,
            clusterOffset: segDataOffset + chosenPos
          });
        }
      }
      pos = elemEnd;
    }
    cues.sort((a, b) => a.timeSec - b.timeSec);
    return cues;
  }

  async function readEbmlElementAt(file, fileOffset, maxBytes, signal) {
    const hdr = await readSlice(file, fileOffset, fileOffset + 16, signal);
    const id = readVint(hdr, 0, true);
    if (!id) return null;
    const sz = readVint(hdr, id.len, false);
    if (!sz || sz.unknownSize || sz.val > maxBytes) return null;
    const dataOffset = fileOffset + id.len + sz.len;
    const data = await readSlice(file, dataOffset, dataOffset + sz.val, signal);
    return { id: id.val, data };
  }

  async function parseEbmlAudioIndex(file, signal) {
    const head = await readSlice(file, 0, 131072, signal);
    if (head.length < 16) return null;
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) {
      return null;
    }

    let pos = 0;
    const ebmlId = readVint(head, pos, true);
    if (!ebmlId || ebmlId.val !== 0x1a45dfa3) return null;
    const ebmlSz = readVint(head, pos + ebmlId.len, false);
    if (!ebmlSz) return null;
    pos += ebmlId.len + ebmlSz.len + ebmlSz.val;

    const segId = readVint(head, pos, true);
    if (!segId || segId.val !== 0x18538067) return null;
    const segSz = readVint(head, pos + segId.len, false);
    if (!segSz) return null;
    const segDataOffset = pos + segId.len + segSz.len;
    const segEnd = segSz.unknownSize ? file.size : Math.min(file.size, segDataOffset + segSz.val);

    pos = segDataOffset;
    const seeks = {};
    let info = null;
    let track = null;
    let firstClusterOffset = 0;

    while (pos + 4 < head.length) {
      const id = readVint(head, pos, true);
      if (!id) break;
      const sz = readVint(head, pos + id.len, false);
      if (!sz) break;
      const dataStart = pos + id.len + sz.len;
      if (id.val === 0x1f43b675) {
        firstClusterOffset = pos;
        break;
      }
      if (sz.unknownSize || dataStart + sz.val > head.length) {
        pos = dataStart + (sz.unknownSize ? 0 : sz.val);
        break;
      }
      const elemEnd = dataStart + sz.val;
      if (id.val === 0x114d9b74) {
        Object.assign(seeks, parseSeekHead(head, dataStart, elemEnd, segDataOffset));
      } else if (id.val === 0x1549a966) {
        info = parseEbmlInfo(head, dataStart, elemEnd);
      } else if (id.val === 0x1654ae6b) {
        track = parseEbmlTracks(head, dataStart, elemEnd);
      }
      pos = elemEnd;
    }

    if (!info && seeks[0x1549a966]) {
      const el = await readEbmlElementAt(file, seeks[0x1549a966], 1024 * 1024, signal);
      if (el && el.id === 0x1549a966) info = parseEbmlInfo(el.data, 0, el.data.length);
    }
    if (!track && seeks[0x1654ae6b]) {
      const el = await readEbmlElementAt(file, seeks[0x1654ae6b], 2 * 1024 * 1024, signal);
      if (el && el.id === 0x1654ae6b) track = parseEbmlTracks(el.data, 0, el.data.length);
    }
    if (!track) return null;
    if (!info) info = { timestampScale: 1000000, durationSec: 0 };

    let cues = [];
    if (seeks[0x1c53bb6b]) {
      const el = await readEbmlElementAt(file, seeks[0x1c53bb6b], 8 * 1024 * 1024, signal);
      if (el && el.id === 0x1c53bb6b) {
        cues = parseEbmlCues(
          el.data,
          0,
          el.data.length,
          segDataOffset,
          info.timestampScale,
          track.trackNumber
        );
      }
    }

    if (!firstClusterOffset) {
      firstClusterOffset = pos > segDataOffset ? pos : segDataOffset;
    }

    return {
      container: 'ebml',
      segDataOffset,
      segEnd,
      firstClusterOffset,
      timestampScale: info.timestampScale,
      durationSec: info.durationSec,
      trackNumber: track.trackNumber,
      codecId: track.codecId,
      codec: track.codec,
      description: track.description,
      sampleRate: track.sampleRate,
      numberOfChannels: track.numberOfChannels,
      cues
    };
  }

  function findEbmlClusterOffset(index, startSec) {
    if (startSec <= 1) return index.firstClusterOffset;
    if (index.cues && index.cues.length) {
      const target = Math.max(0, startSec - 2);
      let lo = 0;
      let hi = index.cues.length - 1;
      let best = index.cues[0].clusterOffset;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (index.cues[mid].timeSec <= target) {
          best = index.cues[mid].clusterOffset;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return Math.max(index.firstClusterOffset, best);
    }
    return index.firstClusterOffset;
  }

  function extractFramesFromBlock(buf, dataStart, dataEnd, trackNumber, clusterTime, timestampScale, startSec, endSec, outPackets) {
    const trk = readVint(buf, dataStart, false);
    if (!trk || trk.val !== trackNumber) return false;
    let p = dataStart + trk.len;
    if (p + 3 > dataEnd) return false;

    const relTime = readI16BE(buf, p);
    const flags = buf[p + 2];
    p += 3;

    const blockTimeSec = ((clusterTime + relTime) * timestampScale) / 1e9;
    if (blockTimeSec > endSec + 1.5) return true; // signal past window
    if (blockTimeSec < startSec - 1.0) return false;

    const lacing = (flags >> 1) & 0x03;
    const timestampUs = Math.max(0, Math.round(blockTimeSec * 1e6));

    if (lacing === 0) {
      if (p < dataEnd) {
        outPackets.push({ timestampUs, data: buf.slice(p, dataEnd) });
      }
      return false;
    }

    if (p >= dataEnd) return false;
    const frameCount = buf[p++] + 1;
    const frameSizes = [];

    if (lacing === 1) {
      // Xiph lacing
      let used = 0;
      for (let i = 0; i < frameCount - 1; i++) {
        let s = 0;
        while (p < dataEnd) {
          const b = buf[p++];
          s += b;
          if (b < 255) break;
        }
        frameSizes.push(s);
        used += s;
      }
      frameSizes.push(Math.max(0, (dataEnd - p) - used));
    } else if (lacing === 2) {
      // Fixed-size lacing
      const each = Math.floor((dataEnd - p) / frameCount);
      for (let i = 0; i < frameCount; i++) frameSizes.push(each);
    } else {
      // EBML lacing
      const first = readVint(buf, p, false);
      if (!first) return false;
      p += first.len;
      let prevSize = first.val;
      let used = prevSize;
      frameSizes.push(prevSize);
      for (let i = 1; i < frameCount - 1; i++) {
        const delta = readVint(buf, p, false);
        if (!delta) return false;
        p += delta.len;
        const bias = Math.pow(2, 7 * delta.len - 1) - 1;
        prevSize += delta.val - bias;
        if (prevSize < 0) return false;
        frameSizes.push(prevSize);
        used += prevSize;
      }
      frameSizes.push(Math.max(0, (dataEnd - p) - used));
    }

    const frameStepUs = frameCount > 1 ? 20000 : 0;
    for (let i = 0; i < frameSizes.length; i++) {
      const sz = frameSizes[i];
      if (p + sz > dataEnd) break;
      if (sz > 0) {
        outPackets.push({
          timestampUs: timestampUs + i * frameStepUs,
          data: buf.slice(p, p + sz)
        });
      }
      p += sz;
    }
    return false;
  }

  function parseClusterBytes(buf, clusterStart, clusterEnd, index, startSec, endSec, outPackets) {
    let clusterTime = 0;
    let pos = clusterStart;
    let pastEnd = false;

    while (pos < clusterEnd) {
      const id = readVint(buf, pos, true);
      if (!id) break;
      const sz = readVint(buf, pos + id.len, false);
      if (!sz || sz.unknownSize) break;
      const dataStart = pos + id.len + sz.len;
      const elemEnd = Math.min(clusterEnd, dataStart + sz.val);

      if (id.val === 0xe7) {
        clusterTime = readEbmlUint(buf, dataStart, elemEnd - dataStart);
      } else if (id.val === 0xa3) {
        if (extractFramesFromBlock(
          buf, dataStart, elemEnd, index.trackNumber, clusterTime,
          index.timestampScale, startSec, endSec, outPackets
        )) {
          pastEnd = true;
        }
      } else if (id.val === 0xa0) {
        let gp = dataStart;
        while (gp < elemEnd) {
          const gid = readVint(buf, gp, true);
          if (!gid) break;
          const gsz = readVint(buf, gp + gid.len, false);
          if (!gsz || gsz.unknownSize) break;
          const gData = gp + gid.len + gsz.len;
          const gEnd = Math.min(elemEnd, gData + gsz.val);
          if (gid.val === 0xa1) {
            if (extractFramesFromBlock(
              buf, gData, gEnd, index.trackNumber, clusterTime,
              index.timestampScale, startSec, endSec, outPackets
            )) {
              pastEnd = true;
            }
          }
          gp = gEnd;
        }
      }

      if (pastEnd) return true;
      pos = elemEnd;
    }
    return pastEnd;
  }

  async function extractEbmlAudioPackets(file, index, startSec, endSec, signal) {
    const packets = [];
    let filePos = findEbmlClusterOffset(index, startSec);
    const limit = Math.min(file.size, index.segEnd || file.size);

    while (filePos + 8 < limit) {
      const hdr = await readSlice(file, filePos, filePos + 16, signal);
      const id = readVint(hdr, 0, true);
      if (!id) break;
      const sz = readVint(hdr, id.len, false);
      if (!sz) break;
      const headerBytes = id.len + sz.len;

      if (id.val === 0x1c53bb6b || id.val === 0x1254c367) {
        // Cues / Tags at tail of file
        break;
      }

      if (id.val !== 0x1f43b675) {
        if (sz.unknownSize) break;
        filePos += headerBytes + sz.val;
        continue;
      }

      if (sz.unknownSize) break;
      if (sz.val > MAX_CLUSTER_BYTES) {
        filePos += headerBytes + sz.val;
        continue;
      }

      const clusterDataStart = filePos + headerBytes;
      const clusterEnd = Math.min(limit, clusterDataStart + sz.val);
      const clusterBuf = await readSlice(file, clusterDataStart, clusterEnd, signal);
      const pastEnd = parseClusterBytes(
        clusterBuf, 0, clusterBuf.length, index, startSec, endSec, packets
      );
      if (pastEnd) break;
      filePos = clusterEnd;
    }

    return packets;
  }

  // -------------------- Unified Index & WebCodecs PCM Analyzer --------------------

  async function parseMediaAudioIndex(file, signal) {
    if (!file || file.size < 32) return null;
    const probe = await readSlice(file, 0, 16, signal);
    if (probe.length < 8) return null;

    if (probe[0] === 0x1a && probe[1] === 0x45 && probe[2] === 0xdf && probe[3] === 0xa3) {
      return parseEbmlAudioIndex(file, signal);
    }

    const boxType = String.fromCharCode(probe[4], probe[5], probe[6], probe[7]);
    if (boxType === 'ftyp' || boxType === 'moov' || boxType === 'free' || boxType === 'wide') {
      return parseMp4AudioIndex(file, signal);
    }

    return null;
  }

  async function extractAudioPackets(file, index, startSec, endSec, signal) {
    if (!index) return [];
    if (index.container === 'mp4') {
      return extractMp4AudioPackets(file, index, startSec, endSec, signal);
    }
    if (index.container === 'ebml') {
      return extractEbmlAudioPackets(file, index, startSec, endSec, signal);
    }
    return [];
  }

  function extractAudioDataPeakAndEnergy(audioData, buckets, bucketSec) {
    const frames = audioData.numberOfFrames;
    const channels = audioData.numberOfChannels || 1;
    const sampleRate = audioData.sampleRate || 48000;
    const format = audioData.format || 'f32-planar';
    const baseSec = audioData.timestamp / 1e6;
    const isPlanar = format.endsWith('-planar');

    const channelBuffers = [];
    if (isPlanar) {
      for (let ch = 0; ch < channels; ch++) {
        const arr = allocateSampleArray(format, frames);
        audioData.copyTo(arr, { planeIndex: ch });
        channelBuffers.push(arr);
      }
    } else {
      const arr = allocateSampleArray(format, frames * channels);
      audioData.copyTo(arr, { planeIndex: 0 });
      channelBuffers.push(arr);
    }

    const normScale = getNormScale(format);
    const normOffset = format.startsWith('u8') ? -128 : 0;

    for (let i = 0; i < frames; i++) {
      let frameAbsMax = 0;
      let frameSqSum = 0;
      if (isPlanar) {
        for (let ch = 0; ch < channels; ch++) {
          const s = (channelBuffers[ch][i] + normOffset) * normScale;
          const a = s < 0 ? -s : s;
          if (a > frameAbsMax) frameAbsMax = a;
          frameSqSum += s * s;
        }
      } else {
        const base = i * channels;
        const buf = channelBuffers[0];
        for (let ch = 0; ch < channels; ch++) {
          const s = (buf[base + ch] + normOffset) * normScale;
          const a = s < 0 ? -s : s;
          if (a > frameAbsMax) frameAbsMax = a;
          frameSqSum += s * s;
        }
      }

      const t = baseSec + i / sampleRate;
      if (t < 0) continue;
      const bIdx = Math.floor(t / bucketSec);
      let b = buckets.get(bIdx);
      if (!b) {
        b = { idx: bIdx, time: bIdx * bucketSec, sumSq: 0, count: 0, peak: 0 };
        buckets.set(bIdx, b);
      }
      b.sumSq += frameSqSum / channels;
      b.count += 1;
      if (frameAbsMax > b.peak) b.peak = frameAbsMax;
    }
  }

  function allocateSampleArray(format, length) {
    if (format.startsWith('f32')) return new Float32Array(length);
    if (format.startsWith('s16')) return new Int16Array(length);
    if (format.startsWith('s32')) return new Int32Array(length);
    return new Uint8Array(length);
  }

  function getNormScale(format) {
    if (format.startsWith('f32')) return 1;
    if (format.startsWith('s16')) return 1 / 32768;
    if (format.startsWith('s32')) return 1 / 2147483648;
    return 1 / 128;
  }

  async function resolveAudioDecoderConfig(index) {
    if (typeof AudioDecoder !== 'function') return null;

    const candidates = [];
    const base = {
      codec: index.codec,
      sampleRate: index.sampleRate || 48000,
      numberOfChannels: index.numberOfChannels || 2
    };

    if (index.description && index.description.length > 0) {
      candidates.push({ ...base, description: index.description });
    }
    if (index.codec === 'opus') {
      candidates.push({ ...base });
    } else if (index.codec.startsWith('mp4a')) {
      candidates.push({ ...base, codec: 'mp4a.40.2', ...(index.description ? { description: index.description } : {}) });
      candidates.push({ ...base, codec: 'mp4a.40.2' });
    } else if (!index.description) {
      candidates.push({ ...base });
    }

    for (const cfg of candidates) {
      try {
        const support = await AudioDecoder.isConfigSupported(cfg);
        if (support && support.supported) return support.config || cfg;
      } catch {}
    }
    return null;
  }

  async function decodePacketsToBuckets(index, packets, bucketSec = DEFAULT_BUCKET_SEC, signal) {
    if (!packets.length) return [];
    const config = await resolveAudioDecoderConfig(index);
    if (!config) return null;

    throwIfAborted(signal);
    const bucketMap = new Map();
    let decodeError = null;

    const decoder = new AudioDecoder({
      output(audioData) {
        try {
          extractAudioDataPeakAndEnergy(audioData, bucketMap, bucketSec);
        } finally {
          audioData.close();
        }
      },
      error(err) {
        decodeError = err;
      }
    });

    try {
      decoder.configure(config);
      for (let i = 0; i < packets.length; i++) {
        if (signal && signal.aborted) break;
        if (decodeError) break;
        const p = packets[i];
        decoder.decode(new EncodedAudioChunk({
          type: 'key',
          timestamp: p.timestampUs,
          data: p.data
        }));
      }
      throwIfAborted(signal);
      if (!decodeError) {
        await decoder.flush();
      }
    } finally {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {}
    }

    if (decodeError && !bucketMap.size) return null;

    const sortedKeys = Array.from(bucketMap.keys()).sort((a, b) => a - b);
    return sortedKeys.map(k => {
      const b = bucketMap.get(k);
      return {
        time: b.time,
        rms: b.count > 0 ? Math.sqrt(b.sumSq / b.count) : 0,
        peak: b.peak
      };
    });
  }

  // -------------------- Spectral Fingerprinting (Intro Detection) --------------------

  const INTRO_BAND_FREQS = [85, 125, 180, 260, 370, 520, 740, 1050, 1480, 2100, 2900, 3600];
  const INTRO_MAX_SCAN_SEC = 360;
  const INTRO_FRAME_SEC = 0.5;
  const INTRO_SILENT_RMS_MAX = 0.002;

  function computeSpectralVector(samples, count, sampleRate) {
    // Subsample to ~8000 Hz for fast Goertzel evaluation
    const step = Math.max(1, Math.round(sampleRate / 8000));
    const effRate = sampleRate / step;
    const n = Math.floor(count / step);
    if (n < 16) return { vec: new Float32Array(INTRO_BAND_FREQS.length), rms: 0, silent: true };

    let sumSq = 0;
    for (let i = 0; i < count; i += step) {
      const v = samples[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / n);
    if (rms < INTRO_SILENT_RMS_MAX) {
      return { vec: new Float32Array(INTRO_BAND_FREQS.length), rms, silent: true };
    }

    const vec = new Float32Array(INTRO_BAND_FREQS.length);
    let mean = 0;
    for (let b = 0; b < INTRO_BAND_FREQS.length; b++) {
      const freq = INTRO_BAND_FREQS[b];
      if (freq >= effRate * 0.48) {
        vec[b] = 0;
        continue;
      }
      const coeff = 2 * Math.cos((2 * Math.PI * freq) / effRate);
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < count; i += step) {
        const s0 = samples[i] + coeff * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      const power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
      const val = Math.log1p(Math.sqrt(power) / n * 100);
      vec[b] = val;
      mean += val;
    }

    mean /= vec.length;
    let normSq = 0;
    for (let b = 0; b < vec.length; b++) {
      vec[b] -= mean;
      normSq += vec[b] * vec[b];
    }

    const norm = Math.sqrt(normSq);
    if (norm > 1e-6) {
      for (let b = 0; b < vec.length; b++) vec[b] /= norm;
    }
    return { vec, rms, silent: norm <= 1e-6 };
  }

  async function decodePacketsToSpectralFrames(index, packets, frameSec = INTRO_FRAME_SEC, signal) {
    if (!packets.length) return [];
    const config = await resolveAudioDecoderConfig(index);
    if (!config) return null;

    throwIfAborted(signal);
    const frameMap = new Map();
    let decodeError = null;
    let detectedRate = index.sampleRate || 48000;

    const decoder = new AudioDecoder({
      output(audioData) {
        try {
          const sampleRate = audioData.sampleRate || detectedRate;
          detectedRate = sampleRate;
          const frames = audioData.numberOfFrames;
          const channels = audioData.numberOfChannels;
          const format = audioData.format || 'f32-planar';
          const isPlanar = format.endsWith('-planar');
          const scale = getNormScale(format);
          const startTime = audioData.timestamp / 1e6;
          const step = Math.max(1, Math.round(sampleRate / 8000));
          const maxPerFrame = Math.ceil((frameSec * sampleRate) / step) + 16;

          const plane0 = allocateSampleArray(format, isPlanar ? frames : frames * channels);
          audioData.copyTo(plane0, { planeIndex: 0 });

          for (let i = 0; i < frames; i += step) {
            const t = startTime + i / sampleRate;
            const key = Math.floor(t / frameSec);
            let entry = frameMap.get(key);
            if (!entry) {
              entry = {
                time: key * frameSec,
                buf: new Float32Array(maxPerFrame),
                len: 0,
                effRate: sampleRate / step
              };
              frameMap.set(key, entry);
            }
            if (entry.len < entry.buf.length) {
              const raw = isPlanar ? plane0[i] : plane0[i * channels];
              entry.buf[entry.len++] = raw * scale;
            }
          }
        } finally {
          audioData.close();
        }
      },
      error(err) {
        decodeError = err;
      }
    });

    try {
      decoder.configure(config);
      for (let i = 0; i < packets.length; i++) {
        if (signal && signal.aborted) break;
        if (decodeError) break;
        const p = packets[i];
        decoder.decode(new EncodedAudioChunk({
          type: 'key',
          timestamp: p.timestampUs,
          data: p.data
        }));
      }
      throwIfAborted(signal);
      if (!decodeError) {
        await decoder.flush();
      }
    } finally {
      try {
        if (decoder.state !== 'closed') decoder.close();
      } catch {}
    }

    if (decodeError && !frameMap.size) return null;

    const sortedKeys = Array.from(frameMap.keys()).sort((a, b) => a - b);
    return sortedKeys.map(k => {
      const entry = frameMap.get(k);
      const spec = computeSpectralVector(entry.buf, entry.len, entry.effRate);
      return {
        time: entry.time,
        vec: spec.vec,
        rms: spec.rms,
        silent: spec.silent
      };
    });
  }

  async function scanIntroFingerprint(file, index, maxSec = INTRO_MAX_SCAN_SEC, signal) {
    if (!index) return null;
    const packets = await extractAudioPackets(file, index, 0, maxSec, signal);
    if (!packets.length) return null;
    return await decodePacketsToSpectralFrames(index, packets, INTRO_FRAME_SEC, signal);
  }

  // -------------------- Pure Silence Classifiers --------------------

  function isOpeningDigitalSilence(bucket) {
    return bucket.rms <= OPENING_SILENCE_RMS_MAX && bucket.peak <= OPENING_SILENCE_PEAK_MAX;
  }

  function isMidDigitalSilence(bucket) {
    return bucket.rms <= MID_SILENCE_RMS_MAX && bucket.peak <= MID_SILENCE_PEAK_MAX;
  }

  function classifyOpeningSilence(buckets, duration) {
    if (!buckets || buckets.length < 4) return { shouldSkip: false, reason: 'no-data' };

    // Must begin in pure digital silence within the first 1.0s
    let silentStartCount = 0;
    for (let i = 0; i < buckets.length && buckets[i].time < 1.0; i++) {
      if (isOpeningDigitalSilence(buckets[i])) silentStartCount++;
    }
    if (silentStartCount === 0 || !isOpeningDigitalSilence(buckets[0])) {
      return { shouldSkip: false, reason: 'audible-start' };
    }

    // Find first sustained audible audio (2 consecutive audible buckets)
    let silenceEnd = buckets[buckets.length - 1].time + DEFAULT_BUCKET_SEC;
    let audioResumed = false;
    for (let i = 0; i < buckets.length - 1; i++) {
      if (buckets[i].rms >= OPENING_AUDIBLE_RMS_MIN && buckets[i + 1].rms >= OPENING_AUDIBLE_RMS_MIN) {
        silenceEnd = buckets[i].time;
        audioResumed = true;
        break;
      }
    }

    if (!audioResumed) {
      return { shouldSkip: false, reason: 'still-silent', silenceEnd };
    }

    if (silenceEnd < OPENING_MIN_SILENCE_SEC) {
      return { shouldSkip: false, reason: 'too-short', silenceEnd };
    }

    if (Number.isFinite(duration) && duration > 0 && silenceEnd >= duration - 10) {
      return { shouldSkip: false, reason: 'reaches-end', silenceEnd };
    }

    return {
      shouldSkip: true,
      silenceStart: 0,
      silenceEnd,
      silenceDuration: silenceEnd,
      skipTo: Math.max(0, silenceEnd - 0.25)
    };
  }

  function classifyMidSilence(buckets, triggerTime, duration) {
    if (!buckets || !buckets.length) return { shouldSkip: false, reason: 'no-data' };

    // Find bucket closest to triggerTime
    let centerIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < buckets.length; i++) {
      const dist = Math.abs(buckets[i].time - triggerTime);
      if (dist < bestDist) {
        bestDist = dist;
        centerIdx = i;
      }
    }
    if (centerIdx === -1 || bestDist > 1.5 || !isMidDigitalSilence(buckets[centerIdx])) {
      return { shouldSkip: false, reason: 'not-digital-silence' };
    }

    // Walk backward to start of contiguous digital silence
    let startIdx = centerIdx;
    while (startIdx > 0 && isMidDigitalSilence(buckets[startIdx - 1])) {
      startIdx--;
    }

    // Walk forward until sustained audio resumes (2 consecutive buckets >= MID_AUDIBLE_RMS_MIN)
    // or non-digital-silence audio appears
    let endIdx = centerIdx;
    let audioResumed = false;
    for (let i = centerIdx + 1; i < buckets.length; i++) {
      if (isMidDigitalSilence(buckets[i])) {
        endIdx = i;
        continue;
      }
      // Reached non-digital-zero audio; wait up to a tiny fade-in for sustained sound
      if (
        i + 1 < buckets.length &&
        buckets[i].rms >= MID_AUDIBLE_RMS_MIN &&
        buckets[i + 1].rms >= MID_AUDIBLE_RMS_MIN
      ) {
        audioResumed = true;
        break;
      }
      if (buckets[i].rms >= MID_AUDIBLE_RMS_MIN) {
        audioResumed = true;
        break;
      }
      // Faint transition sound (< MID_AUDIBLE_RMS_MIN) -> check next few buckets for real resumption
      let resumedSoon = false;
      for (let j = i + 1; j < Math.min(buckets.length, i + 8); j++) {
        if (buckets[j].rms >= MID_AUDIBLE_RMS_MIN) {
          resumedSoon = true;
          break;
        }
      }
      if (resumedSoon) {
        audioResumed = true;
        break;
      }
      // Otherwise it is real quiet scene audio, not digital silence
      return { shouldSkip: false, reason: 'quiet-scene-audio' };
    }

    const silenceStart = buckets[startIdx].time;
    const silenceEnd = buckets[endIdx].time + DEFAULT_BUCKET_SEC;
    const silenceDuration = silenceEnd - silenceStart;

    if (Number.isFinite(duration) && duration > 0 && silenceEnd >= duration - 5) {
      return {
        shouldSkip: false,
        reason: 'reaches-end',
        silenceStart,
        silenceEnd,
        silenceDuration
      };
    }

    if (!audioResumed) {
      return {
        shouldSkip: false,
        reason: 'still-silent',
        silenceStart,
        silenceEnd,
        silenceDuration
      };
    }

    if (silenceDuration < MID_MIN_SILENCE_SEC) {
      return {
        shouldSkip: false,
        reason: 'too-short',
        silenceStart,
        silenceEnd,
        silenceDuration
      };
    }

    return {
      shouldSkip: true,
      silenceStart,
      silenceEnd,
      silenceDuration,
      skipTo: Math.max(triggerTime + 1, silenceEnd - 0.3)
    };
  }

  // -------------------- High-level Scanners & Probe Fallback --------------------

  async function scanOpeningSilence(file, index, duration, signal) {
    if (!index) return { shouldSkip: false, reason: 'unsupported-container' };

    const chunkWindows = [
      [0, 60],
      [0, 120],
      [0, OPENING_MAX_SCAN_SEC]
    ];

    for (let w = 0; w < chunkWindows.length; w++) {
      const [startSec, endSec] = chunkWindows[w];
      const clampedEnd = Number.isFinite(duration) && duration > 0
        ? Math.min(endSec, duration)
        : endSec;
      const packets = await extractAudioPackets(file, index, startSec, clampedEnd, signal);
      if (!packets.length) return { shouldSkip: false, reason: 'no-packets' };
      const buckets = await decodePacketsToBuckets(index, packets, DEFAULT_BUCKET_SEC, signal);
      if (!buckets) return { shouldSkip: false, reason: 'decoder-unavailable' };
      const res = classifyOpeningSilence(buckets, duration);
      if (res.shouldSkip || res.reason !== 'still-silent') {
        return res;
      }
      if (Number.isFinite(duration) && clampedEnd >= duration - 10) {
        return { shouldSkip: false, reason: 'reaches-end', silenceEnd: clampedEnd };
      }
    }

    return { shouldSkip: false, reason: 'exceeded-max-scan' };
  }

  async function scanMidSilence(file, index, triggerTime, duration, signal) {
    if (!index) return { shouldSkip: false, reason: 'unsupported-container' };

    const scanStart = Math.max(0, triggerTime - 4);
    const maxEnd = Number.isFinite(duration) && duration > 0
      ? Math.min(duration, triggerTime + MID_MAX_SCAN_SEC)
      : triggerTime + MID_MAX_SCAN_SEC;

    for (let chunkEnd = Math.min(maxEnd, triggerTime + 60); chunkEnd <= maxEnd; chunkEnd += 60) {
      const packets = await extractAudioPackets(file, index, scanStart, chunkEnd, signal);
      if (!packets.length) return { shouldSkip: false, reason: 'no-packets' };
      const buckets = await decodePacketsToBuckets(index, packets, DEFAULT_BUCKET_SEC, signal);
      if (!buckets) return { shouldSkip: false, reason: 'decoder-unavailable' };
      const res = classifyMidSilence(buckets, triggerTime, duration);
      if (res.shouldSkip || res.reason !== 'still-silent') {
        return res;
      }
      if (chunkEnd >= maxEnd) return res;
    }

    return { shouldSkip: false, reason: 'exceeded-max-scan' };
  }

  async function fallbackProbeSilence(objectUrl, startSec, maxScanSec, mode, duration, signal) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx || !objectUrl) return { shouldSkip: false, reason: 'unavailable' };

    const probe = document.createElement('video');
    probe.preload = 'auto';
    probe.playsInline = true;
    probe.playbackRate = 4; // Chrome mutes audio above 4.0x
    probe.setAttribute('aria-hidden', 'true');
    probe.tabIndex = -1;
    Object.assign(probe.style, {
      position: 'fixed',
      width: '1px',
      height: '1px',
      left: '-10000px',
      top: '0',
      opacity: '0',
      pointerEvents: 'none'
    });
    document.body.appendChild(probe);

    let ctx = null;
    let timer = 0;

    const cleanup = () => {
      if (timer) clearInterval(timer);
      timer = 0;
      try { probe.pause(); } catch {}
      try { probe.removeAttribute('src'); probe.load(); probe.remove(); } catch {}
      if (ctx) {
        try { void ctx.close(); } catch {}
        ctx = null;
      }
    };

    if (signal) {
      if (signal.aborted) {
        cleanup();
        return { shouldSkip: false, reason: 'aborted' };
      }
      signal.addEventListener('abort', cleanup, { once: true });
    }

    try {
      ctx = new AudioCtx();
      const source = ctx.createMediaElementSource(probe);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0;
      const samples = new Float32Array(analyser.fftSize);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      source.connect(analyser);
      analyser.connect(mute);
      mute.connect(ctx.destination);

      probe.src = objectUrl;
      await new Promise((resolve, reject) => {
        probe.addEventListener('loadedmetadata', resolve, { once: true });
        probe.addEventListener('error', () => reject(new Error('Probe load failed')), { once: true });
        probe.load();
      });

      throwIfAborted(signal);
      if (ctx.state === 'suspended') await ctx.resume();
      probe.currentTime = Math.max(0, startSec);
      await new Promise(resolve => {
        probe.addEventListener('seeked', resolve, { once: true });
      });
      throwIfAborted(signal);
      await probe.play();

      return await new Promise(resolve => {
        const buckets = [];
        let lastTime = -1;
        const limitEnd = Math.min(
          Number.isFinite(duration) && duration > 0 ? duration : startSec + maxScanSec,
          startSec + maxScanSec
        );

        timer = setInterval(() => {
          if (signal && signal.aborted) {
            cleanup();
            resolve({ shouldSkip: false, reason: 'aborted' });
            return;
          }
          const t = probe.currentTime;
          if (t <= lastTime + 0.01 && !probe.ended) return;
          lastTime = t;

          analyser.getFloatTimeDomainData(samples);
          let sumSq = 0;
          let peak = 0;
          for (let i = 0; i < samples.length; i++) {
            const v = samples[i];
            sumSq += v * v;
            const a = v < 0 ? -v : v;
            if (a > peak) peak = a;
          }
          const rms = Math.sqrt(sumSq / samples.length);
          buckets.push({ time: t, rms, peak });

          if (mode === 'opening') {
            if (buckets.length >= 6 && buckets[0].rms > OPENING_SILENCE_RMS_MAX) {
              cleanup();
              resolve({ shouldSkip: false, reason: 'audible-start' });
              return;
            }
            const res = classifyOpeningSilence(buckets, duration);
            if (res.shouldSkip || (res.reason !== 'still-silent' && res.reason !== 'no-data')) {
              cleanup();
              resolve(res);
              return;
            }
          } else {
            const res = classifyMidSilence(buckets, startSec + 1, duration);
            if (res.shouldSkip || (res.reason !== 'still-silent' && res.reason !== 'no-data')) {
              cleanup();
              resolve(res);
              return;
            }
          }

          if (probe.ended || t >= limitEnd) {
            cleanup();
            resolve({ shouldSkip: false, reason: 'exceeded-max-scan' });
          }
        }, 50);
      });
    } catch (err) {
      cleanup();
      return { shouldSkip: false, reason: err.name === 'AbortError' ? 'aborted' : 'error' };
    }
  }

  const api = {
    OPENING_SILENCE_RMS_MAX,
    OPENING_SILENCE_PEAK_MAX,
    OPENING_AUDIBLE_RMS_MIN,
    OPENING_MIN_SILENCE_SEC,
    OPENING_MAX_SCAN_SEC,
    MID_SILENCE_RMS_MAX,
    MID_SILENCE_PEAK_MAX,
    MID_AUDIBLE_RMS_MIN,
    MID_MIN_SILENCE_SEC,
    MID_MAX_SCAN_SEC,
    parseMediaAudioIndex,
    parseMp4AudioIndex,
    parseEbmlAudioIndex,
    extractAudioPackets,
    extractMp4AudioPackets,
    extractEbmlAudioPackets,
    decodePacketsToBuckets,
    computeSpectralVector,
    decodePacketsToSpectralFrames,
    scanIntroFingerprint,
    INTRO_MAX_SCAN_SEC,
    INTRO_FRAME_SEC,
    classifyOpeningSilence,
    classifyMidSilence,
    scanOpeningSilence,
    scanMidSilence,
    fallbackProbeSilence
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.xcpAudioScanner = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
