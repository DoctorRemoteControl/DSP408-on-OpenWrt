import { t } from "./i18n.js";
import { button, channelLabel, displayDecimal, element, feedback, makeField, sameNumericInput, status, updateDbPreview } from "./settings-fields.js";
import { createEqCurve } from "./settings-eq-curve.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

const bandValues = (band) => !band ? ["", "", "", "", ""] : [band.frequency_hz.toFixed(2), band.q.toFixed(3), band.gain_db.toFixed(1),
  band.type, band.bypass ? "on" : "off"];

function configurePhonePages(editor, plot, controls, fullscreen, mode, onPageChange, signal) {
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
    const surface = editor.parentElement;
    if (paged) surface.dataset.eqPage = page;
    else delete surface.dataset.eqPage;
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
    onPageChange(paged && page === "curve");
  }

  const sync = () => show(page);
  curve.addEventListener("click", () => show("curve"), { signal });
  band.addEventListener("click", () => show("band"), { signal });
  landscape.addEventListener("change", sync, { signal });

  // Both nodes travel with the editor between its tab and fullscreen dialog.
  function listen(type, handler) {
    for (const node of [fullscreen.parentElement, editor]) {
      node.addEventListener(type, handler, { passive: true, signal });
    }
  }
  listen("touchstart", event => {
    start = undefined;
    if (!landscape.matches || editor.hidden || event.touches.length !== 1 ||
        event.target.closest(".eq-point, input, select, textarea")) return;
    const scroll = event.target.closest(".eq-band-table, .eq-editor-controls");
    // Let a table or the band controls finish scrolling before turning the page.
    if (scroll && (page === "band" ? scroll.scrollTop > 1 :
        scroll.scrollTop + scroll.clientHeight < scroll.scrollHeight - 1)) return;
    start = event.touches[0];
  });
  listen("touchcancel", () => { start = undefined; });
  listen("touchend", event => {
    const from = start;
    start = undefined;
    if (!from || event.touches.length || !landscape.matches) return;
    const end = event.changedTouches[0];
    const dy = end.clientY - from.clientY;
    if (Math.abs(dy) < 44 || Math.abs(dy) < 1.4 * Math.abs(end.clientX - from.clientX)) return;
    show(dy < 0 ? "band" : "curve");
  });
  sync();
  return { landscape, sync, select(index) { band.textContent = t("Band {0}", index + 1); } };
}

