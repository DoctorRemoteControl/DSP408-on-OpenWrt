import { currentMiniPresetDraft, miniPresets, restoreMiniPresetDraft } from "./mini-presets.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";
import { languageLink, locale, t } from "./i18n.js";
import { element } from "./settings-fields.js";
import { checkedTestTone, testToneValues } from "./test-tone.js";

const inputs = ["InA", "InB", "InC", "InD"];
const outputs = ["Out1", "Out2", "Out3", "Out4"];
const ids = [...inputs, ...outputs];
const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
const unknown = () => t("Unknown");
const value = (item) => Number.isFinite(item) ? number.format(item) : unknown();
const onOff = (item) => typeof item === "boolean" ? (item ? t("On") : t("Off")) : unknown();
const invalid = () => new Error(t("Incomplete Mini settings response"));

function table(columns, rows) {
  const scroll = element("div", "mini-settings-table");
  const grid = element("table");
  const head = element("thead"), body = element("tbody"), header = element("tr");
  for (const column of columns) {
    const th = element("th", "", column);
    th.scope = "col";
    header.append(th);
  }
  for (const values of rows) {
    const tr = element("tr");
    const th = element("th", "", values[0]);
    th.scope = "row";
    tr.append(th);
    for (const item of values.slice(1)) tr.append(element("td", "", item));
    body.append(tr);
  }
  head.append(header);
  grid.append(head, body);
  scroll.append(grid);
  return scroll;
}

function ordered(records, keys, key = "channel") {
  if (!Array.isArray(records) || records.length !== keys.length) throw invalid();
  return keys.map((id) => {
    const row = records.find((item) => item?.[key] === id);
    if (!row) throw invalid();
    return row;
  });
}

export async function miniSettings(topic, output, firmware, read, change, live = false) {
  async function structured(op) {
    const data = await read(op);
    if (data?.firmware !== firmware) throw invalid();
    return data;
  }
  if (topic === "channels") {
    const data = await structured("channel-status");
    const rows = ordered(data.channels, ids, "id").map((row) => {
      const input = row.id.startsWith("In");
      if (typeof row.name !== "string" || typeof row.muted !== "boolean" || !["normal", "inverted"].includes(row.phase) ||
          (row.gain_db !== null && !Number.isFinite(row.gain_db)) ||
          (row.delay_ms !== null && (input || !Number.isFinite(row.delay_ms)))) throw invalid();
      return [row.id, row.name, value(row.gain_db), input ? "—" : value(row.delay_ms),
        row.phase === "normal" ? "0°" : "180°", onOff(row.muted)];
    });
    return table([t("Channel"), t("Channel name"), t("Gain (dB)"), t("Delay (ms)"), t("Polarity"), t("Mute")], rows);
  }
  if (topic === "routing") {
    const data = await structured("matrix-json");
    return table([t("Output"), ...inputs], ordered(data.outputs, outputs).map((row) =>
      [row.channel, ...ordered(row.inputs, inputs).map((point) => onOff(point.enabled))]));
  }
  if (topic === "crossovers") {
    const data = await structured("crossovers-json");
    const pass = (item) => {
      if (!item || !Number.isInteger(item.mode_raw) || !Number.isInteger(item.frequency_raw)) throw invalid();
      return (item.mode === "unknown" ? t("Unknown ({0})", item.mode_raw) : item.mode.toUpperCase()) +
        " · " + (item.frequency_hz === null ? t("Unknown ({0})", item.frequency_raw) : value(item.frequency_hz) + " Hz");
    };
    return table([t("Output"), t("High-pass"), t("Low-pass")], ordered(data.outputs, outputs).map((row) =>
      [row.channel, pass(row.hp), pass(row.lp)]));
  }
  if (topic === "peq") {
    if (!outputs.includes(output)) throw invalid();
    const data = await structured("peq-json?channel=" + output);
    if (data.channel !== output) throw invalid();
    const block = element("div");
    block.append(element("p", "", output + " · " + t("Global bypass") + " · " + onOff(data.global_bypass)),
      table([t("Band"), t("Filter type"), t("Frequency (Hz)"), "Q", t("Gain (dB)"), "Bypass"],
        ordered(data.bands, [1, 2, 3, 4, 5, 6, 7], "band").map((b) => [b.band,
          b.type === "unknown" ? t("Unknown ({0})", b.type_raw) : t(b.type), value(b.frequency_hz), value(b.q), value(b.gain_db), onOff(b.bypass)])));
    return block;
  }
  if (topic === "dynamics") {
    const gates = await structured("gates-json"), compressors = await structured("output-compressors-json");
    const block = element("div");
    const cols = [t("Threshold (dB)"), t("Attack (ms)"), t("Release (ms)")];
    const timing = (r) => [value(r.threshold_db), value(r.attack_ms), value(r.release_ms)];
    block.append(table([t("Gate"), ...cols, t("Hold (ms)"), "Bypass"], ordered(gates.inputs, inputs).map((r) =>
      [r.channel, ...timing(r), value(r.hold_ms), onOff(r.bypass)])),
      table([t("Output compressor"), ...cols, t("Ratio"), t("Knee (dB)"), "Bypass"], ordered(compressors.outputs, outputs).map((r) =>
        [r.channel, ...timing(r), r.ratio_label === "Limit" ? t("Limit") : !r.ratio_label || r.ratio_label === "unknown" ? unknown() : r.ratio_label, value(r.knee_db), onOff(r.bypass)])));
    return block;
  }
  if (topic === "tone") {
    const data = checkedTestTone(await structured("test-tone"));
    return table([t("Active source"), t("Stored sine frequency")], [testToneValues(data)]);
  }
  if (topic === "links") {
    const data = await structured("mini-links-json");
    return table([t("Channel"), t("Group owner"), t("Group members")], ids.map((id) => {
      const bank = id.startsWith("In") ? data.inputs : data.outputs;
      const group = bank?.groups?.find((members) => members.includes(id));
      return [id, group?.length === 1 ? t("Independent") : group?.[0] ?? unknown(), group?.join(" · ") ?? unknown()];
    }));
  }
  if (topic !== "presets") throw invalid();
  return miniPresets(structured, change, live);
}

