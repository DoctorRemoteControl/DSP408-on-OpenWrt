import { t } from "./i18n.js";
import { button, displayDecimal, element, feedback, makeField, numberField, status } from "./settings-fields.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";
import { FIR_RATE, FIR_TAPS, FIR_MAX_BYTES, MEASUREMENT_MAX_BYTES, designFir, exportFirText, parseFirText,
  parseMeasurement, responseDb, targetDb } from "./fir-design.js";

const lowHz = 20;
const highHz = 20000;
const lowDb = -24;
const highDb = 12;
const referenceFloor = -120;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const frequencyFraction = hz => Math.log(hz / lowHz) / Math.log(highHz / lowHz);
const frequencies = Array.from({length: 241}, (_, index) => lowHz * (highHz / lowHz) ** (index / 240));
const drafts = new Map();
let closeActive;

function svgElement(tag, attributes = {}, content) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (content !== undefined) node.textContent = content;
  return node;
}

function legendItem(curve, label) {
  const item = element("span", "fir-legend-item", label);
  item.dataset.legend = curve;
  return item;
}

// Each plot has its own dB scale and shares the same logarithmic frequency axis.
function createPlot(className, label, curveNames, minDb, maxDb) {
  const graph = svgElement("svg", { class: className, role: "group", "aria-label": label });
  const grid = svgElement("g", { class: "fir-grid", "aria-hidden": "true" });
  const traces = svgElement("svg", { overflow: "hidden" });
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
    const steps = min === lowDb && max === highDb && plotHeight >= 170 ? 6 : 3;
    for (let i = 0; i <= steps; i++) {
      const db = max - i * (max - min) / steps;
      const y = yFor(db);
      grid.append(svgElement("line", {x1:left, x2:left + plotWidth, y1:y, y2:y, class: db === 0 ? "fir-zero" : ""}),
        svgElement("text", {x:left - 6, y:y + 4, "text-anchor":"end"}, db === referenceFloor && className === "fir-painter-graph" ? "≤" + db : displayDecimal(Number(db.toFixed(1)))));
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

function downloadFile(file) {
  const link = element("a");
  const url = URL.createObjectURL(file);
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  // Leave the URL available while the browser hands the file to its download manager.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function measurementSeries(points) {
  const lo = Math.max(lowHz, points[0].hz), hi = Math.min(highHz, points.at(-1).hz);
  if (hi <= lo) throw new Error(t("The measurement must cover part of the 20 Hz to 20 kHz graph."));
  // Preserve narrow measured peaks and dips in each display interval. Additional samples
  // between sparse measured frequencies show the shape of the calculated filter.
  const hz = new Set(Array.from({length:241}, (_, i) => lo * (hi / lo) ** (i / 240)));
  hz.add(hi);
  const buckets = new Map();
  for (const point of points) {
    if (point.hz < lo || point.hz > hi) continue;
    const key = Math.floor(frequencyFraction(point.hz) * 240);
    const bucket = buckets.get(key);
    if (!bucket) buckets.set(key, [point, point]);
    else {
      if (point.db < bucket[0].db) bucket[0] = point;
      if (point.db > bucket[1].db) bucket[1] = point;
    }
  }
  for (const [min, max] of buckets.values()) { hz.add(min.hz); hz.add(max.hz); }
  const sorted = [...hz].sort((a, b) => a - b);
  return { hz:sorted, db:sorted.map(value => targetDb(points, value)) };
}

/** The optional callback stages the generated File in the channel's normal upload form. */
export function openFirPainter({channel = null, prepareUpload} = {}) {
  closeActive?.();
  const draft = drafts.get(channel) ?? {
    points:[20, 100, 1000, 5000, 20000].map(hz => ({hz, db:0})), selected:2,
  };
  drafts.set(channel, draft);
  const {points} = draft;
  const dialog = element("dialog", "workspace-dialog fir-painter");
  const heading = channel ? t("FIR Painter · {0}", channel) : t("FIR Painter");
  dialog.setAttribute("aria-label", heading);
  const header = element("header");
  const full = button(t("Full screen"));
  const close = button(t("Close"), "button", "close");
  full.className = close.className = "icon-only";
  close.title = t("Close");
  close.autofocus = true;
  const switcher = element("div", "fir-page-switch");
  switcher.setAttribute("role", "group");
  switcher.setAttribute("aria-label", t("FIR Painter views"));
  const curvesButton = button(t("Curves"));
  const toolsButton = button(t("Tools"));
  curvesButton.setAttribute("aria-controls", "fir-curves-page");
  toolsButton.setAttribute("aria-controls", "fir-tools-page");
  switcher.append(curvesButton, toolsButton);
  const title = element("h2");
  title.append(element("span", "fir-title-wide", heading),
    element("span", "fir-title-short", channel ? "FIR · " + channel : t("FIR Painter")));
  header.append(title, switcher, full, close);
  const layout = element("div", "fir-painter-layout");
  const plots = element("div", "fir-painter-plots");
  plots.id = "fir-curves-page";
  const chart = element("figure", "fir-painter-chart");
  const caption = element("figcaption", "fir-legend");
  const referenceLegend = legendItem("reference", t("Reference FIR"));
  caption.append(legendItem("target", t("Target curve")), legendItem("calculated", t("Calculated FIR")), referenceLegend);
  const filter = createPlot("fir-painter-graph", t("Filter gain (dB) by frequency (Hz)"),
    ["reference", "calculated", "target"], lowDb, highDb);
  const markers = svgElement("g");
  filter.graph.append(markers);
  chart.append(caption, filter.graph);
  const measuredChart = element("figure", "fir-measured-chart");
  const measuredCaption = element("figcaption", "fir-legend");
  measuredCaption.append(legendItem("measured", t("Measurement")), legendItem("predicted", t("Measurement + calculated FIR")));
  const measuredPlot = createPlot("fir-measured-graph", t("Measured and predicted level (dB) by frequency (Hz)"),
    ["measured", "predicted"], 0, 90);
  measuredChart.append(measuredCaption, measuredPlot.graph);
  plots.append(chart, measuredChart);

  const controls = element("div", "fir-painter-controls");
  controls.id = "fir-tools-page";
  const pointPanel = element("section", "fir-painter-section");
  pointPanel.append(element("h3", "", t("Control points")));
  const selectorLabel = element("label", "field", t("Selected point"));
  const selector = element("select");
  selectorLabel.append(selector);
  const values = element("div", "fir-point-values");
  const frequency = makeField(numberField(t("Frequency (Hz)"), lowHz, highHz, 1));
  const gain = makeField(numberField(t("Gain (dB)"), lowDb, highDb, 0.1));
  frequency.field.name = "fir-hz";
  gain.field.name = "fir-db";
  frequency.field.required = gain.field.required = true;
  values.append(frequency.label, gain.label);
  const add = button(t("Add point"));
  const remove = button(t("Remove point"));
  const actions = element("div", "fir-painter-actions");
  actions.append(add, remove);
  pointPanel.append(selectorLabel, values, actions,
    element("p", "fir-help", t("Tap the graph to add a point. Drag a point or use the arrow keys to adjust it.")));

  const compare = element("details", "fir-painter-section fir-comparison");
  compare.append(element("summary", "", t("Reference and measurement")));
  const original = button(t("Export original TXT"), "button", "export");
  const fileControls = {};
  function filePicker(name, title, accept, help) {
    const group = element("div", "fir-file-group");
    const input = element("input");
    input.type = "file";
    input.name = "fir-" + name;
    input.accept = accept;
    input.hidden = true;
    const choose = button(title, "button", "import");
    choose.addEventListener("click", () => input.click());
    const fileName = element("span", "fir-filename");
    group.append(choose, input, element("p", "fir-help", help), fileName);
    const discard = button(t("Remove {0}", name === "reference" ? t("reference") : t("measurement")));
    discard.addEventListener("click", () => {
      fileControls[name].revision++;
      delete draft[name];
      feedback(result, "", "");
      renderFiles();
    });
    group.append(discard);
    compare.append(group);
    fileControls[name] = { input, fileName, discard, revision:0 };
    return group;
  }
  const refGroup = filePicker("reference", t("Load reference TXT"), ".txt,text/plain",
    t("{0} FIR coefficients, one per line.", FIR_TAPS));
  refGroup.append(original);
  filePicker("measurement", t("Load measurement"), ".csv,.txt,.tsv,text/csv,text/plain",
    t("FIR Tools response CSV or two columns of frequency (Hz) and level (dB)."));

  const exportPanel = element("section", "fir-painter-section fir-export");
  exportPanel.append(element("h3", "", t("Filter design")),
    element("p", "fir-design-spec", t("{0} taps · {1} kHz · {2} ms group delay", FIR_TAPS, FIR_RATE / 1000,
      displayDecimal((1000 * FIR_TAPS / 2 / FIR_RATE).toFixed(2)))));
  const save = button(t("Export design TXT"), "button", "export");
  exportPanel.append(save);
  const transfer = channel && typeof prepareUpload === "function" && button(t("Prepare channel transfer"), "button", "output");
  if (transfer) exportPanel.append(transfer);
  else if (channel) exportPanel.append(element("p", "fir-help", t("For this channel and connection, save the filter as a TXT file.")));
  controls.append(pointPanel, compare, exportPanel);
  const result = status(controls);
  layout.append(plots, controls);
  dialog.append(header, layout);
  document.body.append(dialog);

  let taps, curve, measuredPrediction, frame = 0, dragging, preparing = false;
  const smallLandscape = window.matchMedia("(pointer: coarse) and (orientation: landscape) and (max-height: 32rem)");
  let toolsOpen = false;
  function syncPages() {
    const paged = smallLandscape.matches;
    switcher.hidden = !paged;
    dialog.toggleAttribute("data-fir-paged", paged);
    const leaving = toolsOpen ? plots : controls;
    if (paged && leaving.contains(document.activeElement)) {
      (toolsOpen ? toolsButton : curvesButton).focus({preventScroll:true});
    }
    controls.hidden = paged && !toolsOpen;
    plots.hidden = paged && toolsOpen;
    curvesButton.setAttribute("aria-pressed", String(!toolsOpen));
    toolsButton.setAttribute("aria-pressed", String(toolsOpen));
  }
  function showTools(show) {
    toolsOpen = show;
    syncPages();
  }
  curvesButton.addEventListener("click", () => showTools(false));
  toolsButton.addEventListener("click", () => showTools(true));
  smallLandscape.addEventListener("change", syncPages);
  syncPages();

  let markerNodes = [];
  const selectedPoint = () => points[draft.selected];
  const minimumHz = () => draft.selected ? points[draft.selected - 1].hz + 1 : lowHz;
  const maximumHz = () => draft.selected + 1 < points.length ? points[draft.selected + 1].hz - 1 : highHz;

  function invalidateDesign() {
    taps = curve = measuredPrediction = undefined;
    scheduleDraw();
  }
  function coefficients() { return taps ??= designFir(points); }
  function draw() {
    frame = 0;
    if (!dialog.open) return;
    filter.layout(draft.reference?.min ?? lowDb, draft.reference?.max ?? highDb);
    curve ??= frequencies.map(hz => responseDb(coefficients(), hz));
    filter.draw("calculated", frequencies, curve);
    // Include each vertex at its exact position, even for adjacent frequencies.
    const vertices = [lowHz, ...points.map(point => point.hz), highHz];
    filter.draw("target", vertices, vertices.map(hz => targetDb(points, hz)));
    filter.draw("reference", draft.reference ? frequencies : [], draft.reference?.db);
    markerNodes.forEach((node, index) => {
      const point = points[index];
      node.setAttribute("transform", "translate(" + filter.xFor(point.hz) + "," + filter.yFor(point.db) + ")");
    });
    if (draft.measurement) {
      const {hz, db} = draft.measurement;
      measuredPrediction ??= db.map((level, index) => level + responseDb(coefficients(), hz[index]));
      const finite = measuredPrediction.filter(Number.isFinite);
      const min = Math.floor(Math.min(...db, ...finite) / 3) * 3;
      const max = Math.ceil(Math.max(...db, ...finite) / 3) * 3;
      measuredPlot.layout(min - 1, max + 1);
      measuredPlot.draw("measured", hz, db);
      measuredPlot.draw("predicted", hz, measuredPrediction);
    }
  }
  function scheduleDraw() { if (!frame) frame = requestAnimationFrame(draw); }

  function syncSelection(copyFields = true) {
    const point = selectedPoint();
    const selected = draft.selected;
    frequency.field.min = minimumHz();
    frequency.field.max = maximumHz();
    if (copyFields) {
      frequency.field.value = point.hz;
      gain.field.value = point.db;
    }
    const valid = frequency.field.validity.valid && gain.field.validity.valid;
    save.disabled = !valid;
    if (transfer) transfer.disabled = !valid || preparing;
    add.disabled = !valid;
    remove.disabled = points.length <= 2;
    points.forEach((item, index) => {
      const label = t("Point {0} · {1} Hz · {2} dB", index + 1, item.hz, displayDecimal(item.db));
      selector.options[index].textContent = label;
      const node = markerNodes[index];
      node.setAttribute("aria-pressed", String(index === selected));
      node.setAttribute("aria-label", label);
      node.firstElementChild.textContent = label;
    });
    selector.selectedIndex = selected;
    scheduleDraw();
  }

  function rebuildMarkers() {
    selector.replaceChildren(...points.map((_, i) => new Option("", i)));
    markerNodes = points.map((_, index) => {
      const node = svgElement("g", { class:"fir-painter-point", role:"button", tabindex:"0", "data-index":index });
      node.append(svgElement("title"), svgElement("circle", {r:15, class:"fir-hit"}),
        svgElement("circle", {r:5, class:"fir-dot"}));
      node.addEventListener("focus", () => { draft.selected = index; syncSelection(); });
      node.addEventListener("keydown", e => {
        const point = selectedPoint();
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          const step = Math.max(1, Math.round(point.hz * (e.shiftKey ? 0.1 : 0.01)));
          point.hz = clamp(point.hz + (e.key === "ArrowLeft" ? -step : step), minimumHz(), maximumHz());
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          const delta = (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 1 : 0.1);
          point.db = clamp(Math.round((point.db + delta) * 10) / 10, lowDb, highDb);
        } else if (e.key === "Enter" || e.key === " ") {
          if (smallLandscape.matches) showTools(true);
          gain.field.focus();
          e.preventDefault();
          return;
        } else return;
        e.preventDefault();
        invalidateDesign();
        syncSelection();
      });
      return node;
    });
    markers.replaceChildren(...markerNodes);
    syncSelection();
  }
  function insert(hz, db) {
    const index = points.findIndex(point => point.hz >= hz);
    draft.selected = index < 0 ? points.length : index;
    if (points[draft.selected]?.hz === hz) {
      syncSelection();
      return;
    }
    points.splice(draft.selected, 0, {hz, db});
    invalidateDesign();
    rebuildMarkers();
  }
  add.addEventListener("click", () => {
    const boundaries = [lowHz, ...points.map(point => point.hz), highHz];
    let gap = 0, hz;
    for (let i = 1; i < boundaries.length; i++) {
      const a = boundaries[i - 1], b = boundaries[i];
      if (b - a > 1 && b / a > gap) {
        gap = b / a;
        hz = clamp(Math.round(Math.sqrt(a * b)), a + 1, b - 1);
      }
    }
    if (hz !== undefined) insert(hz, Math.round(targetDb(points, hz) * 10) / 10);
  });
  remove.addEventListener("click", () => {
    if (points.length <= 2) return;
    points.splice(draft.selected, 1);
    draft.selected = Math.min(draft.selected, points.length - 1);
    invalidateDesign();
    rebuildMarkers();
  });
  selector.addEventListener("change", () => { draft.selected = selector.selectedIndex; syncSelection(); });
  for (const field of [frequency.field, gain.field]) field.addEventListener("input", () => {
    if (frequency.field.validity.valid && gain.field.validity.valid) {
      Object.assign(selectedPoint(), {hz:frequency.field.valueAsNumber, db:gain.field.valueAsNumber});
      invalidateDesign();
    }
    syncSelection(false);
  });

  const graph = filter.graph;
  let tap;
  // SVG points own their drag. Touches on the rest of the graph can pan the workspace.
  graph.addEventListener("touchstart", event => {
    if (event.cancelable && event.touches.length === 1 && event.target.closest(".fir-painter-point")) event.preventDefault();
  }, { passive: false });
  graph.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || dragging !== undefined) return;
    const marker = event.target.closest(".fir-painter-point");
    if (marker) {
      draft.selected = Number(marker.dataset.index);
      syncSelection();
    } else if (event.pointerType === "touch") {
      // Wait until release so a swipe on the background can scroll without adding a point.
      tap = { id: event.pointerId, x: event.clientX, y: event.clientY };
      return;
    } else {
      const {hz, db, inside} = filter.position(event);
      if (!inside) return;
      insert(hz, clamp(db, lowDb, highDb));
    }
    dragging = event.pointerId;
    graph.setPointerCapture(dragging);
    markerNodes[draft.selected].focus({preventScroll:true});
    event.preventDefault();
  });
  graph.addEventListener("pointermove", event => {
    if (tap?.id === event.pointerId && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) > 8) tap = undefined;
    if (dragging !== event.pointerId) return;
    const {hz, db} = filter.position(event);
    Object.assign(selectedPoint(), {hz:clamp(hz, minimumHz(), maximumHz()), db:clamp(db, lowDb, highDb)});
    invalidateDesign();
    syncSelection();
  });
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
    graph.addEventListener(event, e => {
      if (dragging === e.pointerId) dragging = undefined;
      if (tap?.id !== e.pointerId) return;
      const tapped = event === "pointerup" && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 8;
      tap = undefined;
      if (!tapped) return;
      const { hz, db, inside } = filter.position(e);
      if (inside) insert(hz, clamp(db, lowDb, highDb));
    });
  }

  function renderFiles() {
    for (const [key, control] of Object.entries(fileControls)) {
      control.fileName.textContent = draft[key]?.file.name ?? "";
      control.discard.hidden = !draft[key];
    }
    original.hidden = referenceLegend.hidden = !draft.reference;
    measuredChart.hidden = !draft.measurement;
    measuredPrediction = undefined;
    scheduleDraw();
  }
  for (const [key, control] of Object.entries(fileControls)) {
    control.input.addEventListener("change", async () => {
      const file = control.input.files?.[0];
      if (!file) return;
      const revision = ++control.revision;
      control.input.value = "";
      try {
        const isReference = key === "reference";
        if (file.size > (isReference ? FIR_MAX_BYTES : MEASUREMENT_MAX_BYTES))
          throw new Error(isReference ? t("File exceeds 32 KiB") : t("Measurement file exceeds 512 KiB or 8192 points"));
        const bytes = await file.arrayBuffer();
        if (!dialog.open || revision !== control.revision) return;
        let content;
        try { content = new TextDecoder("utf-8", {fatal:true}).decode(bytes); }
        catch { throw new Error(t("The file must contain UTF-8 text")); }
        if (isReference) {
          const reference = parseFirText(content);
          const db = frequencies.map(hz => Math.max(referenceFloor, responseDb(reference, hz)));
          draft.reference = {file, db, min:6 * Math.floor(Math.min(lowDb, ...db) / 6),
            max:6 * Math.ceil(Math.max(highDb, ...db) / 6)};
        } else {
          draft.measurement = {file, ...measurementSeries(parseMeasurement(content))};
        }
        feedback(result, "", "");
        renderFiles();
      } catch (error) {
        if (dialog.open && revision === control.revision) feedback(result, "error", t("“{0}” · {1}", file.name, error.message));
      }
    });
  }
  original.addEventListener("click", () => { if (draft.reference) downloadFile(draft.reference.file); });
  function designFile() {
    return new File([exportFirText(coefficients())], channel ? channel + "-FIR.txt" : "FIR.txt", {type:"text/plain"});
  }
  save.addEventListener("click", () => downloadFile(designFile()));
  if (transfer) transfer.addEventListener("click", async () => {
    preparing = true;
    transfer.disabled = true;
    try {
      if (await prepareUpload(designFile()) !== false) closeDialog();
      else if (dialog.open) feedback(result, "error", t("The channel is unavailable for transfer."));
    } catch (error) {
      if (dialog.open) feedback(result, "error", t("Operation failed · {0}", error.message));
    } finally {
      preparing = false;
      if (dialog.open) syncSelection(false);
    }
  });

  function closeDialog() { if (dialog.open) dialog.close(); }
  closeActive = closeDialog;
  close.addEventListener("click", closeDialog);
  rebuildMarkers();
  renderFiles();
  const touchFullscreen = navigator.userActivation?.isActive === true && window.matchMedia("(pointer: coarse)").matches;
  showWorkspaceDialog(dialog, {fullscreen:touchFullscreen, toggle:full});
  const observer = new ResizeObserver(scheduleDraw);
  observer.observe(graph);
  observer.observe(measuredPlot.graph);
  dialog.addEventListener("close", () => {
    smallLandscape.removeEventListener("change", syncPages);
    observer.disconnect();
    cancelAnimationFrame(frame);
    if (closeActive === closeDialog) closeActive = undefined;
    dialog.remove();
  }, {once:true});
  draw();
  return closeDialog;
}
