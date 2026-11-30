import { t } from "./i18n.js";
import { firTapCount as FIR_TAPS } from "./settings-fields.js";

export { FIR_TAPS };
export const FIR_RATE = 96000;
export const FIR_MAX_BYTES = 32768;
export const MEASUREMENT_MAX_BYTES = 512 * 1024;
const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

// The caller supplies ascending validated nodes. The binary search is also used
// for measured traces, which can have many more points and arbitrary dB levels.
export function targetDb(points, hz) {
  let left = 0;
  let right = points.length - 1;
  if (hz <= points[left].hz) return points[left].db;
  if (hz >= points[right].hz) return points[right].db;
  while (right - left > 1) {
    const middle = (left + right) >>> 1;
    if (hz < points[middle].hz) right = middle;
    else left = middle;
  }
  const a = points[left], b = points[right];
  const span = b.hz / a.hz;
  const fraction = Number.isFinite(span) ? Math.log(hz / a.hz) / Math.log(span)
    : (Math.log(hz) - Math.log(a.hz)) / (Math.log(b.hz) - Math.log(a.hz));
  return (1 - fraction) * a.db + fraction * b.db;
}

const designSize = 8192;
let cosineTable;

export function designFir(points) {
  if (!points.length || points.some(({ hz, db }, i) => !Number.isFinite(hz) || hz < 20 || hz > 20000 ||
      !Number.isFinite(db) || db < -24 || db > 12 || (i > 0 && hz <= points[i - 1].hz))) {
    throw new RangeError("Invalid FIR design points");
  }
  const center = FIR_TAPS / 2;
  const taps = new Float32Array(FIR_TAPS);
  let end = points.length - 1;
  while (end > 0 && points[end - 1].db === points[end].db) end--;
  const base = 10 ** (points[end].db / 20);
  taps[center] = base;
  if (end === 0) return taps;

  // Sample the even magnitude spectrum. Its constant high shelf contributes
  // only at lag zero, so the inverse cosine sum only visits nonconstant bins.
  const binHz = FIR_RATE / designSize;
  const spectrum = new Float64Array(Math.ceil(points[end].hz / binHz));
  for (let k = 0; k < spectrum.length; k++) {
    spectrum[k] = 10 ** (targetDb(points, k * binHz) / 20) - base;
  }
  cosineTable ??= Float64Array.from({ length: designSize }, (_, k) => Math.cos(2 * Math.PI * k / designSize));

  // The periodic Hann window peaks at the integer center, giving a causal,
  // linear-phase FIR with 256 samples of delay (2.667 ms). Endpoint 0 is zero.
  for (let lag = 0; lag < center; lag++) {
    let sum = 0;
    let phase = lag;
    for (let k = 1; k < spectrum.length; k++) {
      sum += spectrum[k] * cosineTable[phase];
      phase = (phase + lag) & (designSize - 1);
    }
    const window = (1 + cosineTable[lag * designSize / FIR_TAPS]) / 2;
    const value = (spectrum[0] + 2 * sum) / designSize * window + (lag === 0 ? base : 0);
    taps[center - lag] = taps[center + lag] = value;
  }
  return taps;
}

// Evaluate the actual coefficient polynomial at exp(-jω), including the phase
// of asymmetric imported filters. Only one sine and cosine per plot frequency.
export function responseDb(taps, hz) {
  const angle = -2 * Math.PI * hz / FIR_RATE;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  let real = 0, imaginary = 0;
  for (let i = taps.length - 1; i >= 0; i--) {
    const nextReal = real * cosine - imaginary * sine + taps[i];
    imaginary = real * sine + imaginary * cosine;
    real = nextReal;
  }
  return 20 * Math.log10(Math.hypot(real, imaginary));
}

// The device uses strtof directly. If Number(token) rounded to an exact
// Float32 midpoint, compare the original decimal to that midpoint exactly.
function compareDecimalMagnitude(token, midpoint) {
  const [mantissa, exponent = "0"] = token.replace(/^[+-]/, "").toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const power = Number(exponent) - fraction.length;
  let left = BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, power));
  while (!Number.isInteger(midpoint)) {
    midpoint *= 2;
    left *= 2n;
  }
  const right = BigInt(midpoint) * 10n ** BigInt(Math.max(0, -power));
  return left < right ? -1 : left > right ? 1 : 0;
}

