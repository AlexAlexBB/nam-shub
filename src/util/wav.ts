/**
 * WAV helpers.
 *
 * - `encodeWav` turns mono Float32 PCM into a 16-bit PCM WAV Blob for export
 *   (MediaRecorder cannot emit WAV, so it is encoded here).
 * - `stripWavHeader` unwraps a WAV container if an engine hands back one
 *   instead of bare samples.
 */

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  return new Blob([encodeWavBuffer(samples, sampleRate)], { type: 'audio/wav' });
}

export function encodeWavBuffer(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const bytesPerSample = 2;
  const buffer = new ArrayBuffer(44 + samples.length * bytesPerSample);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  const dataSize = samples.length * bytesPerSample;
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return buffer;
}

export interface DecodedPcm {
  pcm: Float32Array;
  sampleRate: number;
  bitDepth: number;
}

/**
 * If `data` is a RIFF/WAVE container, parse it into Float32 samples.
 * Bare Float32 samples should not be passed in.
 * Supports 8-bit unsigned and 16-bit signed PCM (takes channel 0 only).
 */
export function stripWavHeader(data: ArrayBuffer | Uint8Array): DecodedPcm | null {
  const buf =
    data instanceof Uint8Array
      ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      : data;
  const view = new DataView(buf);
  if (view.byteLength < 44) return null;
  const tag = (o: number) =>
    String.fromCharCode(
      view.getUint8(o),
      view.getUint8(o + 1),
      view.getUint8(o + 2),
      view.getUint8(o + 3),
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  // Walk the chunks to find fmt and data rather than assuming fixed offsets.
  let offset = 12;
  let sampleRate = 22050;
  let bitDepth = 16;
  let channels = 1;
  let dataOffset = -1;
  let dataLen = 0;
  while (offset + 8 <= view.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      // A truncated fmt chunk announces a size it does not have. DataView
      // throws RangeError past the end and this input comes from an engine, so
      // bound the read: 16 bytes covers through `bitDepth` at body + 14.
      if (body + 16 > view.byteLength) return null;
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitDepth = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLen = size;
    }
    offset = body + size + (size % 2); // chunks are word-aligned
  }
  if (dataOffset < 0) return null;
  channels = Math.max(1, channels || 1); // guard: 0 channels would infinite-loop below
  // Clamp to the bytes actually present: some encoders (e.g. meSpeak's
  // multipart path) write a data size larger than the real buffer.
  dataLen = Math.max(0, Math.min(dataLen, view.byteLength - dataOffset));

  const out: number[] = [];
  if (bitDepth === 8) {
    for (let i = 0; i < dataLen; i += channels)
      out.push((view.getUint8(dataOffset + i) - 128) / 128);
  } else if (bitDepth === 16) {
    for (let i = 0; i + 1 < dataLen; i += 2 * channels)
      out.push(view.getInt16(dataOffset + i, true) / 0x8000);
  } else {
    return null;
  }
  return { pcm: Float32Array.from(out), sampleRate, bitDepth };
}
