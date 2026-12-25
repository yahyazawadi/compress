// Pure-JS MP4/MOV atom inspector.
// Finds the first decodable audio stream (skipping Apple `apac` Spatial Audio)
// and detects HDR (BT.2020 / PQ / HLG / Dolby Vision) without calling ffmpeg.exec().

function readU32(view, offset) {
  return view.getUint32(offset, false);
}

function readU16(view, offset) {
  return view.getUint16(offset, false);
}

function readU64(view, offset) {
  const hi = view.getUint32(offset, false);
  const lo = view.getUint32(offset + 4, false);
  return hi * 0x100000000 + lo;
}

function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function* iterBoxes(bytes, view, start, end) {
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(view, offset);
    const type = readFourCC(bytes, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      size = readU64(view, offset + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;
    yield {
      type,
      start: offset,
      dataStart: offset + headerSize,
      end: offset + size,
    };
    offset += size;
  }
}

function inspectMoov(bytes, view, moovDataStart, moovEnd) {
  let streamIndex = 0;
  let audioStreamIndex = null;
  let isHDR = false;

  for (const trak of iterBoxes(bytes, view, moovDataStart, moovEnd)) {
    if (trak.type !== 'trak') continue;
    const currentIndex = streamIndex;
    streamIndex += 1;

    let handlerType = null;
    let firstCodec = null;

    for (const mdia of iterBoxes(bytes, view, trak.dataStart, trak.end)) {
      if (mdia.type !== 'mdia') continue;
      for (const child of iterBoxes(bytes, view, mdia.dataStart, mdia.end)) {
        if (child.type === 'hdlr' && child.dataStart + 12 <= child.end) {
          handlerType = readFourCC(bytes, child.dataStart + 8);
        }
        if (child.type === 'minf') {
          for (const minfChild of iterBoxes(bytes, view, child.dataStart, child.end)) {
            if (minfChild.type !== 'stbl') continue;
            for (const stblChild of iterBoxes(bytes, view, minfChild.dataStart, minfChild.end)) {
              if (stblChild.type === 'stsd' && stblChild.dataStart + 16 <= stblChild.end) {
                const entryStart = stblChild.dataStart + 8;
                const entryEnd = Math.min(stblChild.end, entryStart + readU32(view, entryStart));
                firstCodec = readFourCC(bytes, entryStart + 4);

                // VisualSampleEntry header is 78 bytes after size+type (86 bytes total).
                const visualSubStart = entryStart + 86;
                if (visualSubStart + 8 <= entryEnd) {
                  for (const sub of iterBoxes(bytes, view, visualSubStart, entryEnd)) {
                    if (sub.type === 'dvcC' || sub.type === 'dvvC') {
                      isHDR = true;
                    }
                    if (sub.type === 'colr' && sub.dataStart + 10 <= sub.end) {
                      const colrType = readFourCC(bytes, sub.dataStart);
                      if (colrType === 'nclx' || colrType === 'nclc') {
                        const primaries = readU16(view, sub.dataStart + 4);
                        const transfer = readU16(view, sub.dataStart + 6);
                        // 9 = BT.2020, 16 = PQ (SMPTE 2084), 18 = HLG (ARIB STD-B67)
                        if (primaries === 9 || transfer === 16 || transfer === 18) {
                          isHDR = true;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if (handlerType === 'soun' && audioStreamIndex === null) {
      const codec = (firstCodec || '').toLowerCase();
      if (codec && codec !== 'apac' && codec !== 'none') {
        audioStreamIndex = currentIndex;
      }
    }
  }

  return {
    audioStreamIndex,
    hasAudio: audioStreamIndex !== null,
    isHDR,
    hasZscale: false,
  };
}

export function probeMp4Buffer(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (const box of iterBoxes(bytes, view, 0, bytes.byteLength)) {
    if (box.type === 'moov') {
      return inspectMoov(bytes, view, box.dataStart, box.end);
    }
  }

  return null;
}

/**
 * Reads only the top-level MP4/MOV box headers from a browser File/Blob
 * to locate and inspect the `moov` atom without loading the entire file into JS RAM.
 */
export async function probeMp4File(file) {
  let offset = 0;
  const total = file.size;

  while (offset + 8 <= total) {
    const headerBuf = await file.slice(offset, Math.min(total, offset + 16)).arrayBuffer();
    const bytes = new Uint8Array(headerBuf);
    const view = new DataView(headerBuf);
    let size = readU32(view, 0);
    const type = readFourCC(bytes, 4);
    let headerSize = 8;

    if (size === 1) {
      if (headerBuf.byteLength < 16) break;
      size = readU64(view, 8);
      headerSize = 16;
    } else if (size === 0) {
      size = total - offset;
    }

    if (size < headerSize || offset + size > total) break;

    if (type === 'moov') {
      const moovBuf = await file.slice(offset + headerSize, offset + size).arrayBuffer();
      const moovBytes = new Uint8Array(moovBuf);
      const moovView = new DataView(moovBuf);
      return inspectMoov(moovBytes, moovView, 0, moovBytes.byteLength);
    }

    offset += size;
  }

  return null;
}

