import { showWorkspaceDialog } from "./workspace-fullscreen.js";
import { locale, t } from "./i18n.js";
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

export async function miniSettings(topic, output, firmware, read) {
  async function structured(op) {
    const data = await read(op);
    if (data?.firmware !== firmware) throw invalid();
    return data;
  }
  async function textRows(op, pattern) {
    const lines = (await read(op))?.text?.split("\n");
    if (lines?.shift() !== "DSP: " + firmware || lines.pop() !== "" || lines.length !== ids.length) throw invalid();
    return lines.map((line, index) => {
      const parsed = pattern.exec(line);
      if (parsed?.[1] !== ids[index]) throw invalid();
      return parsed.slice(2);
    });
  }

  if (topic === "channels") {
    const scalars = await textRows("channels", /^(\S+)\s+Gain\s+([-\d.]+) dB\s+Delay (n\/a|[\d.]+ ms)\s+Phase (normal|inverted)\s+Mute (on|off)$/);
    const names = await textRows("names", /^(\S+) Name (.*)$/);
    return table([t("Channel"), t("Channel name"), t("Gain (dB)"), t("Delay (ms)"), t("Polarity"), t("Mute")],
      scalars.map(([gain, delay, phase, mute], i) => [ids[i], names[i][0], value(Number(gain)),
        delay === "n/a" ? "—" : value(parseFloat(delay)), phase === "normal" ? "0°" : "180°", onOff(mute === "on")]));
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
        [r.channel, ...timing(r), r.ratio_label === "Limit" ? t("Limit") : r.ratio_label ?? unknown(), value(r.knee_db), onOff(r.bypass)])));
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
  const active = await structured("active-preset-slot");
  const data = await structured("presets-json");
  if (!/^(F00|U(0[1-9]|[12][0-9]|30))$/.test(active.slot) || typeof data.active_name !== "string") throw invalid();
  const block = element("div");
  const slots = Array.from({length: 30}, (_, i) => "U" + String(i + 1).padStart(2, "0"));
  block.append(element("p", "", t("Active slot {0} · Configuration name {1}", active.slot, data.active_name || "—")),
    table([t("Preset"), t("Stored name"), t("Available")], ordered(data.slots, slots, "slot").map((r) =>
      [r.slot, r.name, onOff(r.available)])));
  return block;
}

export function createMiniSettings(read) {
  const panel = document.querySelector("#mini-settings");
  const open = document.querySelector("#mini-open"), close = document.querySelector("#mini-close");
  const topic = document.querySelector("#mini-topic"), output = document.querySelector("#mini-output");
  const picker = document.querySelector("#mini-output-picker"), refresh = document.querySelector("#read-mini-settings");
  const result = document.querySelector("#mini-feedback"), details = document.querySelector("#mini-values");
  let identity, revision = 0;
  let previousRead = Promise.resolve();
  async function reload() {
    if (!identity) return;
    const token = ++revision;
    refresh.disabled = true;
    picker.hidden = topic.value !== "peq";
    details.replaceChildren();
    result.textContent = t("Reading from the DSP…");
    try {
      const selectedTopic = topic.value, selectedOutput = output.value, selectedFirmware = identity;
      const currentRead = previousRead.then(() => miniSettings(selectedTopic, selectedOutput, selectedFirmware, (op) => {
        if (token !== revision) throw invalid();
        return read(op);
      }));
      // Finish the outstanding USB transfer before starting the newly selected view.
      previousRead = currentRead.catch(() => {});
      const view = await currentRead;
      if (token !== revision) return;
      details.append(view);
      result.textContent = "";
    } catch (error) {
      if (token === revision) result.textContent = error.message;
    } finally {
      if (token === revision) refresh.disabled = false;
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
    refresh.disabled = false;
    if (identity) open.focus();
  });
  refresh.addEventListener("click", reload);
  topic.addEventListener("change", reload);
  output.addEventListener("change", reload);
  return (next) => {
    if (identity === next) return;
    revision++;
    identity = next;
    open.hidden = !identity;
    if (panel.open) panel.close();
    details.replaceChildren();
    result.textContent = "";
    refresh.disabled = !identity;
  };
}