export function createMiniSettings(read, simulateChange, writePreset) {
  const panel = document.querySelector("#mini-settings");
  const open = document.querySelector("#mini-open"), close = document.querySelector("#mini-close");
  const topic = document.querySelector("#mini-topic"), output = document.querySelector("#mini-output");
  const picker = document.querySelector("#mini-output-picker"), refresh = document.querySelector("#read-mini-settings");
  const result = document.querySelector("#mini-feedback"), details = document.querySelector("#mini-values");
  let identity, displayed, revision = 0;
  let previousRead = Promise.resolve();
  const modelPicker = document.getElementById("mini-sim-model");
  if (simulateChange) {
    document.querySelector(".brand .preview").textContent = t("Mini simulator");
    document.getElementById("mini-title").textContent = t("Mini simulator settings");
    modelPicker.parentElement.hidden = false;
    modelPicker.addEventListener("change", () => location.assign(languageLink("../" + modelPicker.value + "/")));
    topic.value = "presets";
  }
  function enqueue(task) {
    const current = previousRead.then(task);
    previousRead = current.catch(() => {});
    return current;
  }
  async function reload() {
    if (!identity) return;
    const token = ++revision;
    const selected = { topic:topic.value, output:output.value, firmware:identity };
    const samePresetView = selected.topic === "presets" && displayed?.topic === "presets" &&
      displayed.firmware === selected.firmware;
    const draft = samePresetView ? currentMiniPresetDraft(details) : null;
    if (!samePresetView) {
      displayed = undefined;
      details.replaceChildren();
    }
    refresh.disabled = details.disabled = true;
    picker.hidden = selected.topic !== "peq";
    result.textContent = simulateChange ? t("Reading from the simulator…") : t("Reading from the DSP…");
    try {
      const canChange = () => displayed === selected && !details.disabled && panel.open;
      const checkedWrite = simulateChange ?? (selected.topic === "presets" && writePreset &&
        await enqueue(() => read("capabilities")).then(caps =>
          caps?.firmware === selected.firmware && caps.preset_write === true, () => false) ? writePreset : undefined);
      const change = checkedWrite && (async (op, body, readback) => {
        if (!canChange()) throw invalid();
        refresh.disabled = true;
        try {
          return await enqueue(async () => {
            if (!canChange()) throw invalid();
            await checkedWrite(op, body);
            return readback();
          });
        } finally {
          if (canChange()) refresh.disabled = false;
        }
      });
      const view = await enqueue(() => miniSettings(selected.topic, selected.output, selected.firmware, op => {
        if (token !== revision && displayed !== selected) throw invalid();
        return read(op);
      }, change, Boolean(checkedWrite && !simulateChange)));
      if (token !== revision) return;
      if (draft) restoreMiniPresetDraft(view, draft);
      displayed = selected;
      details.replaceChildren(view);
      result.textContent = "";
    } catch (error) {
      if (token === revision) result.textContent = error.message;
    } finally {
      if (token === revision) refresh.disabled = details.disabled = false;
    }
  }
  open.addEventListener("click", () => {
    if (!identity) return;
    showWorkspaceDialog(panel, { fullscreen: true });
    void reload();
  });
  close.addEventListener("click", () => panel.close());
  panel.addEventListener("close", () => {
    if (panel.open) return;
    revision++;
    displayed = undefined;
    refresh.disabled = details.disabled = false;
    if (identity) open.focus();
  });
  refresh.addEventListener("click", reload);
  topic.addEventListener("change", reload);
  output.addEventListener("change", reload);
  return (next) => {
    if (identity === next) return;
    revision++;
    displayed = undefined;
    identity = next;
    if (simulateChange && identity) modelPicker.value = identity === "4x4MINIPRO V010" ? "mini-pro" : "mini";
    open.hidden = !identity;
    if (panel.open) panel.close();
    details.replaceChildren();
    result.textContent = "";
    refresh.disabled = !identity;
  };
}