function createBandTable(count, selectBand, signal) {
  const panel = element("div", "eq-band-table");
  panel.hidden = true;
  const table = element("table");
  table.setAttribute("aria-label", t("EQ band values"));
  const header = table.createTHead().insertRow();
  for (const label of ["Band", "Hz", "Q", "dB", t("Type"), "Bypass"]) {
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
    control.addEventListener("click", () => selectBand(index), { signal });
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

/** Mount in an EQ tab or open a standalone dialog. Dispose when retiring the owning view. */
export function openEqEditor(device, { channel, count, specs, readBands, onStatusUpdate, isCurrent, canEdit, mount }) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const inline = mount ? element("section", "eq-editor eq-inline") : null;
  const dialog = element("dialog", "workspace-dialog eq-editor");
  const header = element("header");
  const label = channelLabel(device.channels, channel);
  const title = element("h2");
  title.title = t("Parametric EQ · {0}", label);
  title.append(element("span", "eq-title-wide", title.title), element("span", "eq-title-phone", "PEQ · " + label));
  title.id = "eq-editor-title";
  dialog.setAttribute("aria-labelledby", title.id);
  inline?.setAttribute("aria-labelledby", title.id);
  const close = button(t("Close"));
  close.className = "icon-only";
  close.dataset.icon = "close";
  close.title = t("Close EQ editor");
  close.setAttribute("aria-label", close.title);
  close.autofocus = true;
  const fullscreen = button(t("Full screen"));
  fullscreen.className = "icon-only";
  const expand = inline ? button(t("Full screen")) : null;
  if (expand) {
    expand.className = "icon-only";
    expand.dataset.icon = "expand";
    expand.title = expand.textContent;
  }
  header.append(title, fullscreen, close);
  if (expand) header.append(expand);

  const loading = element("div", "eq-editor-loading");
  const loadResult = status(loading);
  const retry = button(t("Retry"), "button", "refresh");
  retry.hidden = true;
  loading.append(retry);
  const editor = element("div", "eq-editor-layout");
  const plot = element("div", "eq-editor-plot");
  const viewSwitch = element("div", "eq-view-switch");
  viewSwitch.setAttribute("role", "group");
  viewSwitch.setAttribute("aria-label", t("EQ view"));
  const phoneMode = element("select", "eq-phone-mode");
  phoneMode.setAttribute("aria-label", t("EQ view"));
  phoneMode.addEventListener("change", () => showView(phoneMode.value), { signal });
  const viewButtons = [["magnitude", t("Magnitude")], ["phase", "Phase"], ["bands", t("Band values")]].map(([key, label]) => {
    const control = button(label);
    control.setAttribute("aria-pressed", String(key === "magnitude"));
    control.addEventListener("click", () => showView(key), { signal });
    viewSwitch.append(control);
    phoneMode.add(new Option(label, key));
    return [key, control];
  });
  const table = createBandTable(count, selectBand, signal);
  plot.append(viewSwitch, table.panel);
  const sidebar = element("div", "eq-editor-controls");
  const bandList = element("div", "eq-band-list");
  bandList.setAttribute("role", "group");
  bandList.setAttribute("aria-label", t("EQ bands"));
  const bandButtons = Array.from({ length: count }, (_, index) => {
    const control = button(String(index + 1));
    control.setAttribute("aria-label", `Band ${index + 1}`);
    control.addEventListener("click", () => selectBand(index), { signal });
    bandList.append(control);
    return control;
  });
  const form = element("form", "eq-editor-form");
  const fields = element("fieldset", "settings-fields");
  const controls = specs.map((spec) => makeField(spec));
  fields.append(...controls.map(({ label }) => label));
  const apply = button(t("Apply"), "submit", "apply");
  form.append(fields, apply);
  const result = status(form, "control-feedback eq-write-feedback");
  const readOnly = status(form);
  readOnly.textContent = t("Read only · Editing requires current channel status and write access");
  const bypassStatus = element("p", "eq-bypass-state");
  bypassStatus.hidden = true;
  sidebar.append(bypassStatus, bandList, form);
  editor.append(plot, sidebar);
  const content = [header, loading, editor];
  (inline ?? dialog).append(...content);
  const pages = configurePhonePages(editor, plot, sidebar, fullscreen, phoneMode, onCurvePage => {
    if (onCurvePage) plot.after(result);
    else readOnly.before(result);
  }, signal);

  const drafts = new Map();
  let bands = [];
  let channelBypass;
  let settingsVersion;
  let selected = 0;
  let view = "magnitude";
  let saving = false;
  let needsRead = false;
  let previousDragDraft;
  const active = () => !signal.aborted && (dialog.open || inline?.isConnected);
  const editable = () => Boolean(bands[selected]) && active() && isCurrent() && !saving && !needsRead && canEdit();
  const curve = createEqCurve(plot, {
    count, selectBand, editable, valuesForBand, phoneLayout: pages.landscape,
    dragBand(index, frequency, gain) {
      previousDragDraft ??= { draft: drafts.get(index), values: valuesForBand(index) };
      selectBand(index);
      controls[0].field.value = frequency;
      if (gain !== undefined) controls[2].field.value = gain;
      updateDraft();
    },
    finishDrag(index, commit) {
      const { draft, values } = previousDragDraft;
      previousDragDraft = undefined;
      const current = valuesForBand(index);
      const moved = [0, 2].some(field => !sameNumericInput(controls[field].field, values[field], current[field]));
      if (commit && moved && editable() && selected === index) {
        void saveBand();
      } else {
        if (draft) drafts.set(index, draft);
        else drafts.delete(index);
        showBand();
      }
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
    updateDbPreview(controls[2].field);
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
      return { frequency_hz: Number(frequency), q: Number(q), gain_db: specs[2].storedDb(gain), type, bypass: bypass === "on" };
    }), selected, saving, channelBypass);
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
    if (!active() || editor.hidden) return;
    const enabled = editable();
    curve.setEditable(enabled);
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
        (index < 3 && sameNumericInput(controls[index].field, value, original[index])))) {
      drafts.delete(selected);
    } else {
      drafts.set(selected, { values, version: drafts.get(selected)?.version ?? settingsVersion, valid: controls.every(({ field }) => field.validity.valid) });
    }
    feedback(result, "", "");
    render();
  }

  function loadBands({ bands: current, channelBypass: bypass, settingsVersion: version }) {
    channelBypass = typeof bypass === "boolean" ? bypass : undefined;
    bypassStatus.hidden = channelBypass === undefined;
    if (!bypassStatus.hidden) bypassStatus.textContent = t("Global bypass") + " · " + t(channelBypass ? "On" : "Off");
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
        if (active() && isCurrent()) return readBands();
      });
      if (!active()) return;
      if (!loaded || !isCurrent()) {
        dispose();
        return;
      }
      loadBands(loaded);
      loading.hidden = true;
      editor.hidden = false;
      pages.sync();
      showBand();
    } catch (error) {
      if (!active()) return;
      if (device.liveWrites) device.showReadError(error);
      feedback(loadResult, "error", t("Read failed · {0}", error.message));
      retry.hidden = false;
    }
  }

  async function saveBand() {
    const draft = drafts.get(selected);
    if (saving || !draft?.valid) return;
    if (!editable()) {
      render();
      feedback(result, "error", t("Read the channel status under Common → Gain first"));
      return;
    }
    const index = selected;
    saving = true;
    render();
    feedback(result, "pending", t("Applying band {0}…", index + 1));
    try {
      await device.queueTask(async () => {
        if (!active() || !isCurrent() || !canEdit()) {
          feedback(result, "error", t("Read the channel status under Common → Gain first"));
          return;
        }
        let writeError, response;
        try {
          const values = [...draft.values];
          values[2] = String(specs[2].storedDb(values[2]));
          response = await device.postSetting("peq", channel, [String(index + 1), ...values], device.host ? draft.version : settingsVersion);
        } catch (error) {
          writeError = error;
          device.handleWriteError(error);
        }
        const message = writeError ? t("Change could not be confirmed · {0}", writeError.message) : t("DSP acknowledged the change");
        try {
          if (!active() || !isCurrent()) return;
          const freshBands = await readBands();
          if (!active() || !isCurrent()) return;
          loadBands(freshBands);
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
      if (active()) showBand();
    }
  }

  form.addEventListener("input", updateDraft, { signal });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveBand();
  }, { signal });

  function requestClose() {
    if (saving || (!inline && drafts.size && !window.confirm(t("Discard unapplied EQ changes?")))) return;
    dialog.close();
  }

  close.addEventListener("click", requestClose, { signal });
  retry.addEventListener("click", load, { signal });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestClose();
  }, { signal });
  const stopStatusUpdates = onStatusUpdate(syncWriteAccess);
  function dispose() {
    if (signal.aborted) return;
    lifetime.abort();
    stopStatusUpdates();
    curve.disconnect();
    if (dialog.open) dialog.close();
    dialog.remove();
    inline?.remove();
  }

  function mountInline() {
    fullscreen.hidden = true;
    close.hidden = true;
    expand.hidden = false;
    inline.append(...content);
    mount.append(inline);
    pages.sync();
  }

  function openDialog() {
    if (signal.aborted || dialog.open) return;
    if (inline) {
      expand.hidden = true;
      fullscreen.hidden = false;
      close.hidden = false;
      dialog.append(...content);
      inline.remove();
    }
    document.body.append(dialog);
    pages.sync();
    showWorkspaceDialog(dialog, { fullscreen: Boolean(inline) || pages.landscape.matches, toggle: fullscreen });
    // The shared workspace restores the LEDs and releases fullscreen before the header moves back.
    dialog.addEventListener("close", () => {
      if (!inline) { dispose(); return; }
      dialog.remove();
      if (!signal.aborted) {
        mountInline();
        expand.focus({ preventScroll: true });
      }
    }, { once: true });
  }

  if (inline) {
    expand.addEventListener("click", openDialog, { signal });
    mountInline();
  } else openDialog();
  void load();
  return dispose;
}
