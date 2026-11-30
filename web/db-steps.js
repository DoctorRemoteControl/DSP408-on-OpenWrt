// Keep the digits that determine a DSP step, including which side of a midpoint
// a typed value lies on when two decimal strings convert to the same Number.
function decimalHundredths(value) {
  if (typeof value !== "string" && typeof value !== "number") return;
  const text = String(value).trim();
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!match || !(match[2] || match[3])) return;
  const digits = match[2] + (match[3] ?? "");
  if (!/[1-9]/.test(digits)) return { whole: 0, tail: 0 };
  const end = match[2].length + Number(match[4] ?? 0) + 2;
  const sign = match[1] === "-" ? -1 : 1;
  const kept = digits.slice(0, Math.max(0, end));
  const whole = Number(kept) * 10 ** Math.max(0, end - digits.length);
  if (!Number.isSafeInteger(whole)) return;
  const tail = /[1-9]/.test(digits.slice(Math.max(0, end))) ? sign : 0;
  return { whole: sign * whole, tail };
}

export function dbInRange(value, min, max) {
  const d = decimalHundredths(value);
  if (!d) return false;
  const lo = Math.round(min * 100), hi = Math.round(max * 100);
  return (d.whole > lo || (d.whole === lo && d.tail >= 0)) &&
    (d.whole < hi || (d.whole === hi && d.tail <= 0));
}

export function storedDbStep(value, control) {
  const d = decimalHundredths(value);
  if (!d) return NaN;
  if (control === "knee") return d.tail || d.whole % 100 ? NaN : d.whole / 100;
  if (control === "gain") {
    const lower = d.whole - (d.tail < 0 ? 1 : 0);
    const step = lower < -2000 ? 50 : 10;
    return Math.floor((lower + step / 2) / step) * step / 100;
  }
  const step = control === "threshold" || (control === "matrix" && d.whole < -2000) ? 50 : 10;
  return Math.trunc(d.whole / step) * step / 100 || 0;
}
