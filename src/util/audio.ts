/**
 * Cross-browser Web Audio helpers. The compatibility axis is WebKit (Safari and
 * iOS); Chrome and Edge are Chromium and behave identically. These smooth over
 * the known Safari differences.
 */

/** Write samples to a channel: copyToChannel where present, else the older set(). */
export function writeChannel(buffer: AudioBuffer, channel: number, data: Float32Array): void {
  const buf = buffer as AudioBuffer & {
    copyToChannel?: (source: Float32Array, channelNumber: number) => void;
  };
  if (typeof buf.copyToChannel === 'function') {
    buf.copyToChannel(data, channel);
  } else {
    buffer.getChannelData(channel).set(data);
  }
}
