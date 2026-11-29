import { t } from "./i18n.js";
import { button, channelLabel, displayDecimal, element, feedback, numberField, readOnlyValues, reloadButton, selectField, status } from "./settings-fields.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

const crossoverModes = [["bypass", "Bypass"],
  ...[["bw", "Butterworth", 6], ["bs", "Bessel", 6], ["lr", "Linkwitz-Riley", 12]].flatMap(([key, name, step]) =>
    Array.from({ length: 48 / step }, (_, index) => {
      const slope = step * (index + 1);
      return [key + slope, t("{0} · {1} dB/oct", name, slope)];
    }))];
export const crossoverFields = [numberField(t("Cutoff (Hz)"), 19.686266, 20160), selectField(t("Mode"), crossoverModes)];
export const crossoverPasses = [["hp", t("High-pass")], ["lp", t("Low-pass")]];
const crossoverModeValues = new Set(crossoverModes.map(([mode]) => mode));

const filterValues = (filter) => [filter.frequency_hz.toFixed(2), filter.mode];
const modeLabels = new Map(crossoverModes);
const axisPosition = (hz) => Math.min(100, Math.max(0, Math.log10(hz / 20) / 3 * 100));
const compactHz = (hz) => hz >= 1000 ? displayDecimal(Number((hz / 1000).toPrecision(3))) + "k" : displayDecimal(Number(hz.toFixed(1)));

function channelLink(rows, id) {
  const link = Array.isArray(rows) && rows.find((row) => row?.channel === id);
  if (link?.state === "independent" && link.owner === null && link.members?.length === 0)
    return { state: "independent", label: t("Independent") };
  if (link?.state === "linked" && Array.isArray(link.members) && link.members.length > 1 &&
      link.members[0] === link.owner && link.members.includes(id)) {
    if (link.members.length === 2) return { state: "linked", label: t("{0} leads · {1} follows", link.owner, link.members[1]) };
    return { state: "linked", label: t("Leader {0} · Followers {1}", link.owner, link.members.slice(1).join(", ")) };
  }
  return { state: "unknown", label: t("Channel link unknown") };
}

function linkNote(link) {
  return link.state === "independent" ? link.label :
    t("{0} · Crossover is read only", link.label);
}

function cutoffRow(list, channel, label, select) {
  const row = button("");
  row.className = "crossover-row";
  row.dataset.refreshFocus = channel;
  row.setAttribute("aria-controls", "crossover-editor-" + channel);
  const name = element("span", "crossover-name", channel);
  const linkBadge = element("span", "channel-link-badge");
  name.append(linkBadge);
  if (label !== channel) name.append(element("small", "", label.slice(channel.length + 3)));
  const track = element("span", "crossover-track");
  track.setAttribute("aria-hidden", "true");
  track.append(element("i", "crossover-band"));
  const hp = element("span", "crossover-hp");
  const lp = element("span", "crossover-lp");
  const values = [hp, lp].map((frequency) => {
    const cell = element("span", "crossover-cutoff");
    const mode = element("small", "crossover-mode");
    cell.append(frequency, mode);
    return { cell, mode };
  });
  row.append(name, track, ...values.map(({ cell }) => cell));
  row.addEventListener("click", select);
  list.append(row);
  let description;
  function labelRow() {
    row.setAttribute("aria-label", description + (row.dataset.draft === "true" ? t(" · Unapplied changes") : ""));
  }
  return {
    row,
    draft(active) {
      row.dataset.draft = String(active);
      labelRow();
    },
    update(filters, link) {
      linkBadge.hidden = link.state === "independent";
      linkBadge.dataset.state = link.state;
      linkBadge.textContent = link.state === "unknown" ? "?" : "";
      linkBadge.title = link.label;
      const high = filters.hp.mode !== "bypass";
      const low = filters.lp.mode !== "bypass";
      const from = high ? axisPosition(filters.hp.frequency_hz) : 0;
      const to = low ? axisPosition(filters.lp.frequency_hz) : 100;
      const crossed = high && low && filters.hp.frequency_hz >= filters.lp.frequency_hz;
      row.dataset.range = crossed ? "crossed" : high || low ? "filtered" : "bypass";
      track.dataset.hp = String(high);
      track.dataset.lp = String(low);
      track.style.setProperty("--hp", from + "%");
      track.style.setProperty("--lp", to + "%");
      hp.textContent = high ? compactHz(filters.hp.frequency_hz) : "Bypass";
      lp.textContent = low ? compactHz(filters.lp.frequency_hz) : "Bypass";
      values[0].mode.textContent = high ? filters.hp.mode.toUpperCase() : "";
      values[1].mode.textContent = low ? filters.lp.mode.toUpperCase() : "";
      const detail = (filter) => filter.mode === "bypass" ? "Bypass" :
        displayDecimal(filter.frequency_hz) + " Hz · " + modeLabels.get(filter.mode);
      description = t("{0} · High-pass {1} · Low-pass {2}", label, detail(filters.hp), detail(filters.lp)) + " · " + link.label;
      row.title = description;
      labelRow();
    },
  };
}

