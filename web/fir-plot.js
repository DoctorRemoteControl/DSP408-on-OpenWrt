import { displayDecimal } from "./settings-fields.js";

export const lowHz = 20;
export const highHz = 20000;
export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
export const frequencyFraction = hz => Math.log(hz / lowHz) / Math.log(highHz / lowHz);
export const frequencies = Array.from({length: 241}, (_, index) => lowHz * (highHz / lowHz) ** (index / 240));

export function svgElement(tag, attributes = {}, content) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

// Each plot has its own dB scale and shares the same logarithmic frequency axis.
export function createFirPlot(className, label, curveNames, minDb, maxDb, { floor, gainTicks } = {}) {
  const graph = svgElement("svg", { class: className, role: "group", "aria-label": label });
  const grid = svgElement("g", { class: "fir-grid", "aria-hidden": "true" });
  const traces = svgElement("svg", { overflow: "hidden", "aria-hidden": "true" });
  const paths = Object.fromEntries(curveNames.map(name => {
    const path = svgElement("path", { "data-curve": name, fill: "none" });
    traces.append(path);
    return [name, path];
  }));
  graph.append(grid, traces);
  const left = 37, top = 16, right = 19, bottom = 26;
  let plotWidth = 1, plotHeight = 1, gridKey = "";

  function layout(min = minDb, max = maxDb) {
    const width = graph.clientWidth, height = graph.clientHeight;
    if (!width || !height) return;
    const key = [width, height, min, max].join("/");
    if (key === gridKey) return;
    gridKey = key;
    minDb = min;
    maxDb = max;
    plotWidth = Math.max(1, width - left - right);
    plotHeight = Math.max(1, height - top - bottom);
    for (const [name, value] of Object.entries({x:left, y:top, width:plotWidth, height:plotHeight})) {
      traces.setAttribute(name, value);
    }
    grid.replaceChildren(svgElement("text", {x:left - 6, y:10, "text-anchor":"end"}, "dB"));
    const ticks = width < 460 ? [20, 100, 1000, 10000, 20000] : [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    for (const hz of ticks) {
      const x = xFor(hz);
      grid.append(svgElement("line", {x1:x, x2:x, y1:top, y2:top + plotHeight}),
        svgElement("text", {x, y:top + plotHeight + 17, "text-anchor":"middle"}, hz === lowHz ? "20 Hz" : hz >= 1000 ? (hz / 1000) + "k" : hz));
    }
    const steps = max - min === 36 && plotHeight >= 170 ? 6 : 3;
    for (const db of gainTicks ?? Array.from({ length: steps + 1 }, (_, i) => max - i * (max - min) / steps)) {
      const y = yFor(db);
      grid.append(svgElement("line", {x1:left, x2:left + plotWidth, y1:y, y2:y, class: db === 0 ? "fir-zero" : ""}),
        svgElement("text", {x:left - 6, y:y + 4, "text-anchor":"end"}, db === floor ? "≤" + db : displayDecimal(Number(db.toFixed(1)))));
    }
  }
  function xFor(hz) { return left + frequencyFraction(hz) * plotWidth; }
  function yFor(db) { return top + (maxDb - db) / (maxDb - minDb) * plotHeight; }
  function draw(name, hz, db) {
    const path = hz.map((frequency, index) => {
      // Bound extreme stopbands outside the clipped plotting rectangle.
      const y = clamp(yFor(db[index]) - top, -2 * plotHeight, 3 * plotHeight);
      return (index ? "L" : "M") + (xFor(frequency) - left).toFixed(2) + " " + y.toFixed(2);
    }).join("");
    paths[name].setAttribute("d", path);
  }
  function position(event) {
    const rect = graph.getBoundingClientRect();
    const x = (event.clientX - rect.left - left) / Math.max(1, graph.clientWidth - left - right);
    const y = (event.clientY - rect.top - top) / Math.max(1, graph.clientHeight - top - bottom);
    return { inside: x >= 0 && x <= 1 && y >= 0 && y <= 1,
      hz: Math.round(lowHz * (highHz / lowHz) ** clamp(x, 0, 1)),
      db: Math.round((maxDb - clamp(y, 0, 1) * (maxDb - minDb)) * 10) / 10 };
  }
  return {graph, layout, draw, position, xFor, yFor};
}
