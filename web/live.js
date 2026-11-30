import { miniPresets } from "./mini-presets.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";
import { createMiniSettings } from "./mini-settings.js";
import { initLanguage, locale, t } from "./i18n.js";
import { createMeterIndicators } from "./meter-indicators.js";
import { createLevelLeds, displayedMeterLevel } from "./level-leds.js";
import { checkedTestTone, dsp408ToneFirmware, dsp408V0104, dsp408V0104P, testToneValues } from "./test-tone.js";

initLanguage();

const inputIds = ["InA", "InB", "InC", "InD"];
const outputIds = ["Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];
const miniFirmware = new Set(["4x4MINI V010", "4x4MINIPRO V010"]);
const compactOutputCounts = new Map([
  ["DSP204 V0104", 4], ["DSP204 V0104P", 4],
  ["DSP206 V0104", 6], ["DSP206 V0104P", 6],
]);
const channelLinkFirmware = new Set([
  dsp408V0104, dsp408V0104P, "FIR408 V0113P", "FIR408 V0115P", ...compactOutputCounts.keys(),
]);
const minimumLevel = -60;
const maximumLevel = 40;
const levelFormat = new Intl.NumberFormat(locale, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});
const timeFormat = new Intl.DateTimeFormat(locale, {
  dateStyle: "medium",
  timeStyle: "medium",
});
const channelTemplate = document.querySelector("#channel-template");
const readButton = document.querySelector("#read-meters");
const feedback = document.querySelector("#meter-feedback");
const firmware = document.querySelector("#firmware");
const lastReading = document.querySelector("#last-reading");
const cards = new Map();
const ledContainer = document.getElementById("level-leds");
const inputs = document.querySelector("#inputs");
const outputs = document.querySelector("#outputs");
const inputIndicators = document.querySelector("#input-indicators");
const inputSignal = document.querySelector("#input-signal");
const inputClip = document.querySelector("#input-clip");
const crossoverPanel = document.querySelector("#compact-crossovers");
const crossoverButton = document.querySelector("#read-crossovers");
const crossoverFeedback = document.querySelector("#crossover-feedback");
const crossoverTable = document.querySelector("#compact-crossover-table");
const cutoffFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
const linksPanel = document.querySelector("#live-links");
const linksButton = document.querySelector("#read-links");
const linksFeedback = document.querySelector("#links-feedback");
const linksTable = document.querySelector("#live-link-table");
const dynamicsPanel = document.querySelector("#live-dynamics");
const dynamicsButton = document.querySelector("#read-dynamics");
const dynamicsFeedback = document.querySelector("#dynamics-feedback");
const dynamicsTables = document.querySelector("#dynamics-tables");
const testTonePanel = document.querySelector("#live-test-tone");
const testToneButton = document.querySelector("#read-test-tone");
const testToneFeedback = document.querySelector("#test-tone-feedback");
const testToneReadings = document.querySelector("#test-tone-values");
const testToneSource = document.querySelector("#test-tone-source");
const testToneSine = document.querySelector("#test-tone-sine");
const dynamicsTiming = [["attack_ms", "Attack (ms)"], ["release_ms", "Release (ms)"]];
const dynamicsThreshold = ["threshold_db", "Threshold (dB)"];
const outputDynamicsFields = [dynamicsThreshold, ["ratio", "Ratio index"], ...dynamicsTiming, ["knee_db", "Knee (dB)"]];
const dynamicsGroups = [
  ["gates-json", "inputs", "Gate", [dynamicsThreshold, ...dynamicsTiming, ["hold_ms", "Hold (ms)"]]],
  ["output-compressors-json", "outputs", "Output compressor", outputDynamicsFields],
  ["limiters-json", "outputs", "Limiter", outputDynamicsFields],
];
const thresholdFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
let settingsFirmware;
let settingsRevision = 0;
let levelLeds;
const simulateChange = document.body.dataset.miniSimulation === "true" ? async (op, body) => {
  const result = await readJson("./simulation/" + op, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (result?.ok !== true) throw new Error(t("The response did not confirm the preset command"));
} : undefined;
async function writePreset(operation, body) {
  const result = await readJson("./cgi-bin/dsp/v1/preset-" + operation, {
    method: "POST", headers: { "X-HTTP-Method-Override": "POST" }, body: new URLSearchParams(body),
    credentials: "same-origin",
  });
  if (result?.ok !== true) throw new Error(t("The response did not confirm the preset command"));
}

const usbPresetView = document.body.dataset.usbPresets === "true";
const showMiniSettings = createMiniSettings(readSettings, simulateChange, usbPresetView ? undefined : writePreset);
const presets = document.getElementById("live-presets");
const openPresets = document.getElementById("live-presets-open");
const refreshPresets = document.getElementById("live-presets-refresh");
const presetContent = document.getElementById("live-presets-content");
const presetFeedback = document.getElementById("live-presets-feedback");
let usbPresetIdentity, usbPresetCapabilities;
let usbPresetGeneration = 0;
let presetViewVersion = 0;
let presetOperation = Promise.resolve();

function withPresetSession(operation) {
  const task = presetOperation.then(operation);
  presetOperation = task.catch(() => {});
  return task;
}

function showUsbPresets(identity) {
  if (!usbPresetView || usbPresetIdentity === identity) return;
  usbPresetIdentity = identity;
  usbPresetCapabilities = undefined;
  openPresets.hidden = true;
  presets.close();
  const generation = ++usbPresetGeneration;
  void withPresetSession(() => readSettings("capabilities")).then(caps => {
    if (generation !== usbPresetGeneration || caps?.firmware !== identity || caps.transport !== "usb") return;
    const count = caps.preset_slots?.filter(slot => /^U[0-9]{2}$/.test(slot)).length;
    if (![19, 20, 30].includes(count)) return;
    usbPresetCapabilities = { count, writable: caps.preset_write === true };
    openPresets.hidden = false;
  }).catch(() => {
    if (generation === usbPresetGeneration) usbPresetIdentity = undefined;
  });
}

async function reloadUsbPresets() {
  const caps = usbPresetCapabilities;
  if (!caps) return;
  const version = ++presetViewVersion;
  const current = () => version === presetViewVersion && presets.open;
  const read = async op => {
    const data = await readSettings(op);
    if (!current() || data?.firmware !== usbPresetIdentity) throw new Error(t("DSP firmware does not match the last device status reading"));
    return data;
  };
  const change = caps.writable ? (op, body, readback) => withPresetSession(async () => {
    if (!current()) throw new Error(t("Preset settings changed. Read settings again."));
    refreshPresets.disabled = true;
    try {
      await writePreset(op, body);
      return await readback();
    } finally {
      if (current()) refreshPresets.disabled = false;
    }
  }) : undefined;
  refreshPresets.disabled = presetContent.disabled = true;
  presetFeedback.textContent = t("Loading presets…");
  try {
    const view = await withPresetSession(() => miniPresets(read, change, true, caps.count));
    if (current()) {
      presetContent.replaceChildren(view);
      presetFeedback.textContent = "";
    }
  } catch (error) {
    if (current()) {
      presetContent.replaceChildren();
      presetFeedback.textContent = error.message;
    }
  } finally {
    if (current()) refreshPresets.disabled = presetContent.disabled = false;
  }
}

openPresets.addEventListener("click", () => {
  showWorkspaceDialog(presets, { fullscreen: true });
  void reloadUsbPresets();
});
refreshPresets.addEventListener("click", reloadUsbPresets);
document.getElementById("live-presets-close").addEventListener("click", () => presets.close());
presets.addEventListener("close", () => {
  if (!presets.open) {
    ++presetViewVersion;
    presetContent.replaceChildren();
  }
});

function createChannels(ids, container) {
  for (const id of ids) {
    const article = channelTemplate.content.firstElementChild.cloneNode(true);
    const name = article.querySelector(".channel-name");
    article.dataset.channel = id;
    name.textContent = id;
    name.id = `channel-${id}`;
    article.setAttribute("aria-labelledby", name.id);
    cards.set(id, {
      level: article.querySelector(".level"),
      meter: article.querySelector(".meter"),
      showIndicators: createMeterIndicators(article.querySelector(".indicators")),
    });
    container.append(article);
  }
}

function configureChannels(physicalInputs, physicalOutputs) {
  const physicalChannels = [...physicalInputs, ...physicalOutputs];
  if (cards.size === physicalChannels.length && physicalChannels.every((id) => cards.has(id))) return;
  levelLeds?.setCurrent(false);
  cards.clear();
  inputs.replaceChildren();
  outputs.replaceChildren();
  ledContainer.replaceChildren();
  createChannels(physicalInputs, inputs);
  createChannels(physicalOutputs, outputs);
  levelLeds = createLevelLeds(ledContainer, physicalInputs, physicalOutputs);
}

function renderMeter(card, channel) {
  const level = displayedMeterLevel(channel);
  const editorScale = channel.editor_level_db !== undefined;
  const boundedLevel = level === null ? minimumLevel : Math.min(maximumLevel, Math.max(minimumLevel, level));
  const percentage = 100 * (boundedLevel - minimumLevel) / (maximumLevel - minimumLevel);
  if (level === null) {
    card.level.textContent = t("Unavailable");
  } else {
    card.level.textContent = !editorScale && level <= minimumLevel
      ? "≤ −60 dB"
      : `${levelFormat.format(level).replace("-", "−")} dB`;
  }
  card.level.title = editorScale ? t("Firmware meter scale") : "";
  card.meter.style.setProperty("--level", `${percentage}%`);
  card.showIndicators(channel);
  levelLeds.update(channel.id, level, channel.clip);
}

function setFeedback(state, message) {
  const overview = document.getElementById("view-overview");
  if (state === "online") overview.removeAttribute("data-meters-stale");
  if (state === "error" && lastReading.dateTime) overview.setAttribute("data-meters-stale", "");
  feedback.dataset.state = state;
  feedback.textContent = message;
}

function isIndicator(value) {
  return value === null || typeof value === "boolean";
}

function formatIndicator(value) {
  return value === null ? t("Unknown") : value ? t("On") : t("Off");
}

function renderSample(sample, recordedAt, fresh) {
  const date = new Date(recordedAt);
  const compactOutputs = compactOutputCounts.get(sample?.firmware);
  const mini = miniFirmware.has(sample?.firmware);
  const physicalInputs = compactOutputs ? inputIds.slice(0, 2) : inputIds;
  const physicalOutputs = outputIds.slice(0, mini ? 4 : compactOutputs ?? outputIds.length);
  const physicalChannels = [...physicalInputs, ...physicalOutputs];
  if (typeof recordedAt !== "string" || !Number.isFinite(date.getTime())
      || typeof sample?.firmware !== "string" || !sample.firmware.trim()
      || !Array.isArray(sample.channels) || sample.channels.length !== physicalChannels.length
      || (mini && (!isIndicator(sample.input_signal) || !isIndicator(sample.input_clip)))) {
    throw new Error(t("The meter reading is incomplete."));
  }
  const channels = new Map(sample.channels.map((channel) => [channel?.id, channel]));
  for (const id of physicalChannels) {
    const channel = channels.get(id);
    const editor = channel?.editor_level_db;
    if (!channel || (channel.level_db !== null && !Number.isFinite(channel.level_db))
        || (editor !== undefined && editor !== null && !Number.isFinite(editor))
        || !isIndicator(channel.clip) || !isIndicator(channel.limiter_active)
        || (channel.output_dynamics !== undefined && !isIndicator(channel.output_dynamics?.overview_indicator))) {
      throw new Error(t("Invalid meter reading for {0}.", id));
    }
  }

  configureChannels(physicalInputs, physicalOutputs);
  levelLeds.setFirmware(sample.firmware);
  if (fresh) levelLeds.rememberClips(channels, date);
  for (const [id, card] of cards) {
    renderMeter(card, channels.get(id));
  }
  showMiniSettings(mini ? sample.firmware : undefined);
  showUsbPresets(sample.firmware);
  inputIndicators.hidden = !mini;
  if (mini) {
    inputSignal.textContent = formatIndicator(sample.input_signal);
    inputClip.textContent = formatIndicator(sample.input_clip);
  }
  const identity = compactOutputs || dsp408ToneFirmware(sample.firmware) || channelLinkFirmware.has(sample.firmware)
    ? sample.firmware : undefined;
  if (identity !== settingsFirmware) {
    settingsRevision++;
    crossoverTable.hidden = true;
    crossoverFeedback.textContent = "";
    linksTable.hidden = true;
    linksFeedback.textContent = "";
    dynamicsTables.hidden = true;
    dynamicsFeedback.textContent = "";
    testToneReadings.hidden = true;
    testToneFeedback.textContent = "";
    settingsFirmware = identity;
  }
  crossoverPanel.hidden = !compactOutputs && identity !== dsp408V0104 && identity !== dsp408V0104P;
  linksPanel.hidden = !channelLinkFirmware.has(identity);
  dynamicsPanel.hidden = identity !== dsp408V0104P;
  testTonePanel.hidden = !dsp408ToneFirmware(identity);
  firmware.textContent = `Firmware ${sample.firmware}`;
  lastReading.dateTime = recordedAt;
  lastReading.textContent = timeFormat.format(date);
}

async function readJson(url, options) {
  let response;
  try {
    response = await fetch(url, { cache: "no-store", redirect: "error", ...options });
  } catch (error) {
    if (error instanceof TypeError) throw new Error(t("Could not reach the router"));
    throw error;
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? t(data.error) : `HTTP ${response.status}`);
  }
  return data;
}

