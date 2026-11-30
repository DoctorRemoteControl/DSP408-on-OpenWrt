import { t } from "./i18n.js";
import { frequencyHz, frequencySelector, maxFrequencySelector } from "./filter-frequency.js";
import { button, displayDecimal, element } from "./settings-fields.js";

const minHz = 20;
const maxHz = 20000;
const span = Math.log(maxHz / minHz);
const minDb = -72;
const width = 520;
const height = 247;
const left = 49;
const right = width - 20;
const top = 16;
const bottom = height - 32;
const graphX = (hz) => left + Math.log(hz / minHz) / span * (right - left);
const graphY = (db) => top + db / minDb * (bottom - top);
const bessel = Array.from({ length: 8 }, (_, index) => {
  const order = index + 1;
  // Reverse Bessel polynomial, normalized to unit gain at DC.
  const coefficients = [1];
  for (let k = 0; k < order; k++) {
    coefficients.push(coefficients[k] * 2 * (order - k) / ((k + 1) * (2 * order - k)));
  }
  const attenuation = (frequency) => {
    let real = 0, imaginary = 0;
    for (let k = order; k >= 0; k--) {
      [real, imaginary] = [coefficients[k] - imaginary * frequency, real * frequency];
    }
    return -20 * Math.log10(Math.hypot(real, imaginary));
  };
  // Scale frequency so the nominal cut-off is the half-power point.
  let low = 0, high = 16;
  for (let i = 0; i < 28; i++) {
    const midpoint = (low + high) / 2;
    if (attenuation(midpoint) > -10 * Math.log10(2)) low = midpoint;
    else high = midpoint;
  }
  const scale = (low + high) / 2;
  return (frequency) => attenuation(frequency * scale);
});

export function crossoverResponse(filter, frequency, highPass) {
  if (filter.mode === "bypass") return 0;
  const ratio = highPass ? filter.frequency_hz / frequency : frequency / filter.frequency_hz;
  const family = filter.mode.slice(0, 2);
  const slope = Number(filter.mode.slice(2));
  if (family === "bs") return bessel[slope / 6 - 1](ratio);
  if (family === "lr") return -20 * Math.log10(1 + ratio ** (slope / 6));
  return -10 * Math.log10(1 + ratio ** (slope / 3));
}