function createBank(panel) {
  const layout = element("div", "crossover-layout");
  const list = element("section", "crossover-bank");
  list.append(element("h3", "", t("Confirmed IIR cutoffs")));
  const head = element("div", "crossover-columns");
  head.setAttribute("aria-hidden", "true");
  const axis = element("span", "crossover-axis");
  for (const tick of ["20", "200", "2k", "20k"]) axis.append(element("span", "", tick));
  head.append(element("span", "", t("Output")), axis, element("span", "", "HP · Hz"), element("span", "", t("LP · Hz")));
  list.append(head);
  const detail = element("div", "crossover-detail");
  layout.append(list, detail);
  panel.append(layout);
  return { list, detail };
}

// The channel card and the comparison view share the same verified pair and draft handling.
export async function populateCrossovers(panel, device, settings, forms, token, { channel, selection, invalidateRead }) {
  const ids = selection ? device.outputIds : [channel];
  const crossoverRow = (data, id) => {
    const group = (device.host || data.firmware === "DSP408 V0104") && device.inputIds?.includes(id) ? data.inputs : data.outputs;
    return Array.isArray(group) ? group.find((item) => item?.channel === id) : undefined;
  };
  const read = async () => {
    const data = await settings.readStructured("crossovers-json");
    if (data.firmware !== "DSP408 V0104" && device.cachedSettings &&
        (typeof data.settings_version !== "string" || !/^[1-9][0-9]{0,18}$/.test(data.settings_version))) {
      throw new Error(t("The DSP settings snapshot is unavailable"));
    }
    for (const id of ids) {
      const output = crossoverRow(data, id);
      if (output?.channel !== id) throw new Error(t("Missing crossover settings for {0}", id));
      for (const [pass] of crossoverPasses) {
        const filter = output[pass];
        if (!Number.isFinite(filter?.frequency_hz) || filter.frequency_hz <= 0 || !crossoverModeValues.has(filter.mode)) {
          throw new Error(t("Invalid crossover settings for {0}", id));
        }
      }
    }
    if ((!device.host || device.canRead("links-json")) && !device.cachedSettings && (data.firmware === "DSP408 V0104" || data.firmware === "FIR408 V0113P")) {
      try {
        const links = await settings.readStructured("links-json");
        if (links.firmware === data.firmware) {
          data.output_links = links.outputs;
          data.input_links = links.inputs;
        }
      } catch {
        // Keep confirmed filters visible when link membership cannot be read.
      }
    }
    return data;
  };
  const linkFor = (data, id) => channelLink(id.startsWith("In") ? data.input_links : data.output_links, id);

  const initial = await read();
  if (!settings.sameView(token)) return;
  let version = initial.settings_version;
  const bank = selection && createBank(panel);
  const records = new Map();
  function showSelection(focus = false) {
    for (const [id, record] of records) {
      const selected = selection.channel === id;
      record.editor.hidden = !selected;
      record.marker.row.setAttribute("aria-pressed", String(selected));
    }
    if (focus) {
      const { heading, back, editor } = records.get(selection.channel);
      heading.focus({ preventScroll: true });
      if (back.getClientRects().length) editor.scrollIntoView({ block: "start" });
    }
  }
  function draw(record, output) {
    record.marker.update(output, record.link);
    const hp = output.hp, lp = output.lp;
    const overlap = hp.mode !== "bypass" && lp.mode !== "bypass" && hp.frequency_hz >= lp.frequency_hz;
    record.warning.textContent = overlap ? (hp.frequency_hz === lp.frequency_hz ?
      t("Both cutoffs are at the same frequency.") : t("High-pass cutoff is above low-pass cutoff.")) : "";
  }
  async function readBack(id, pass) {
    version = undefined;
    let latest;
    try {
      latest = await read();
    } catch (error) {
      invalidateRead?.();
      throw error;
    }
    version = latest.settings_version;
    if (settings.sameView(token)) {
      for (const [other, record] of records) {
        const output = crossoverRow(latest, other);
        const wasIndependent = record.link.state === "independent";
        record.link = linkFor(latest, other);
        record.linkNote.textContent = linkNote(record.link);
        if (bank) draw(record, output);
        if (wasIndependent !== (record.link.state === "independent")) {
          record.renderPasses(output);
          continue;
        }
        for (const [key, update] of record.updates) {
          if (other !== id || key !== pass) update(filterValues(output[key]));
        }
      }
    }
    return filterValues(crossoverRow(latest, id)[pass]);
  }

  for (const id of ids) {
    const output = crossoverRow(initial, id);
    const record = { updates: new Map(), link: linkFor(initial, id) };
    records.set(id, record);
    let parent = panel;
    if (bank) {
      const label = channelLabel(device.channels, id);
      const editor = element("section", "control-card crossover-output");
      bank.detail.append(editor);
      editor.id = "crossover-editor-" + id;
      const head = element("header", "crossover-editor-head");
      const heading = element("h3", "", label);
      const back = button(t("Back to outputs"));
      back.className = "crossover-back";
      back.dataset.refreshFocus = id + "-back";
      head.append(heading, back);
      editor.append(head);
      heading.tabIndex = -1;
      heading.dataset.refreshFocus = id + "-heading";
      const warning = element("p", "crossover-warning");
      editor.append(warning);
      const draftStatus = element("span", "crossover-draft", t("Draft"));
      draftStatus.hidden = true;
      heading.append(draftStatus);
      const marker = cutoffRow(bank.list, id, label, () => {
        selection.channel = id;
        showSelection(true);
      });
      back.addEventListener("click", () => marker.row.focus());
      Object.assign(record, { editor, heading, marker, warning, draftStatus, back });
      draw(record, output);
      parent = editor;
    }
    record.linkNote = element("p", "crossover-link-note", linkNote(record.link));
    parent.append(record.linkNote);
    const passes = element("div", "crossover-passes");
    parent.append(passes);
    record.renderPasses = (output) => {
      passes.replaceChildren();
      record.updates.clear();
      if (bank) {
        record.marker.draft(false);
        record.draftStatus.hidden = true;
      }
      const drafts = new Set();
      for (const [pass, title] of crossoverPasses) {
        const section = element("section", "crossover-pass");
        section.append(element("h4", "", title));
        if ((!device.host && initial.firmware === "DSP408 V0104") || record.link.state !== "independent") {
          record.updates.set(pass, readOnlyValues(section, crossoverFields, filterValues(output[pass])));
          passes.append(section);
          continue;
        }
        const update = forms.valueFields(section, {
          op: "crossover", channel: id, token, specs: crossoverFields, values: filterValues(output[pass]),
          readBack: () => readBack(id, pass), prefix: [pass], fromCache: device.cachedSettings,
          getSettingsVersion: (device.cachedSettings || device.host) ? () => version : undefined,
          requireDraft: Boolean(bank),
          canEdit: () => record.link.state === "independent",
          action: bank ? (pass === "hp" ? t("Apply high-pass") : t("Apply low-pass")) : undefined,
          onDraftChange: bank ? (active) => {
            if (active) drafts.add(pass);
            else drafts.delete(pass);
            record.marker.draft(drafts.size > 0);
            record.draftStatus.hidden = drafts.size === 0;
          } : undefined,
          successMessage: (confirmed, actual) => {
            if (confirmed && filterValues(confirmed[pass]).some((value, index) => value !== actual[index])) {
              return t("Write confirmed · DSP settings changed again · Showing current values");
            }
          },
        });
        record.updates.set(pass, update);
        passes.append(section);
      }
    };
    record.renderPasses(output);
  }
  if (bank) showSelection();
}