function readSettings(operation) {
  return readJson(`./cgi-bin/dsp/v1/${operation}`, {
    method: "GET",
    headers: { "X-HTTP-Method-Override": "GET" },
  });
}

function checkSettingsFirmware(data, identity) {
  if (data?.firmware !== identity) {
    throw new Error(t("DSP firmware does not match the last device status reading"));
  }
}

function tableRow(id, values) {
  const row = document.createElement("tr");
  const heading = document.createElement("th");
  heading.scope = "row";
  heading.textContent = id;
  row.append(heading);
  for (const value of values) {
    const cell = document.createElement("td");
    cell.textContent = value;
    row.append(cell);
  }
  return row;
}

function crossoverRows(data, identity) {
  checkSettingsFirmware(data, identity);
  const filterText = (filter, id) => {
    const mode = filter?.mode;
    if (!Number.isFinite(filter?.frequency_hz) || filter.frequency_hz <= 0 ||
        !/^(bypass|bw(?:6|12|18|24|30|36|42|48)|bs(?:6|12|18|24|30|36|42|48)|lr(?:12|24|36|48))$/.test(mode)) {
      throw new Error(t("Invalid crossover settings for {0}", id));
    }
    const label = mode === "bypass" ? t("Bypass") : mode.toUpperCase();
    return `${cutoffFormat.format(filter.frequency_hz)} Hz · ${label}`;
  };
  const rows = [];
  const compactOutputs = compactOutputCounts.get(identity);
  for (const [group, ids] of [[data.inputs, compactOutputs ? inputIds.slice(0, 2) : inputIds],
                              [data.outputs, outputIds.slice(0, compactOutputs ?? outputIds.length)]]) {
    for (const [index, id] of ids.entries()) {
      const channel = group?.[index];
      if (!Array.isArray(group) || group.length !== ids.length || channel?.channel !== id) {
        throw new Error(t("Missing crossover settings for {0}", id));
      }
      rows.push(tableRow(id, [filterText(channel.hp, id), filterText(channel.lp, id)]));
    }
  }
  return rows;
}