function decimalFloat32(token) {
  const value = Number(token);
  const magnitude = Math.abs(value);
  const rounded = Math.fround(magnitude);
  if (magnitude === rounded) return Math.fround(value);
  // Treat 2^128 as the virtual neighbor above the largest finite Float32.
  const nearest = Math.min(rounded, 2 ** 128);
  const other = 2 * magnitude - nearest;
  if (other < 0 || other > 2 ** 128 || (other !== Math.fround(other) && other !== 2 ** 128)) {
    return Math.fround(value);
  }
  const direction = compareDecimalMagnitude(token, magnitude);
  if (direction === Math.sign(other - nearest)) return Math.fround(Math.sign(value) * other);
  return Math.fround(value);
}

function invalidCoefficient() {
  return new RangeError(t("Use finite 32-bit floating-point numbers with at most 63 characters each"));
}

function checkCount(count) {
  if (count !== FIR_TAPS) throw new RangeError(t("Expected {0} FIR coefficients. Found {1}.", FIR_TAPS, count));
}

export function parseFirText(text) {
  if (text.length > FIR_MAX_BYTES) throw new RangeError(t("File exceeds 32 KiB"));
  const tokens = text.split(/[ \t\r\n\v\f,;]+/).filter(Boolean);
  checkCount(tokens.length);
  return Float32Array.from(tokens, token => {
    if (token.length > 63 || !decimal.test(token)) throw invalidCoefficient();
    const value = decimalFloat32(token);
    if (!Number.isFinite(value)) throw invalidCoefficient();
    return value;
  });
}

export function exportFirText(taps) {
  checkCount(taps.length);
  const lines = Array.from(taps, value => {
    if (typeof value !== "number" || !Number.isFinite(Math.fround(value))) throw invalidCoefficient();
    const rounded = Math.fround(value);
    // Nine significant decimal digits recover every Float32 on import.
    return Object.is(rounded, -0) ? "-0.0" : String(Number(rounded.toPrecision(9)));
  });
  return lines.join("\n") + "\n";
}

export function parseMeasurement(text) {
  const tooLarge = () => new RangeError(t("Measurement file exceeds 512 KiB or 8192 points"));
  const invalid = () => new RangeError(t("Use a frequency in Hz and a measured level in dB on each row"));
  const badFrequency = () => new RangeError(t("Measurement frequencies must be positive and unique"));
  if (text.length > MEASUREMENT_MAX_BYTES || new TextEncoder().encode(text).length > MEASUREMENT_MAX_BYTES) throw tooLarge();
  const points = [];
  let separator, columns = 2, frequency = 0, level = 1;
  for (const [raw] of text.matchAll(/[^\r\n]+/g)) {
    const line = raw.trim();
    if (!line) continue;
    const first = separator === undefined;
    if (first) separator = line.includes(",") ? "," : line.includes(";") ? ";" : /\s+/;
    const fields = line.split(separator).map(field => field.trim());
    if (first && !decimal.test(fields[0])) {
      const names = fields.map(field => field.toLowerCase());
      const hzColumns = names.filter(name => name === "hz" || name === "frequency_hz");
      const dbColumns = names.filter(name => name === "db" || name === "measured_db");
      if (hzColumns.length !== 1 || dbColumns.length !== 1 ||
          (names.length > 2 && dbColumns[0] !== "measured_db")) throw invalid();
      columns = names.length;
      frequency = names.indexOf(hzColumns[0]);
      level = names.indexOf(dbColumns[0]);
      continue;
    }
    if (points.length === 8192) throw tooLarge();
    if (fields.length !== columns || fields.some(field => !decimal.test(field) || !Number.isFinite(Number(field)))) {
      throw invalid();
    }
    const hz = Number(fields[frequency]);
    if (hz <= 0) throw badFrequency();
    points.push({ hz, db: Number(fields[level]) });
  }
  if (!points.length) throw invalid();
  points.sort((a, b) => a.hz - b.hz);
  if (points.some((point, i) => i > 0 && point.hz === points[i - 1].hz)) throw badFrequency();
  return points;
}
