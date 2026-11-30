import { t } from "./i18n.js";
import { button, channelLabel, displayDecimal, element, feedback, numberField, readOnlyValues, reloadButton, selectField, status } from "./settings-fields.js";
import { populateFirGenerator, populateFirMode } from "./settings-fir.js";
import { createCrossoverPlot } from "./settings-crossover-plot.js";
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

function drawPlot(record) {
  if (!record.plot) return;
  if (record.mode === "unknown") {
    record.plot({});
    return;
  }
  if (record.mode === "fir") {
    const fir = record.firDraft ?? record.fir;
    if (!fir || fir.type === "external") {
      record.plot({});
      return;
    }
    const hp = fir.type === "highpass" || fir.type === "bandpass" ? fir.hp_hz : undefined;
    const lp = fir.type === "lowpass" || fir.type === "bandpass" ? fir.lp_hz : undefined;
    record.plot({ fir: { hp, lp }, draft: Boolean(record.firDraft) });
    return;
  }
  const pair = record.output;
  const draft = record.drafts.size ? { ...pair, ...Object.fromEntries(record.drafts) } : undefined;
  record.plot({ pair, draft });
}

function channelLink(rows, id) {
  const matches = Array.isArray(rows) ? rows.filter(row => row?.channel === id) : [];
  const link = matches.length === 1 ? matches[0] : undefined;
  if (link?.state === "independent" && link.owner === null && Array.isArray(link.members) && link.members.length === 0)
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
  const signalPath = element("small");
  signalPath.hidden = true;
  name.append(signalPath);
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
    const current = signalPath.hidden ? description : description + " · " + signalPath.textContent;
    row.title = current;
    row.setAttribute("aria-label", current + (row.dataset.draft === "true" ? t(" · Unapplied changes") : ""));
  }
  return {
    row,
    draft(active) {
      row.dataset.draft = String(active);
      labelRow();
    },
    setMode(mode) {
      signalPath.textContent = mode === "unknown" ? t("Unknown") : mode.toUpperCase();
      signalPath.hidden = false;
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
  const ids = selection ? device.outputIds.filter((id) => !device.host || device.canRead("crossovers-json", id)) : [channel];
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
    const missingLinks = ids.some(id => data[id.startsWith("In") ? "input_links" : "output_links"] === undefined);
    if (missingLinks && !device.cachedSettings && (device.host ? device.canRead("links-json") :
        data.firmware === "DSP408 V0104" || data.firmware === "FIR408 V0113P")) {
      try {
        const links = await settings.readStructured("links-json");
        if (links.firmware === data.firmware) {
          if (data.output_links === undefined) data.output_links = links.outputs;
          if (data.input_links === undefined) data.input_links = links.inputs;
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
    record.output = output;
    record.marker.update(output, record.link);
    const hp = output.hp, lp = output.lp;
    const overlap = hp.mode !== "bypass" && lp.mode !== "bypass" && hp.frequency_hz >= lp.frequency_hz;
    record.warning.textContent = overlap ? (hp.frequency_hz === lp.frequency_hz ?
      t("Both cutoffs are at the same frequency.") : t("High-pass cutoff is above low-pass cutoff.")) : "";
    drawPlot(record);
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
        record.output = output;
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
    if (id !== undefined) {
      await records.get(id).refreshMode?.();
      return filterValues(crossoverRow(latest, id)[pass]);
    }
  }

  const modeReads = [];
  for (const id of ids) {
    const output = crossoverRow(initial, id);
    const switchable = initial.firmware === "FIR408 V0113P" && device.outputIds.includes(id);
    const record = { updates: new Map(), drafts: new Map(), cutoffs: new Map(), link: linkFor(initial, id),
      mode: switchable ? "unknown" : "iir", output };
    const canSetPass = pass => record.mode === "iir" && record.link.state === "independent" &&
      (record.output[pass].writable === undefined || record.output[pass].writable === true);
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
        if (selection.select) selection.select(id);
        else selection.channel = id;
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
    if (switchable) {
      let generator;
      let showStandby = false;
      const generatorId = "crossover-fir-" + id;
      const generatorButton = device.canRead("fir-json", id) && button(t("FIR generator"));
      function syncGenerator() {
        if (!generatorButton) return;
        const firActive = record.mode === "fir";
        const visible = firActive || showStandby;
        generatorButton.hidden = firActive;
        generatorButton.setAttribute("aria-expanded", String(visible));
        if (visible && !generator) {
          generator = element("section", "crossover-fir");
          generator.id = generatorId;
          generator.append(element("h4", "", t("FIR generator")));
          parent.append(generator);
          forms.manualRead(generator, t("Read FIR generator"), token,
            (content) => populateFirGenerator(content, device, settings, forms, id, token, {
              onFilter(values, draft) {
                if (draft) record.firDraft = values;
                else record.fir = values;
                drawPlot(record);
              },
            }), device.cachedSettings);
        }
        if (generator) generator.hidden = !visible;
      }
      if (generatorButton) {
        generatorButton.className = "crossover-generator-toggle";
        generatorButton.setAttribute("aria-controls", generatorId);
        generatorButton.setAttribute("aria-expanded", "false");
        generatorButton.addEventListener("click", () => {
          showStandby = !showStandby;
          syncGenerator();
        });
        record.generatorButton = generatorButton;
      }
      const onMode = (mode) => {
        record.mode = mode;
        passes.hidden = mode === "fir";
        if (record.warning) record.warning.hidden = passes.hidden;
        record.marker?.setMode(mode);
        forms.enableForms(passes);
        syncGenerator();
        drawPlot(record);
      };
      record.marker?.setMode("unknown");
      if (device.canRead("fir-mode-json", id)) {
        const modePanel = element("section", "crossover-signal-path");
        parent.append(modePanel);
        const showModeError = (error) => {
          if (settings.sameView(token)) feedback(status(modePanel), "error", t("Read failed · {0}", error.message));
        };
        modeReads.push(populateFirMode(modePanel, device, settings, forms, id, token, {
          onMode, onReadBack: () => readBack(), canEdit: () => record.link.state === "independent",
        }).then((refresh) => {
          if (refresh) record.refreshMode = () => refresh().catch(showModeError);
        }).catch(showModeError));
      }
    }
    if (bank) {
      const canDrag = pass => record.cutoffs.has(pass) && canSetPass(pass);
      record.plot = createCrossoverPlot(parent, {
        canDrag,
        cutoffValue: pass => record.cutoffs.get(pass).value,
        dragCutoff(pass, hz) {
          const field = record.cutoffs.get(pass);
          if (!canDrag(pass) || !field.matches(":enabled")) return;
          field.value = hz;
          field.dispatchEvent(new Event("input", { bubbles: true }));
        },
      });
    }
    drawPlot(record);
    parent.append(passes);
    if (record.generatorButton) parent.append(record.generatorButton);
    record.renderPasses = (output) => {
      passes.replaceChildren();
      record.updates.clear();
      record.drafts.clear();
      record.cutoffs.clear();
      drawPlot(record);
      if (bank) {
        record.marker.draft(false);
        record.draftStatus.hidden = true;
      }
      const draftPasses = new Set();
      for (const [pass, title] of crossoverPasses) {
        const section = element("section", "crossover-pass");
        section.append(element("h4", "", title));
        if ((!device.host && initial.firmware === "DSP408 V0104") || record.link.state !== "independent" ||
            output[pass].writable === false) {
          record.updates.set(pass, readOnlyValues(section, crossoverFields, filterValues(output[pass])));
          if (output[pass].writable === false) section.append(element("p", "control-feedback", t("Read only")));
          passes.append(section);
          continue;
        }
        const update = forms.valueFields(section, {
          op: "crossover", channel: id, token, specs: crossoverFields, values: filterValues(output[pass]),
          readBack: () => readBack(id, pass), prefix: [pass], fromCache: device.cachedSettings,
          getSettingsVersion: (device.cachedSettings || device.host) ? () => version : undefined,
          requireDraft: Boolean(bank),
          canEdit: () => canSetPass(pass),
          readOnlyMessage: (device.host?.transport ?? device.host?.target?.transport) === "usb" ?
            t("Read-only over this USB connection") : undefined,
          action: bank ? (pass === "hp" ? t("Apply high-pass") : t("Apply low-pass")) : undefined,
          onDraftChange: bank ? (active, [frequency, mode]) => {
            if (active) draftPasses.add(pass);
            else draftPasses.delete(pass);
            const hz = Number(frequency);
            if (active && hz >= crossoverFields[0].min && hz <= crossoverFields[0].max && crossoverModeValues.has(mode))
              record.drafts.set(pass, { frequency_hz: hz, mode });
            else record.drafts.delete(pass);
            record.marker.draft(draftPasses.size > 0);
            record.draftStatus.hidden = draftPasses.size === 0;
            drawPlot(record);
          } : undefined,
          successMessage: (confirmed, actual) => {
            if (confirmed && filterValues(confirmed[pass]).some((value, index) => value !== actual[index])) {
              return t("Write confirmed · DSP settings changed again · Showing current values");
            }
          },
        });
        record.updates.set(pass, update);
        const cutoff = bank && section.querySelector('input[type="number"]');
        if (cutoff) record.cutoffs.set(pass, cutoff);
        passes.append(section);
      }
      drawPlot(record);
    };
    record.renderPasses(output);
  }
  await Promise.all(modeReads);
  if (!settings.sameView(token)) return;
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
    const populate = (panel, invalidateRead) => {
      const filterScope = device.inputIds.includes(selection.channel) ? { channel: selection.channel } : { selection };
      return populateCrossovers(panel, device, settings, forms, token, { ...filterScope, invalidateRead });
    };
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