export function createCrossoverView(device, settings, forms, controls, selection) {
  const open = document.getElementById("open-crossover-workspace");
  const dialog = document.getElementById("crossover-workspace");
  const headerActions = dialog.querySelector(".crossover-workspace-actions");
  open.disabled = false;
  open.addEventListener("click", () => {
    const readActions = controls.querySelector(":scope > .settings-actions");
    if (readActions) headerActions.prepend(readActions);
    dialog.append(controls);
    showWorkspaceDialog(dialog, { fullscreen: true });
  });
  dialog.querySelector(":scope > header button").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    const readActions = headerActions.querySelector(".settings-actions");
    if (readActions) controls.prepend(readActions);
    dialog.before(controls);
    if (device.activeView === "crossover") open.focus({ preventScroll: true });
  });

  return function show() {
    const token = settings.beginView();
    controls.replaceChildren();
    const populate = (panel, invalidateRead) =>
      populateCrossovers(panel, device, settings, forms, token, { selection, invalidateRead });
    if (device.liveConsole) {
      forms.manualRead(controls, t("Read crossovers"), token, populate, device.cachedSettings);
      return;
    }
    reloadButton(controls, refresh);
    const result = status(controls);
    const content = element("div");
    controls.append(content);
    const drafts = new Map();
    let loading = false;
    function refresh() {
      if (loading) return;
      loading = true;
      feedback(result, "pending", t("Reading crossovers…"));
      void device.queueTask(async () => {
        try {
          if (!settings.sameView(token)) return;
          await settings.readDeviceStatus();
          if (!settings.sameView(token)) return;
          const next = document.createDocumentFragment();
          await populate(next);
          if (settings.sameView(token)) {
            forms.replaceWithDrafts(content, next, drafts);
            forms.enableForms(content);
            feedback(result, "", "");
          }
        } catch (error) {
          if (settings.sameView(token)) feedback(result, "error", t("Read failed · {0}", error.message));
        } finally {
          loading = false;
        }
      });
    }
    refresh();
  };
}
