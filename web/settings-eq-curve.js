import { t } from "./i18n.js";
import { button, element } from "./settings-fields.js";

const sampleRate = 96000;
const minFrequency = 20;
const maxFrequency = 20000;
const logSpan = Math.log(maxFrequency / minFrequency);
const gainTypes = new Set(["peak", "low-shelf", "high-shelf"]);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function transferResponse(mode, numeratorReal, numeratorImag, denominatorReal, denominatorImag) {
  if (mode === "phase") {
    // Keep the phase of each polynomial continuous to show the full shift of a cascade.
    return (Math.atan2(numeratorImag, numeratorReal) - Math.atan2(denominatorImag, denominatorReal)) * 180 / Math.PI;
  }
  const numeratorPower = numeratorReal ** 2 + numeratorImag ** 2;
  const denominatorPower = denominatorReal ** 2 + denominatorImag ** 2;
  return 10 * Math.log10(numeratorPower / denominatorPower);
}

// Evaluate the Audio EQ Cookbook prototypes at the prewarped digital frequency.
function bandResponse(band, frequency, mode) {
  const ratio = Math.tan(Math.PI * frequency / sampleRate) / Math.tan(Math.PI * band.frequency_hz / sampleRate);
  const squared = ratio ** 2;
  const secondOrderReal = 1 - squared;
  const damping = ratio / band.q;
  switch (band.type) {
    case "lp6": return transferResponse(mode, 1, 0, 1, ratio);
    case "hp6": return transferResponse(mode, 0, ratio, 1, ratio);
    case "lp12": return transferResponse(mode, 1, 0, secondOrderReal, damping);
    case "hp12": return transferResponse(mode, -squared, 0, secondOrderReal, damping);
    case "allpass1": return transferResponse(mode, 1, -ratio, 1, ratio);
    case "allpass2": return transferResponse(mode, secondOrderReal, -damping, secondOrderReal, damping);
    case "peak": {
      const a = 10 ** (band.gain_db / 40);
      return transferResponse(mode, secondOrderReal, a * damping, secondOrderReal, damping / a);
    }
    case "low-shelf":
    case "high-shelf": {
      const a = 10 ** (band.gain_db / 40);
      const shelfDamping = Math.sqrt(a) * damping;
      const low = a - squared;
      const high = 1 - a * squared;
      return band.type === "low-shelf"
        ? transferResponse(mode, a * low, a * shelfDamping, high, shelfDamping)
        : transferResponse(mode, a * high, a * shelfDamping, low, shelfDamping);
    }
    default: throw new Error(t("Unknown EQ filter type"));
  }
}

export function eqResponse(bands, frequency, selected, mode = "magnitude", previewBypass = false, channelBypass = false) {
  const values = bands.map(band => !band || band.bypass ? 0 : bandResponse(band, frequency, mode));
  const selectedValue = previewBypass && bands[selected]?.bypass
    ? bandResponse(bands[selected], frequency, mode) : values[selected];
  return [channelBypass ? 0 : values.reduce((sum, value) => sum + value, 0), selectedValue];
}

function sampleResponse(bands, selected, mode, channelBypass) {
  const points = Array.from({ length: 257 }, (_, index) => minFrequency * Math.exp(logSpan * index / 256));
  for (const band of bands) {
    if (!band) continue;
    const centre = band.frequency_hz;
    const width = 1 / (2 * band.q);
    points.push(centre * Math.exp(-width), centre, centre * Math.exp(width));
  }
  points[256] = maxFrequency;
  return points.filter((frequency) => frequency >= minFrequency && frequency <= maxFrequency)
    .sort((first, second) => first - second)
    .map((frequency) => [frequency, ...eqResponse(bands, frequency, selected, mode, true, channelBypass)]);
}