crossoverButton.addEventListener("click", async () => {
  const identity = settingsFirmware;
  if (crossoverPanel.hidden || crossoverButton.disabled) return;
  const revision = settingsRevision;
  crossoverButton.disabled = true;
  crossoverFeedback.textContent = t("Reading crossovers…");
  try {
    const data = await readSettings("crossovers-json");
    if (revision !== settingsRevision) return;
    crossoverTable.tBodies[0].replaceChildren(...crossoverRows(data, identity));
    crossoverTable.hidden = false;
    crossoverFeedback.textContent = "";
  } catch (error) {
    if (revision !== settingsRevision) return;
    crossoverTable.hidden = true;
    crossoverFeedback.textContent = error.message;
  } finally {
    crossoverButton.disabled = false;
  }
});

function linkBankRows(bank, ids) {
  const complete = Array.isArray(bank) && bank.length === ids.length && ids.every((id, index) => bank[index]?.channel === id);
  const consistent = complete && bank.every(({ channel, state, owner, members }) => {
    if (!Array.isArray(members)) return false;
    if (state === "unknown") return bank.every((row) => row.state === "unknown") && owner === null && members.length === 0;
    if (state === "independent") return owner === null && members.length === 0;
    if (state !== "linked" || members.length < 2 || owner !== members[0] || !members.includes(channel)) return false;
    const group = bank.filter((row) => row.state === "linked" && row.owner === owner);
    return group.length === members.length && group.every((row, index) => row.channel === members[index]);
  });
  if (!consistent) return ids.map((id) => tableRow(id, [t("Unknown"), "—", "—"]));
  const labels = { unknown: t("Unknown"), independent: t("Independent"), linked: t("Linked") };
  return bank.map(({ channel, state, owner, members }) =>
    tableRow(channel, [labels[state], owner ?? "—", members.length ? members.join(", ") : "—"]));
}

