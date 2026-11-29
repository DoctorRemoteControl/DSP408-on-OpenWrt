import { t } from "./i18n.js";
import { button, channelLabel, displayDecimal, element, feedback, makeField, status } from "./settings-fields.js";
import { createEqCurve } from "./settings-eq-curve.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

const bandValues = (band) => !band ? ["", "", "", "", ""] : [band.frequency_hz.toFixed(2), band.q.toFixed(3), band.gain_db.toFixed(1),
  band.type, band.bypass ? "on" : "off"];

function configurePhonePages(dialog, editor, plot, controls, fullscreen, mode) {
  const landscape = window.matchMedia("(pointer: coarse) and (orientation: landscape) and (min-width: 32rem) and (max-height: 32rem)");
  const switcher = element("div", "eq-page-switch");
  switcher.setAttribute("role", "group");
  switcher.setAttribute("aria-label", t("EQ pages"));
  const curve = button(t("Curve"));
  const band = button(t("Band {0}", 1));
  plot.id = "eq-curve-page";
  controls.id = "eq-band-page";
  curve.setAttribute("aria-controls", plot.id);
  band.setAttribute("aria-controls", controls.id);
  curve.title = t("Swipe down to return to the curve");
  band.title = t("Swipe up to edit the band");
  curve.dataset.icon = "eq";
  band.dataset.icon = "channel";
  switcher.append(mode, curve, band);
  fullscreen.before(switcher);
  let page = "curve";
  let start;

  function show(next) {
    page = next;
    const paged = landscape.matches;
    if (paged) dialog.dataset.eqPage = page;
    else delete dialog.dataset.eqPage;
    switcher.hidden = !paged || editor.hidden;
    const leaving = page === "curve" ? controls : plot;
    if (paged && leaving.contains(document.activeElement)) {
      (page === "curve" ? curve : band).focus({ preventScroll: true });
    }
    plot.hidden = paged && page !== "curve";
    controls.hidden = paged && page !== "band";
    mode.hidden = page !== "curve";
    curve.setAttribute("aria-pressed", String(page === "curve"));
    band.setAttribute("aria-pressed", String(page === "band"));
  }

  const sync = () => show(page);
  curve.addEventListener("click", () => show("curve"));
  band.addEventListener("click", () => show("band"));
  landscape.addEventListener("change", sync);
  dialog.addEventListener("close", () => landscape.removeEventListener("change", sync), { once: true });

  dialog.addEventListener("touchstart", event => {
    start = undefined;
    if (!landscape.matches || editor.hidden || event.touches.length !== 1 ||
        event.target.closest(".eq-point, input, select, textarea")) return;
    const scroll = event.target.closest(".eq-band-table, .eq-editor-controls");
    // Let a table or the band controls finish scrolling before turning the page.
    if (scroll && (page === "band" ? scroll.scrollTop > 1 :
        scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1)) return;
    start = event.touches[0];
  }, { passive: true });
  dialog.addEventListener("touchcancel", () => { start = undefined; });
  dialog.addEventListener("touchend", event => {
    const from = start;
    start = undefined;
    if (!from || event.touches.length || !landscape.matches) return;
    const end = event.changedTouches[0];
    const dy = end.clientY - from.clientY;
    if (Math.abs(dy) < 44 || Math.abs(dy) < 1.4 * Math.abs(end.clientX - from.clientX)) return;
    show(dy < 0 ? "band" : "curve");
  }, { passive: true });
  sync();
  return { landscape, sync, select(index) { band.textContent = t("Band {0}", index + 1); } };
}

function createBandTable(count, selectBand) {
  const panel = element("div", "eq-band-table");
  panel.hidden = true;
  const table = element("table");
  table.setAttribute("aria-label", t("EQ band values"));
  const header = table.createTHead().insertRow();
  for (const label of ["Band", "Hz", t("Q (estimate)"), "dB", t("Type"), "Bypass"]) {
    const column = element("th", "", label);
    column.scope = "col";
    header.append(column);
  }
  const body = table.createTBody();
  const rows = Array.from({ length: count }, (_, index) => {
    const row = body.insertRow();
    const control = button(String(index + 1));
    const heading = element("th");
    heading.scope = "row";
    heading.append(control);
    row.append(heading);
    control.addEventListener("click", () => selectBand(index));
    const cells = Array.from({ length: 5 }, () => row.insertCell());
    return { control, cells };
  });
  panel.append(table);
  return {
    panel,
    update(valuesForBand, drafts, selected, saving) {
      rows.forEach(({ control, cells }, index) => {
        const draft = drafts.get(index);
        control.setAttribute("aria-label", t("Select band {0} in table{1}", index + 1, draft ? (draft.valid ? t(" · Draft") : t(" · Invalid draft")) : ""));
        control.setAttribute("aria-pressed", String(index === selected));
        control.classList.toggle("draft", Boolean(draft));
        control.disabled = saving;
        const [frequency, q, gain, type, bypass] = valuesForBand(index);
        const values = [displayDecimal(frequency), displayDecimal(q), displayDecimal(gain), t(type), bypass === "" ? "—" : bypass === "on" ? t("On") : t("Off")];
        cells.forEach((cell, field) => { cell.textContent = values[field] || "—"; });
      });
    },
  };
}