function drawResponse(canvas, rows, mode, fixedRange, phone) {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height || !rows.length) return;
  const resolution = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(width * resolution);
  canvas.height = Math.round(height * resolution);
  const context = canvas.getContext("2d");
  if (!context) return;
  context.scale(resolution, resolution);
  const style = getComputedStyle(canvas);
  const color = (name) => style.getPropertyValue(name).trim();
  const phase = mode === "phase";
  const left = phase ? 52 : 43, right = width - 18, top = 19, bottom = height - 37;
  const extrema = rows.flatMap(([, total, selected]) => [total, selected]);
  const step = phase ? 90 : 12;
  const min = Math.min(-step, Math.floor(Math.min(...extrema) / step) * step);
  const low = fixedRange?.low ?? (phase ? min : Math.max(-72, min));
  const high = fixedRange?.high ?? Math.max(step, Math.ceil(Math.max(...extrema) / step) * step);
  const x = (frequency) => left + Math.log(frequency / minFrequency) / logSpan * (right - left);
  const y = (value) => top + (high - value) / (high - low) * (bottom - top);

  context.lineWidth = 1;
  context.font = "11px " + color("--mono");
  context.textBaseline = "middle";
  context.fillStyle = color("--muted");
  const tickStep = phase ? 90 : 6;
  const interval = tickStep * Math.ceil((high - low) / (6 * tickStep));
  for (let value = Math.ceil(low / interval) * interval; value <= high; value += interval) {
    context.strokeStyle = color(value === 0 ? "--muted" : "--line");
    context.beginPath();
    context.moveTo(left, y(value));
    context.lineTo(right, y(value));
    context.stroke();
    context.textAlign = "right";
    context.fillText(String(value), left - (phase ? 7 : 18), y(value));
  }
  context.strokeStyle = color("--line");
  const ticks = width < 440 ? [20, 100, 1000, 10000, 20000] : [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  context.textAlign = "center";
  for (const tick of ticks) {
    const at = x(tick);
    context.beginPath();
    context.moveTo(at, top);
    context.lineTo(at, bottom);
    context.stroke();
    context.fillText(tick < 1000 ? String(tick) : `${tick / 1000}k`, at, bottom + 20);
  }
  context.fillText("Hz", (left + right) / 2, height - 6);
  context.fillText(phase ? "°" : "dB", 10, 7);

  context.save();
  context.beginPath();
  context.rect(left, top, right - left, bottom - top);
  context.clip();
  for (const [column, swatch, dash] of [[1, "--accent", []], [2, "--amber", [5, 4]]]) {
    context.beginPath();
    context.lineWidth = column === 1 ? (phone ? 3 : 2.15) : (phone ? 2 : 1.5);
    context.setLineDash(dash);
    context.strokeStyle = color(swatch);
    rows.forEach((row, index) => {
      if (index === 0) context.moveTo(x(row[0]), y(row[column]));
      else context.lineTo(x(row[0]), y(row[column]));
    });
    context.stroke();
    if (phone && !phase && column === 1) {
      context.lineTo(right, y(0));
      context.lineTo(left, y(0));
      context.closePath();
      context.save();
      context.globalAlpha = .16;
      context.fillStyle = color("--accent");
      context.fill();
      context.restore();
    }
  }
  context.restore();
  return { x, y, low, high, plotWidth: right - left, plotHeight: bottom - top };
}