linksButton.addEventListener("click", async () => {
  const identity = settingsFirmware;
  if (!channelLinkFirmware.has(identity) || linksButton.disabled) return;
  const revision = settingsRevision;
  linksButton.disabled = true;
  linksTable.hidden = true;
  linksFeedback.textContent = t("Reading channel links…");
  try {
    const data = await readSettings("links-json");
    if (revision !== settingsRevision) return;
    checkSettingsFirmware(data, identity);
    const compactOutputs = compactOutputCounts.get(identity);
    const inputs = compactOutputs ? inputIds.slice(0, 2) : inputIds;
    const outputs = outputIds.slice(0, compactOutputs ?? outputIds.length);
    linksTable.tBodies[0].replaceChildren(...linkBankRows(data.inputs, inputs), ...linkBankRows(data.outputs, outputs));
    linksTable.hidden = false;
    linksFeedback.textContent = "";
  } catch (error) {
    if (revision === settingsRevision) linksFeedback.textContent = error.message;
  } finally {
    linksButton.disabled = false;
  }
});

function dynamicsTable(data, group, title, fields) {
  checkSettingsFirmware(data, dsp408V0104P);
  const ids = group === "inputs" ? inputIds : outputIds;
  const channels = data[group];
  const caption = t(title);
  const table = document.createElement("table");
  table.createCaption().textContent = caption;
  const header = table.createTHead().insertRow();
  for (const label of ["Channel", ...fields.map(([, label]) => label)]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = t(label);
    header.append(cell);
  }
  const body = table.createTBody();
  for (const [index, id] of ids.entries()) {
    const channel = channels?.[index];
    if (!Array.isArray(channels) || channels.length !== ids.length || channel?.channel !== id) {
      throw new Error(t("Missing {0} settings for {1}", caption, id));
    }
    const values = fields.map(([key]) => {
      const value = channel[key];
      const threshold = key === "threshold_db";
      if (threshold ? !Number.isFinite(value) : !Number.isInteger(value)) {
        throw new Error(t("Invalid {0} settings for {1}", caption, id));
      }
      return threshold ? thresholdFormat.format(value) : String(value);
    });
    body.append(tableRow(id, values));
  }
  return table;
}