export function openEqEditor(device, { channel, count, specs, readBands, onStatusUpdate, isCurrent, canEdit }) {
  const dialog = element("dialog", "workspace-dialog eq-editor");
  const header = element("header");
  const label = channelLabel(device.channels, channel);
  const title = element("h2");
  title.title = t("Parametric EQ · {0}", label);
  title.append(element("span", "eq-title-wide", title.title), element("span", "eq-title-phone", "PEQ · " + label));
  title.id = "eq-editor-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const close = button(t("Close"));
  close.className = "icon-only";
  close.dataset.icon = "close";
  close.title = t("Close EQ editor");
  close.setAttribute("aria-label", close.title);
  close.autofocus = true;
  const fullscreen = button(t("Full screen"));
  fullscreen.className = "icon-only";
  header.append(title, fullscreen, close);
  dialog.append(header);

  const loading = element("div", "eq-editor-loading");
  const loadResult = status(loading);
  const retry = button(t("Retry"));
  retry.hidden = true;
  loading.append(retry);
  const editor = element("div", "eq-editor-layout");
  const plot = element("div", "eq-editor-plot");
  const viewSwitch = element("div", "eq-view-switch");
  viewSwitch.setAttribute("role", "group");
  viewSwitch.setAttribute("aria-label", t("EQ view"));
  const phoneMode = element("select", "eq-phone-mode");
  phoneMode.setAttribute("aria-label", t("EQ view"));
  phoneMode.addEventListener("change", () => showView(phoneMode.value));
  const viewButtons = [["magnitude", t("Magnitude")], ["phase", "Phase"], ["bands", t("Band values")]].map(([key, label]) => {
    const control = button(label);
    control.setAttribute("aria-pressed", String(key === "magnitude"));
    control.addEventListener("click", () => showView(key));
    viewSwitch.append(control);
    phoneMode.add(new Option(label, key));
    return [key, control];
  });
  const table = createBandTable(count, selectBand);
  plot.append(viewSwitch, table.panel);
  const sidebar = element("div", "eq-editor-controls");
  const bandList = element("div", "eq-band-list");
  bandList.setAttribute("role", "group");
  bandList.setAttribute("aria-label", t("EQ bands"));
  const bandButtons = Array.from({ length: count }, (_, index) => {
    const control = button(String(index + 1));
    control.setAttribute("aria-label", `Band ${index + 1}`);
    control.addEventListener("click", () => selectBand(index));
    bandList.append(control);
    return control;
  });
  const form = element("form", "eq-editor-form");
  const fields = element("fieldset", "settings-fields");
  const controls = specs.map((spec) => makeField(spec));
  fields.append(...controls.map(({ label }) => label));
  const apply = button(t("Apply"), "submit");
  form.append(fields, apply);
  const result = status(form);
  const readOnly = status(form);
  readOnly.textContent = t("Read only · Editing requires current channel status and write access");
  sidebar.append(bandList, form);
  editor.append(plot, sidebar);
  dialog.append(loading, editor);
  const pages = configurePhonePages(dialog, editor, plot, sidebar, fullscreen, phoneMode);

  const drafts = new Map();
  let bands = [];
  let settingsVersion;
  let selected = 0;
  let view = "magnitude";
  let saving = false;
  let needsRead = false;
  const editable = () => Boolean(bands[selected]) && dialog.open && isCurrent() && !saving && !needsRead && canEdit();
  const curve = createEqCurve(plot, {
    count, selectBand, editable, valuesForBand, phoneLayout: pages.landscape,
    dragBand(frequency, gain) {
      controls[0].field.value = frequency;
      if (gain !== undefined) controls[2].field.value = gain;
      updateDraft();
    },
  });

  function showView(next) {
    if (next === view) return;
    view = next;
    phoneMode.value = next;
    for (const [key, control] of viewButtons) {
      control.setAttribute("aria-pressed", String(view === key));
    }
    table.panel.hidden = view !== "bands";
    curve.show(view);
    if (!table.panel.hidden) table.update(valuesForBand, drafts, selected, saving);
  }

  function render() {
    syncWriteAccess();
    for (const [index, control] of bandButtons.entries()) {
      control.setAttribute("aria-pressed", String(index === selected));
      control.classList.toggle("draft", drafts.has(index));
      control.disabled = saving;
    }
    close.disabled = saving;
    if (!table.panel.hidden) table.update(valuesForBand, drafts, selected, saving);
    curve.update(bands.map((band, index) => {
      const change = drafts.get(index);
      if (!change?.valid) return band;
      const [frequency, q, gain, type, bypass] = change.values;
      return { frequency_hz: Number(frequency), q: Number(q), gain_db: Number(gain), type, bypass: bypass === "on" };
    }), selected, saving);
  }

  function valuesForBand(index) {
    return drafts.get(index)?.values ?? bandValues(bands[index]);
  }

  function showBand() {
    pages.select(selected);
    const values = valuesForBand(selected);
    controls.forEach(({ field }, index) => { field.value = values[index]; });
    render();
  }

  function syncWriteAccess() {
    if (!dialog.open || editor.hidden) return;
    const enabled = editable();
    fields.disabled = !enabled;
    apply.disabled = !enabled || !drafts.get(selected)?.valid;
    readOnly.hidden = enabled || saving || needsRead;
    readOnly.textContent = !bands[selected] ? t("Band data unavailable") : t("Read only · Editing requires current channel status and write access");
  }

  function selectBand(index) {
    if (saving || index === selected) return;
    selected = index;
    if (result.dataset.state !== "error") feedback(result, "", "");
    showBand();
  }

  function updateDraft() {
    if (!editable()) return;
    const values = controls.map(({ field }) => field.value);
    const original = bandValues(bands[selected]);
    if (values.every((value, index) => value === original[index] ||
        (index < 3 && value !== "" && Number(value) === Number(original[index])))) {
      drafts.delete(selected);
    } else {
      drafts.set(selected, { values, version: drafts.get(selected)?.version ?? settingsVersion, valid: controls.every(({ field }) => field.validity.valid) });
    }
    feedback(result, "", "");
    render();
  }

  function loadBands({ bands: current, settingsVersion: version }) {
    for (const index of drafts.keys()) {
      const previous = bandValues(bands[index]);
      if (bandValues(current[index]).some((value, field) => value !== previous[field])) {
        drafts.delete(index);
      }
    }
    bands = current;
    if (!bands[selected]) selected = Math.max(0, bands.findIndex(Boolean));
    settingsVersion = version;
  }

  async function load() {
    editor.hidden = true;
    pages.sync();
    loading.hidden = false;
    retry.hidden = true;
    feedback(loadResult, "pending", t("Reading EQ bands…"));
    try {
      const loaded = await device.queueTask(async () => {
        await device.ready;
        if (dialog.open && isCurrent()) return readBands();
      });
      if (!dialog.open) return;
      if (!loaded || !isCurrent()) {
        dialog.close();
        return;
      }
      loadBands(loaded);
      loading.hidden = true;
      editor.hidden = false;
      pages.sync();
      showBand();
    } catch (error) {
      if (!dialog.open) return;
      if (device.liveWrites) device.showReadError(error);
      feedback(loadResult, "error", t("Read failed · {0}", error.message));
      retry.hidden = false;
    }
  }

  form.addEventListener("input", updateDraft);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const draft = drafts.get(selected);
    if (saving || !draft?.valid) return;
    if (!editable()) {
      render();
      feedback(result, "error", t("Read the current channel status in Overview first"));
      return;
    }
    const index = selected;
    saving = true;
    render();
    feedback(result, "pending", t("Applying band {0}…", index + 1));
    try {
      await device.queueTask(async () => {
        if (!isCurrent() || !canEdit()) {
          feedback(result, "error", t("Read the current channel status in Overview first"));
          return;
        }
        let writeError, response;
        try {
          response = await device.postSetting("peq", channel, [String(index + 1), ...draft.values], device.host ? draft.version : settingsVersion);
        } catch (error) {
          writeError = error;
          device.handleWriteError(error);
        }
        const message = writeError ? t("Change could not be confirmed · {0}", writeError.message) : t("DSP acknowledged the change");
        try {
          loadBands(await readBands());
          if (writeError?.httpStatus !== 409) drafts.delete(index);
          else if (device.host && drafts.has(index)) drafts.get(index).version = settingsVersion;
          feedback(result, writeError ? "error" : response?.acknowledgedOnly ? "" : "success", writeError ? message : response?.acknowledgedOnly ? t("Command accepted · Readback pending") : t("Change confirmed"));
        } catch (error) {
          needsRead = true;
          if (!writeError) drafts.delete(index);
          if (device.liveWrites) device.invalidateStatus();
          feedback(result, "error", t("{0} · Readback failed · {1}. Reopen the editor to reload the values.", message, error.message));
        }
      });
    } finally {
      saving = false;
      showBand();
    }
  });

  function requestClose() {
    if (saving || (drafts.size && !window.confirm(t("Discard unapplied EQ changes?")))) return;
    dialog.close();
  }

  close.addEventListener("click", requestClose);
  retry.addEventListener("click", load);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestClose();
  });
  const stopStatusUpdates = onStatusUpdate(syncWriteAccess);
  dialog.addEventListener("close", () => {
    stopStatusUpdates();
    curve.disconnect();
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  showWorkspaceDialog(dialog, { fullscreen: pages.landscape.matches, toggle: fullscreen });
  void load();
}