export function createEqCurve(parent, { count, selectBand, editable, valuesForBand, dragBand, finishDrag, phoneLayout }) {
  const figure = element("figure", "eq-curve");
  const caption = element("figcaption");
  const plot = element("div", "eq-plot");
  const canvas = element("canvas");
  canvas.setAttribute("role", "img");
  plot.append(canvas);
  figure.append(caption, plot);
  const legend = element("div", "eq-curve-legend");
  const selectedLabel = element("span");
  const totalLabel = element("span");
  legend.append(totalLabel, selectedLabel);
  figure.append(legend);
  parent.append(figure);
  let channelBypass = false;
  let rows = [];
  let bands = [];
  let selected = 0;
  let mode = "magnitude";
  let scale;
  let drag;

  function moveDrag(event) {
    if (drag?.pointerId !== event.pointerId || !editable()) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const { band, scale: start } = drag;
    const frequency = dx === 0 ? drag.frequency
      : clamp(band.frequency_hz * Math.exp(logSpan * dx / start.plotWidth), minFrequency, maxFrequency).toFixed(2);
    const gain = gainTypes.has(band.type) ? (dy === 0 ? drag.gain
      : clamp(band.gain_db - dy * (start.high - start.low) / start.plotHeight, -12, 12).toFixed(1)) : undefined;
    dragBand(drag.index, frequency, gain);
  }

  function endDrag(commit) {
    const { index, pointerId, moved } = drag;
    drag = undefined;
    if (handles[index].hasPointerCapture(pointerId)) handles[index].releasePointerCapture(pointerId);
    if (moved) finishDrag(index, commit);
    render();
  }

  const handles = Array.from({ length: count }, (_, index) => {
    const control = button(String(index + 1));
    control.className = "eq-point";
    control.dataset.eqBand = String(index + 1);
    control.setAttribute("aria-label", t("Select band {0} on graph", index + 1));
    control.addEventListener("click", () => selectBand(index));
    control.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || drag || !scale || !bands[index] || !editable()) return;
      const [frequency, , gain] = valuesForBand(index);
      drag = { index, pointerId: event.pointerId, x: event.clientX, y: event.clientY, scale,
        band: bands[index], frequency, gain };
      control.setPointerCapture(event.pointerId);
    });
    control.addEventListener("pointermove", moveDrag);
    control.addEventListener("pointerup", (event) => {
      if (drag?.pointerId !== event.pointerId) return;
      moveDrag(event);
      endDrag(true);
    });
    for (const type of ["pointercancel", "lostpointercapture"]) {
      control.addEventListener(type, (event) => {
        if (drag?.pointerId === event.pointerId) endDrag(false);
      });
    }
    plot.append(control);
    return control;
  });

  function render() {
    scale = drawResponse(canvas, rows, mode, drag?.scale, phoneLayout.matches);
    if (!scale || mode === "phase") return;
    for (const [index, band] of bands.entries()) {
      const handle = handles[index];
      if (!band) continue;
      const gain = gainTypes.has(band.type) ? band.gain_db : 0;
      handle.style.left = `${scale.x(clamp(band.frequency_hz, minFrequency, maxFrequency))}px`;
      handle.style.top = `${scale.y(gain)}px`;
      handle.setAttribute("aria-pressed", String(index === selected));
      handle.classList.toggle("bypassed", band.bypass || channelBypass);
    }
  }

  function updatePlot() {
    if (figure.hidden || !bands.length) return;
    handles.forEach((handle, index) => { handle.hidden = mode === "phase" || !bands[index]; });
    const partial = bands.some(band => !band);
    rows = bands.some(Boolean) ? sampleResponse(bands, selected, mode, channelBypass) : [];
    canvas.hidden = !rows.length;
    caption.textContent = mode === "phase" ? t("Estimated PEQ phase") : t("Estimated PEQ magnitude");
    totalLabel.textContent = channelBypass ? t("Channel PEQ bypassed") : partial ? t("Known bands only")
      : bands.every(band => band.bypass) ? t("All bands bypassed") : t("All active bands");
    selectedLabel.textContent = !bands[selected] ? t("Band data unavailable") : (channelBypass || bands[selected].bypass)
      ? t("Band {0} · Bypass preview", selected + 1) : t("Band {0}", selected + 1);
    canvas.setAttribute("aria-label", partial || channelBypass ? [caption.textContent, totalLabel.textContent, selectedLabel.textContent].join(" · ") : t("{0} from 20 Hz to 20 kHz for all active bands and {1}", caption.textContent, selectedLabel.textContent));
    render();
  }

  const observer = new ResizeObserver(render);
  observer.observe(canvas);
  phoneLayout.addEventListener("change", updatePlot);
  return {
    setEditable(enabled) {
      for (const handle of handles) handle.toggleAttribute("data-draggable", enabled);
    },
    show(view) {
      if (drag) endDrag(false);
      figure.hidden = view === "bands";
      if (figure.hidden) return;
      mode = view;
      for (const handle of handles) handle.hidden = mode === "phase";
      updatePlot();
    },
    update(next, index, pending, bypass) {
      channelBypass = bypass === true;
      bands = next;
      selected = index;
      for (const handle of handles) handle.disabled = pending;
      updatePlot();
    },
    disconnect() {
      observer.disconnect();
      phoneLayout.removeEventListener("change", updatePlot);
    },
  };
}