dynamicsButton.addEventListener("click", async () => {
  if (settingsFirmware !== dsp408V0104P || dynamicsButton.disabled) return;
  const revision = settingsRevision;
  dynamicsButton.disabled = true;
  dynamicsFeedback.textContent = t("Reading dynamics…");
  try {
    const tables = [];
    for (const [operation, group, title, fields] of dynamicsGroups) {
      const data = await readSettings(operation);
      if (revision !== settingsRevision) return;
      tables.push(dynamicsTable(data, group, title, fields));
    }
    dynamicsTables.replaceChildren(...tables);
    dynamicsTables.hidden = false;
    dynamicsFeedback.textContent = "";
  } catch (error) {
    if (revision !== settingsRevision) return;
    dynamicsTables.hidden = true;
    dynamicsFeedback.textContent = error.message;
  } finally {
    dynamicsButton.disabled = false;
  }
});

testToneButton.addEventListener("click", async () => {
  const identity = settingsFirmware;
  if (!dsp408ToneFirmware(identity) || testToneButton.disabled) return;
  const revision = settingsRevision;
  testToneButton.disabled = true;
  testToneReadings.hidden = true;
  testToneFeedback.textContent = t("Reading from the DSP…");
  try {
    const data = await readSettings("test-tone");
    if (revision !== settingsRevision) return;
    checkSettingsFirmware(data, identity);
    const [source, sine] = testToneValues(checkedTestTone(data));
    testToneSource.textContent = source;
    testToneSine.textContent = sine;
    testToneReadings.hidden = false;
    testToneFeedback.textContent = "";
  } catch (error) {
    if (revision === settingsRevision) testToneFeedback.textContent = error.message;
  } finally {
    testToneButton.disabled = false;
  }
});

readButton.addEventListener("click", async () => {
  if (readButton.disabled) return;
  readButton.disabled = true;
  levelLeds.setCurrent(false);
  setFeedback("loading", t("Reading levels …"));
  try {
    const sample = await readJson("./cgi-bin/dsp/v1/meters", {
      method: "GET",
      headers: { "X-HTTP-Method-Override": "GET" },
    });
    renderSample(sample, new Date().toISOString(), true);
    if (!document.hidden) levelLeds.setCurrent(true, 2000);
    setFeedback("online", t("Levels updated"));
  } catch (error) {
    setFeedback("error", t("DSP request failed · {0}", error.message));
  } finally {
    readButton.disabled = false;
  }
});

async function loadInitialSample() {
  try {
    const sample = await readJson("./initial-meters.json");
    renderSample(sample, sample?.recorded_at, false);
    setFeedback("online", t("Saved meter reading"));
  } catch (error) {
    setFeedback("error", t("Could not load saved meter reading · {0}", error.message));
  } finally {
    readButton.disabled = false;
  }
}

configureChannels(inputIds, outputIds);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) levelLeds.setCurrent(false);
});
void loadInitialSample();