export function createCrossoverPlot(parent, { canDrag, cutoffValue, dragCutoff } = {}) {
  const figure = element("figure", "crossover-plot");
  const caption = element("figcaption");
  const track = element("div", "crossover-plot-track");
  const canvas = element("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.setAttribute("role", "img");
  track.append(canvas);
  figure.append(caption, track);
  parent.append(figure);
  let activePair;
  const draggable = canDrag ? [["hp", t("High-pass"), -7], ["lp", t("Low-pass"), -16]] : [];
  const handles = draggable.map(([pass, name, position]) => {
    const handle = button("");
    handle.className = "crossover-plot-point";
    handle.dataset.pass = pass;
    handle.style.setProperty("--y", graphY(position) / height * 100 + "%");
    let drag;
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || !activePair || !canDrag(pass)) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        hz: activePair[pass].frequency_hz, original: cutoffValue(pass) };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
      if (event.pointerId !== drag?.id || !activePair || !canDrag(pass)) return;
      const dx = event.clientX - drag.x;
      if (event.pointerType === "touch" && !drag.moved &&
          (Math.abs(dx) < 5 || Math.abs(dx) <= Math.abs(event.clientY - drag.y))) return;
      if (dx === 0 && activePair[pass].frequency_hz === drag.hz) return;
      drag.moved = true;
      const plotWidth = canvas.getBoundingClientRect().width * (right - left) / width;
      const hz = drag.hz * Math.exp(span * dx / plotWidth);
      const bounded = Math.max(frequencyHz(0), Math.min(frequencyHz(maxFrequencySelector), hz));
      dragCutoff(pass, dx === 0 ? drag.original : bounded.toFixed(2));
    });
    handle.addEventListener("lostpointercapture", () => { drag = undefined; });
    handle.addEventListener("keydown", (event) => {
      if (!activePair || !canDrag(pass) || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      const current = frequencySelector(activePair[pass].frequency_hz);
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const next = Math.max(0, Math.min(maxFrequencySelector, current + direction * (event.shiftKey ? 4 : 1)));
      if (next !== current) dragCutoff(pass, frequencyHz(next).toFixed(2));
    });
    track.append(handle);
    return { pass, name, handle };
  });

  function update({ pair, draft, fir }) {
    figure.hidden = !pair && !fir;
    activePair = pair ? (draft ?? pair) : undefined;
    for (const { pass, name, handle } of handles) {
      const filter = activePair?.[pass];
      handle.hidden = !filter || filter.mode === "bypass" || !canDrag(pass);
      if (handle.hidden) continue;
      const hz = Math.min(maxHz, Math.max(minHz, filter.frequency_hz));
      handle.style.setProperty("--x", graphX(hz) / width * 100 + "%");
      handle.setAttribute("aria-label", t("{0} cutoff · {1} Hz", name, displayDecimal(filter.frequency_hz)));
    }
    if (figure.hidden || !canvas.getContext) return;
    const title = fir ? t("FIR cutoffs") : t("IIR frequency response · Preview");
    caption.textContent = title + (draft ? " · " + t("Draft") : "");
    canvas.setAttribute("aria-label", caption.textContent);
    const context = canvas.getContext("2d");
    if (!context) return;
    const style = getComputedStyle(canvas);
    const ink = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
    const hpColor = ink("--hp-color", "#76eac7");
    const lpColor = ink("--lp-color", "#ffc073");
    const combinedColor = ink("--accent", "#a9efac");
    const muted = ink("--muted", "#a5b4a9");
    const grid = ink("--line", "#3d5546");
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.font = "15px " + ink("--mono", "monospace");
    context.textBaseline = "middle";
    context.fillStyle = muted;
    context.lineWidth = 1;
    context.strokeStyle = grid;
    const line = (x1, y1, x2, y2) => {
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.stroke();
    };
    context.textAlign = "center";
    for (const hz of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      line(graphX(hz), top, graphX(hz), bottom);
      context.fillText(hz < 1000 ? String(hz) : hz / 1000 + "k", graphX(hz), bottom + 17);
    }
    context.textAlign = "right";
    context.fillText("Hz", right, canvas.height - 8);
    if (pair) {
      for (const db of [0, -12, -24, -36, -48, -60, minDb]) {
        line(left, graphY(db), right, graphY(db));
        context.fillText(String(db), left - 7, graphY(db));
      }
      context.textAlign = "left";
      context.fillText("dB", 4, 7);
    }

    context.save();
    context.beginPath();
    context.rect(left, top, right - left, bottom - top);
    context.clip();
    const marker = (hz, color) => {
      if (!Number.isFinite(hz) || hz <= 0) return;
      context.strokeStyle = color;
      context.setLineDash([5, 5]);
      line(graphX(hz), top, graphX(hz), bottom);
      context.setLineDash([]);
    };
    if (fir) {
      const start = Number.isFinite(fir.hp) && fir.hp > 0 ? graphX(fir.hp) : left;
      const end = Number.isFinite(fir.lp) && fir.lp > 0 ? graphX(fir.lp) : right;
      if (end > start) {
        context.globalAlpha = .17;
        context.fillStyle = combinedColor;
        context.fillRect(start, top, end - start, bottom - top);
        context.globalAlpha = 1;
      }
      marker(fir.hp, hpColor);
      marker(fir.lp, lpColor);
    } else {
      const plotPair = (filters, preview) => {
        const traces = [
          [hpColor, (hz) => crossoverResponse(filters.hp, hz, true)],
          [lpColor, (hz) => crossoverResponse(filters.lp, hz, false)],
          [combinedColor, (hz) => crossoverResponse(filters.hp, hz, true) + crossoverResponse(filters.lp, hz, false)],
        ];
        context.setLineDash(preview ? [7, 5] : []);
        context.globalAlpha = draft && !preview ? .45 : 1;
        for (const [index, [color, response]] of traces.entries()) {
          if (index === 0 && filters.hp.mode === "bypass") continue;
          if (index === 1 && filters.lp.mode === "bypass") continue;
          context.beginPath();
          context.strokeStyle = color;
          context.lineWidth = index === 2 ? 3 : 1.7;
          for (let i = 0; i <= 240; i++) {
            const hz = minHz * Math.exp(span * i / 240);
            const db = Math.max(minDb, response(hz));
            if (i === 0) context.moveTo(graphX(hz), graphY(db));
            else context.lineTo(graphX(hz), graphY(db));
          }
          context.stroke();
        }
        context.globalAlpha = 1;
        context.setLineDash([]);
      };
      plotPair(pair, false);
      if (draft) plotPair(draft, true);
      const active = draft ?? pair;
      context.lineWidth = 1;
      if (active.hp.mode !== "bypass") marker(active.hp.frequency_hz, hpColor);
      if (active.lp.mode !== "bypass") marker(active.lp.frequency_hz, lpColor);
    }
    context.restore();
  }

  const legend = element("div", "crossover-plot-legend");
  for (const [label, key] of [["High-pass", "hp"], ["Low-pass", "lp"], ["Combined", "combined"]]) {
    const item = element("span", "", t(label));
    item.dataset.curve = key;
    legend.append(item);
  }
  figure.append(legend);
  return (data) => {
    legend.dataset.fir = String(Boolean(data.fir));
    update(data);
  };
}
