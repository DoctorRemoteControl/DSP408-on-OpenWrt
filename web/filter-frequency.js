// The writable FIR408, DSP408, DSP204 and DSP206 filters use 301 logarithmic frequency selectors.
const step = 1.023373891996775;
export const maxFrequencySelector = 300;

export const frequencyHz = selector => 1000 * step ** (selector - 170);

export function frequencySelector(hz) {
  const position = 170 + Math.log(hz / 1000) / Math.log(step);
  const lower = Math.floor(position);
  return lower + (position - lower > 0.5 ? 1 : 0);
}
