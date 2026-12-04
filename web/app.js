import { initLanguage, languageLink, locale, t } from "./i18n.js";
import { matchesFrequencyReadback } from "./filter-frequency.js";
import { createMeterIndicators } from "./meter-indicators.js";
import { createLevelLeds, displayedMeterLevel } from "./level-leds.js";
import { mountSurfaceShortcuts } from "./surface-shortcuts.js";
import { createChannelTab } from "./workspace-navigation.js";
import { mountSettings } from "./settings.js";
import { addGainPrecision, configureGainSlider, gainAtPosition, gainPosition, gainRange, submitOnChange } from "./settings-fields.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

async function openOfflineFirPainter() {
  const { openFirPainter } = await import("./fir-painter.js");
  openFirPainter({});
}
document.querySelector("#open-offline-fir")?.addEventListener("click", openOfflineFirPainter);
if (location.hash === "#fir-painter") void openOfflineFirPainter();

const endpoint = "./cgi-bin/dsp/v1";

function operationUrl(operation, params) {
  const path = `${endpoint}/${operation}`;
  return params ? `${path}?${new URLSearchParams(params)}` : path;
}
const intervalMs = 1000;
const requestTimeoutMs = 15000;
const liveMeterIntervalMs = 650;
const liveMeterTimeoutMs = 3500;
const cachedStatusIntervalMs = 2000;
const minimumLevel = -60;
const maximumLevel = 40;
const hosted = document.body.dataset.consoleHost === "true" || (!document.body.hasAttribute("data-live-console") && !document.body.hasAttribute("data-preview") && new URLSearchParams(location.search).get("host") === "desktop");
const hostModule = hosted ? await import("./console-host.js") : undefined;
const host = hosted ? await hostModule.openConsoleHost() : undefined;
const inputIds = hosted ? (host.state.connected ? host.state.inputs : []) : ["InA", "InB", "InC", "InD"];
const outputIds = hosted ? (host.state.connected ? host.state.outputs : []) : ["Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];
const meterFormat = new Intl.NumberFormat(locale, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  signDisplay: "exceptZero",
});
const phases = new Map([["normal", "0°"], ["inverted", "180°"]]);
const readbackKeys = new Map([
  ["gain", "gain_db"], ["mute", "muted"], ["delay", "delay_ms"], ["phase", "phase"], ["name", "name"],
]);
const delayFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
const readingFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
const template = document.querySelector("#channel-template");
const previewMode = document.body.dataset.preview === "true";
const liveConsole = document.body.dataset.liveConsole === "true";
const liveMetering = liveConsole && document.body.dataset.liveMetering === "true";
const configuredEditPort = document.body.dataset.liveEditPort ?? "";
const liveEditPort = /^[0-9]{1,5}$/.test(configuredEditPort) ? Number(configuredEditPort) : 0;
const validEditPort = liveEditPort > 0 && liveEditPort <= 65535;
const liveWrites = liveConsole && validEditPort && location.protocol === "https:" &&
  Number(location.port || "443") === liveEditPort;
const connection = document.querySelector("#connection");
const firmware = document.querySelector("#firmware");
const activeDeviceTrigger = document.querySelector("#active-device-trigger");
const preset = document.querySelector("#preset");
const liveReading = document.querySelector("#live-reading");
const liveMeterReading = document.querySelector("#live-meter-reading");
const liveMeterStatus = document.querySelector("#live-meter-status");
const channelTabs = new Map([...inputIds, ...outputIds].map(id => [id, createChannelTab(id)]));
const levelLeds = createLevelLeds(document.querySelector("#level-leds"), inputIds, outputIds, current => {
  for (const row of channelTabs.values()) row.setCurrent(current);
});

const cards = new Map();
let currentChannels = new Map();
let liveStatusReady = Promise.resolve();
let capabilities;
let statusValid = false;
let deviceFirmware;
let writing = false;
let activeView = "overview";
let settingsTask;
let overviewWrite;
let requestTail;
let readInFlight;
let pollTimer;
let lastFeedback;
let liveMeterTimer;
let liveMeterInFlight = false;
let liveMeterRevision = 0;
let liveMeterFailures = 0;
let cachedReadInFlight;
let cachedReadingKey;
let cachedRecordedAt;
let cachedSettingsVersion;
let replacedAfter;
let pageIsAway = false;
let linkEditorOnly = false;
let syncSettings = () => {};
let assistantFaders;
let faderProfiles;
let surfaceMeters = new Map();
let surfaceMeterRevision;
const surfaceDisplayListeners = new Set();

function notifySurfaceDisplays() {
  for (const listener of surfaceDisplayListeners) listener();
}

function getFaderProfiles() {
  return faderProfiles ??= import("./assistant-faders.js")
    .then(({ createFaderProfileStore }) => createFaderProfileStore());
}

function formatDb(value) {
  return Number.isFinite(value) ? `${meterFormat.format(value)} dB` : "— dB";
}

function createChannel(id, container) {
  const article = template.content.firstElementChild.cloneNode(true);
  const get = (selector) => article.querySelector(selector);
  const card = {
    id,
    name: get(".channel-name button"),
    nameText: get(".name-text"),
    channelId: get(".channel-id"),
    level: get(".level"),
    meter: get(".meter"),
    showIndicators: createMeterIndicators(get(".indicators"), liveMetering || !liveConsole ? 2000 : 0,
      (clip) => levelLeds.update(id, card.levelDb, clip)),
    gainNow: get(".gain-now"),
    disclosure: get(".strip-disclosure"),
    details: get(".strip-details"),
    form: get(".gain-form"),
    gainAccess: get(".gain-access"),
    slider: get("input"),
    gainDraft: get(".gain-draft"),
    muteRow: get(".mute-row"),
    muteState: get(".mute-state"),
    mute: get(".mute"),
    phase: get(".phase"),
    delay: get(".delay"),
    feedback: get(".feedback"),
  };

  article.dataset.channel = id;
  card.nameText.textContent = id;
  card.name.setAttribute("aria-label", t("Open settings for {0}", id));
  get(".channel-name").id = `channel-${id}`;
  article.setAttribute("aria-labelledby", `channel-${id}`);
  if (previewMode) get(".meter-label").textContent = t("Test level");
  card.channelId.textContent = id;
  card.details.id = `strip-details-${id}`;
  card.disclosure.setAttribute("aria-controls", card.details.id);
  card.disclosure.setAttribute("aria-label", t("Gain and details for {0}", id));
  card.disclosure.addEventListener("click", () => {
    card.details.hidden = !card.details.hidden;
    card.disclosure.setAttribute("aria-expanded", String(!card.details.hidden));
  });
  configureGainSlider(card.slider);
  card.slider.setAttribute("aria-label", t("Target gain for {0}", id));
  card.precision = addGainPrecision(card.form, card.slider, t("Target gain for {0}", id));
  card.mute.setAttribute("aria-label", t("Mute {0}", id));

  card.slider.addEventListener("input", () => {
    const target = gainAtPosition(card.slider.valueAsNumber);
    if (host && card.draft === undefined) card.draftVersion = cachedSettingsVersion;
    card.draft = target === card.gain ? undefined : target;
    renderControls(card);
  });
  card.form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!card.slider.disabled && Number.isFinite(card.draft) && card.draft !== card.gain) {
      void writeChange(card, "gain", String(card.draft));
    }
  });
  submitOnChange(card.form, card.form);
  card.mute.addEventListener("click", () => {
    if (!card.mute.disabled) {
      void writeChange(card, "mute", card.muted ? "off" : "on");
    }
  });

  cards.set(id, card);
  container.append(article);
}

function bindSoundcheck() {
  const dialog = document.querySelector("#soundcheck");
  const openButton = document.querySelector("#open-soundcheck");
  const closeButton = document.querySelector("#close-soundcheck");
  const actions = closeButton.parentElement;
  const manualRead = liveConsole && !liveMetering ? document.querySelector("#read-live-meters") : null;
  const legacyReads = manualRead?.parentElement;
  const meterInfo = document.querySelector("#meter-info");
  const inputBank = document.querySelector("#soundcheck-inputs");
  const outputBank = document.querySelector("#soundcheck-outputs");
  const readingLabel = document.querySelector("#meter-reading-label");
  if (previewMode) readingLabel.textContent = t("Last test reading");
  else if (liveConsole && !liveMetering) readingLabel.textContent = t("Recorded levels");

  const strips = [];
  for (const card of cards.values()) {
    const strip = document.createElement("div");
    strip.className = "soundcheck-channel";
    strip.dataset.channel = card.id;
    const heading = document.createElement("h4");
    strip.append(heading);
    strips.push({ card, heading, strip, bank: inputIds.includes(card.id) ? inputBank : outputBank });
  }
  openButton.addEventListener("click", () => {
    // Moving the meters preserves the exact sample and any active hold timers.
    for (const { card, heading, strip, bank } of strips) {
      heading.append(card.channelId, card.nameText);
      strip.append(card.meter.closest(".strip-meter"));
      bank.append(strip);
    }
    actions.before(meterInfo);
    if (manualRead) closeButton.before(manualRead);
    showWorkspaceDialog(dialog, { fullscreen: true });
  });
  closeButton.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    for (const card of cards.values()) {
      card.name.append(card.channelId, card.nameText);
      card.details.before(card.meter.closest(".strip-meter"));
    }
    inputBank.replaceChildren();
    outputBank.replaceChildren();
    if (manualRead) legacyReads.append(manualRead);
    openButton.before(meterInfo);
    openButton.focus({ preventScroll: true });
  });
}

function writableStatus() {
  return !host?.state.readOnly && (!liveConsole || liveWrites) && statusValid && deviceFirmware === capabilities?.firmware;
}

function invalidateStatus() {
  if (liveMetering) {
    setCachedAvailability(false, "stale", t("Waiting for current channel settings"));
    return;
  }
  if (liveWrites && statusValid && connection.dataset.state === "online") {
    setConnection("idle", t("Read channel status again"));
  }
  statusValid = false;
  for (const card of cards.values()) renderControls(card);
}

function handleWriteError(error) {
  if (!liveWrites) return;
  if (liveMetering) {
    // These responses reject the operation before it can change the DSP.
    if ([400, 403, 404, 405, 409, 415, 503].includes(error.httpStatus)) return;
    replacedAfter = cachedRecordedAt;
  }
  invalidateStatus();
}

function renderControls(card) {
  const editable = writableStatus() && !writing && !settingsTask && (!liveConsole || !readInFlight);
  const readOnly = liveConsole && !liveWrites;
  const gainKnown = Number.isFinite(card.gain);
  const gainInRange = gainKnown && card.gain >= gainRange.min && card.gain <= gainRange.max;
  const nextGain = card.draft ?? card.gain;
  const validDraft = Number.isFinite(nextGain) && nextGain >= gainRange.min && nextGain <= gainRange.max;
  const muteKnown = typeof card.muted === "boolean";

  card.form.hidden = readOnly || !card.canGain;
  const gainPermissionKnown = capabilities && deviceFirmware === capabilities.firmware;
  card.gainAccess.hidden = !(gainKnown && (readOnly || (gainPermissionKnown && !card.canGain)));
  card.gainNow.textContent = formatDb(card.gain);
  card.disclosure.setAttribute("aria-label", t("Gain {0} and channel details for {1}", card.gainNow.textContent, card.id));
  card.slider.disabled = !editable || !card.canGain || !gainInRange;
  if (validDraft) {
    const position = gainPosition(nextGain);
    if (card.slider.valueAsNumber !== position) card.slider.valueAsNumber = position;
  }
  card.precision.sync();
  card.gainDraft.textContent = formatDb(validDraft ? nextGain : undefined);
  card.slider.setAttribute("aria-valuetext", card.gainDraft.textContent);

  card.mute.hidden = readOnly || !card.canMute;
  card.muteRow.hidden = card.mute.hidden && !muteKnown;
  card.mute.disabled = !editable || !card.canMute || (!host && !muteKnown);
  card.mute.setAttribute("aria-pressed", muteKnown ? String(card.muted) : "mixed");
  const muteIcon = card.muted === false ? "speaker" : "mute";
  if (card.mute.dataset.icon !== muteIcon) card.mute.dataset.icon = muteIcon;
  const muteLabel = card.muted ? t("Muted") : t("Mute");
  if (card.mute.textContent !== muteLabel) card.mute.textContent = muteLabel;
  card.muteState.hidden = !card.mute.hidden;
  card.muteRow.dataset.muted = String(card.muted === true);
  if (muteKnown && card.muteState.dataset.icon !== muteIcon) card.muteState.dataset.icon = muteIcon;
  const muteStatus = muteKnown
    ? (card.muted ? t("Muted") : t("Unmuted"))
    : t("Mute status unknown");
  if (card.muteState.textContent !== muteStatus) card.muteState.textContent = muteStatus;
}

function renderMeter(card, sample) {
  const value = displayedMeterLevel(sample);
  const editorScale = sample?.editor_level_db !== undefined;
  card.levelDb = value;
  const percentage = Number.isFinite(value)
    ? 100 * (Math.min(maximumLevel, Math.max(minimumLevel, value)) - minimumLevel) / (maximumLevel - minimumLevel)
    : 0;
  card.level.textContent = !editorScale && Number.isFinite(value) && value <= minimumLevel
    ? `≤ ${formatDb(minimumLevel)}`
    : formatDb(value);
  card.level.title = editorScale ? t("Firmware meter scale") : "";
  const width = `${percentage}%`;
  card.meter.style.setProperty("--level", width);
  channelTabs.get(card.id).setLevel(Number.isFinite(value) ? card.level.textContent : undefined, width);
  card.showIndicators(sample);
}

function renderChannelSettings(card, item) {
  if (liveMetering && card.draft !== undefined && card.gain !== item.gain_db) {
    card.draft = undefined;
    if (!writing) setFeedback(card, "error", t("Gain changed on the DSP · Review the current value"));
  }
  const name = typeof item.name === "string" && item.name.trim() ? item.name : card.id;
  card.channelId.hidden = name === card.id;
  if (card.nameText.textContent !== name) {
    card.nameText.textContent = name;
    const label = name === card.id ? name : `${name} (${card.id})`;
    card.name.setAttribute("aria-label", t("Open settings for {0}", label));
  }
  card.gain = item.gain_db;
  channelTabs.get(card.id).setGain(Number.isFinite(card.gain) ? formatDb(card.gain) : "—");
  card.muted = item.muted;
  card.phase.textContent = phases.get(item.phase) ?? "—";
  card.delay.textContent = Number.isFinite(item.delay_ms) ? `${delayFormat.format(item.delay_ms)} ms` : "— ms";
  renderControls(card);
}

function showFirmware(label) {
  firmware.textContent = label;
  if (activeDeviceTrigger) firmware.parentElement.toggleAttribute("data-repeated-model", activeDeviceTrigger.textContent === label);
}

function setConnection(state, message) {
  connection.dataset.state = state;
  if (connection.textContent !== message) {
    connection.textContent = message;
  }
  assistantFaders?.sync();
  notifySurfaceDisplays();
}

function setFeedback(card, state, message) {
  card.feedback.dataset.state = state;
  card.feedback.textContent = message;
}

function request(url, options, meterIsCurrent, timeoutMs = requestTimeoutMs) {
  // An automatic meter sample must never wait behind an ordinary request.
  if (meterIsCurrent && requestTail) return Promise.resolve();

  let method;
  if (liveConsole) {
    method = options?.method?.toUpperCase() ?? "GET";
    if (method !== "GET" && (method !== "POST" || !liveWrites)) {
      return Promise.reject(new Error(t("Sign in over HTTPS to make changes")));
    }
    const headers = new Headers(options?.headers);
    headers.set("X-HTTP-Method-Override", method);
    options = { ...options, method, headers, credentials: "same-origin", redirect: "error" };
  }
  const send = () => {
    if (meterIsCurrent && !meterIsCurrent()) return;
    options?.validateFaderBinding?.();
    // Direct operations confirm their own firmware and settings.
    const directWrite = ["test-tone-source", "test-tone-sine", "link-edit-preview", "link-edit-apply"]
      .some((operation) => url === operationUrl(operation));
    if (method === "POST" && !directWrite && !writableStatus()) {
      throw new Error(t("Channel settings are not ready"));
    }
    return fetchDsp(url, options, meterIsCurrent ? liveMeterTimeoutMs : timeoutMs);
  };
  const dispatch = () => {
    if (!navigator.locks) return send();
    if (meterIsCurrent) {
      return navigator.locks.request("dsp408-cgi", { ifAvailable: true }, (lock) => {
        if (lock) return send();
      });
    }
    return navigator.locks.request("dsp408-cgi", send);
  };
  const result = Promise.resolve(requestTail).then(dispatch);
  const tail = result.catch(() => {});
  requestTail = tail;
  void tail.then(() => {
    if (requestTail === tail) requestTail = undefined;
  });
  return result;
}

async function fetchDsp(url, options, timeoutMs = requestTimeoutMs) {
  const controller = new AbortController();
  const callerSignal = options?.signal;
  const abort = () => controller.abort(callerSignal.reason);
  if (callerSignal?.aborted) abort();
  else callerSignal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    if (host) return await hostModule.hostRequest(host, url, options, controller.signal);
    const response = await fetch(url, { ...options, cache: "no-store", signal: controller.signal });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (controller.signal.aborted) {
        throw error;
      }
      throw new Error(response.ok ? t("Invalid response from the router") : `HTTP ${response.status}`);
    }
    const message = typeof data?.error === "string" ? data.error : "";
    if (!response.ok || message) {
      const error = new Error(message ? t(message) : `HTTP ${response.status}`);
      error.httpStatus = response.status;
      throw error;
    }
    return data;
  } catch (error) {
    if (timedOut && !callerSignal?.aborted) {
      throw new Error(t("The router took too long to respond"));
    }
    if (!host && error instanceof TypeError) {
      throw new Error(t("Could not reach the router"));
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abort);
  }
}

function channelsById(data) {
  if (typeof data?.firmware !== "string" || !data.firmware.trim() ||
      !Array.isArray(data.channels) || data.channels.length !== cards.size) {
    throw new Error(t("Incomplete response from the DSP"));
  }
  const channels = new Map(data.channels.map((item) => [item?.id, item]));
  if (channels.size !== cards.size || Array.from(cards.keys()).some((id) => !channels.has(id))) {
    throw new Error(t("The response is missing DSP channels"));
  }
  return channels;
}

const isIndicator = (value) => value === null || typeof value === "boolean";

function validateMeters(channels, includeClip = true) {
  for (const [id, item] of channels) {
    const validLevel = Number.isFinite(item.level_db) || (includeClip && item.level_db === null);
    const editor = item.editor_level_db;
    const validEditorLevel = editor === undefined || editor === null || Number.isFinite(editor);
    if (!validLevel || !validEditorLevel || !isIndicator(item.limiter_active) ||
      (item.output_dynamics !== undefined && !isIndicator(item.output_dynamics?.overview_indicator)) ||
      (includeClip && !isIndicator(item.clip))) {
      throw new Error(t("Invalid meter reading for {0}", id));
    }
  }
}

function validateChannelSettings(item) {
  if (typeof item.name !== "string" || !Number.isFinite(item.gain_db) ||
    !Number.isFinite(item.delay_ms) || !phases.has(item.phase) || !isIndicator(item.muted)) {
    throw new Error(t("Invalid channel status for {0}", item.id));
  }
}

function setLiveReading(element, recordedAt) {
  if (element.dateTime === recordedAt) return;
  element.dateTime = recordedAt;
  element.textContent = readingFormat.format(new Date(recordedAt));
}

function updateMiniIndicators(data) {
  const row = document.getElementById("mini-input-flags");
  if (!row) return;
  row.hidden = !host || !/^4x4MINI/.test(data?.firmware ?? deviceFirmware);
  if (row.hidden) return;
  const flags = [data?.mini_input?.signal ?? data?.input_signal, data?.mini_input?.clip ?? data?.input_clip];
  row.querySelectorAll("output").forEach((out, index) => {
    const value = flags[index];
    out.value = typeof value !== "boolean" ? "—" : value ? t("On") : t("Off");
    out.dataset.active = String(value === true);
  });
}

function setLiveMeterStatus(state, message, manualSample = false) {
  const current = state === "online" && canMonitorMeters() && (!liveConsole || liveMetering || manualSample);
  if (!current && host) updateMiniIndicators();
  levelLeds.setCurrent(current, manualSample ? 2000 : undefined);
  const overview = document.getElementById("view-overview");
  if (state === "online") overview.removeAttribute("data-meters-stale");
  else if ((state === "error" || state === "stale") && liveMeterReading.dateTime) {
    overview.setAttribute("data-meters-stale", "");
  }
  liveMeterStatus.dataset.state = state;
  liveMeterStatus.hidden = !message;
  if (liveMeterStatus.textContent !== message) liveMeterStatus.textContent = message;
  if ((state === "error" || state === "stale") && surfaceMeters.size) {
    surfaceMeters = new Map();
    notifySurfaceDisplays();
  }
}

function clearPreviewMeters(message) {
  for (const card of cards.values()) renderMeter(card);
  liveMeterReading.removeAttribute("datetime");
  liveMeterReading.textContent = "—";
  setLiveMeterStatus("error", message);
}

function canMonitorMeters() {
  return (!host || host.state.connected) && !pageIsAway && !document.hidden && !writing && !settingsTask;
}

function canReadLiveMeters() {
  return statusValid && canMonitorMeters() && !readInFlight;
}

function pauseLiveMeters() {
  clearTimeout(liveMeterTimer);
  liveMeterTimer = undefined;
  ++liveMeterRevision;
  levelLeds.setCurrent(false);
}

function markSkippedMeter() {
  // A brief collision with a cache read can skip one still-fresh sample.
  if (Date.now() - Date.parse(liveMeterReading.dateTime) < liveMeterTimeoutMs) return;
  setLiveMeterStatus("stale", liveMeterReading.dateTime ? t("Metering paused · Showing last known levels") : t("Waiting for the DSP"));
}

function scheduleLiveMeters(delay = liveMeterIntervalMs * 2 ** liveMeterFailures) {
  if (!liveMetering) return;
  if (!canReadLiveMeters()) {
    pauseLiveMeters();
    if (liveMeterReading.dateTime) {
      setLiveMeterStatus("stale", statusValid ? t("Metering paused · Showing last known levels") : t("Showing last known levels"));
    } else if (!statusValid) {
      const offline = connection.dataset.state === "error";
      setLiveMeterStatus(offline ? "error" : "idle", offline
        ? t("Levels unavailable · {0}", connection.textContent)
        : t("Waiting for channel settings before reading levels"));
    }
    return;
  }
  // Status polling must not postpone an already scheduled meter retry.
  if (liveMeterInFlight || (liveMeterTimer !== undefined && delay !== 0)) return;
  clearTimeout(liveMeterTimer);
  liveMeterTimer = setTimeout(readLiveMeters, delay);
}

async function readLiveMeters() {
  liveMeterTimer = undefined;
  if (!canReadLiveMeters() || liveMeterInFlight) return;
  const revision = liveMeterRevision;
  const isCurrent = () => revision === liveMeterRevision && canReadLiveMeters();
  liveMeterInFlight = true;
  try {
    const data = await request(operationUrl("live-meters"), undefined, isCurrent);
    if (!isCurrent()) return;
    if (data === undefined) {
      markSkippedMeter();
      return;
    }
    const channels = channelsById(data);
    validateMeters(channels);
    if (deviceFirmware !== undefined && data.firmware !== deviceFirmware) {
      throw new Error(t("The DSP firmware has changed"));
    }
    showMeterReading(channels);
    liveMeterFailures = 0;
    setLiveMeterStatus("online", "");
  } catch (error) {
    if (!isCurrent()) return;
    liveMeterFailures = Math.min(liveMeterFailures + 1, 2);
    const lastReading = liveMeterReading.dateTime ? t(" · Last reading is out of date") : "";
    if (error.httpStatus === 503) {
      setLiveMeterStatus("stale", t("Waiting for the DSP") + lastReading);
    } else {
      setLiveMeterStatus("error", t("Live meters unavailable · {0}", error.message) + lastReading);
    }
  } finally {
    liveMeterInFlight = false;
    scheduleLiveMeters();
  }
}

async function getCapabilities() {
  if (host) {
    capabilities = undefined;
    for (const card of cards.values()) renderControls(card);
  }
  const data = await request(operationUrl("capabilities"));
  const gain = data?.write_channels?.["--set-gain"];
  const mute = data?.write_channels?.["--set-mute"];
  if (typeof data?.firmware !== "string" || !data.firmware.trim() ||
      !Array.isArray(gain) || !Array.isArray(mute) || [...gain, ...mute].some((id) => !cards.has(id))) {
    throw new Error(t("Could not read which DSP settings can be changed"));
  }
  capabilities = data;
  if (host) {
    // Some hosts discover processing blocks after the first device snapshot.
    // Keep navigation and the transport's operation check on the same snapshot.
    if (Array.isArray(data.reads)) host.state.reads = data.reads;
    if (Array.isArray(data.writes)) host.state.writes = data.writes;
    if (data.readChannels) host.state.readChannels = data.readChannels;
  }
  for (const card of cards.values()) {
    card.canGain = gain.includes(card.id);
    card.canMute = mute.includes(card.id);
    renderControls(card);
  }
}

function showMeterReading(channels, at = new Date(), remember = true) {
  for (const card of cards.values()) renderMeter(card, channels.get(card.id));
  setLiveReading(liveMeterReading, at.toISOString());
  if (remember) levelLeds.rememberClips(channels, at);
  surfaceMeters = channels;
  notifySurfaceDisplays();
}

function showHostMeters(data, channels) {
  surfaceMeterRevision = data.settings_version;
  const timestamped = Object.hasOwn(data, "recorded_at");
  const at = timestamped ? Date.parse(data.recorded_at) : Date.now();
  const age = Date.now() - at;
  const fresh = Number.isFinite(at) && (data.meter_fresh ?? (!timestamped || (age >= -1000 && age <= 2500)));
  if (!fresh) {
    for (const card of cards.values()) renderMeter(card);
    if (Number.isFinite(at)) setLiveReading(liveMeterReading, new Date(at).toISOString());
    const detail = liveMeterReading.dateTime ? t(" · Last reading is out of date") : "";
    setLiveMeterStatus("stale", t("Waiting for current levels") + detail);
    return;
  }
  updateMiniIndicators(data);
  showMeterReading(channels, new Date(at));
  setLiveMeterStatus("online", "");
}

function applyStatus(data, recordedAt, { enableLiveWrites = false, includeMeters = true, saved = false } = {}) {
  const channels = channelsById(data);
  const writable = liveWrites && !liveMetering && (statusValid || enableLiveWrites);
  if (liveConsole) {
    for (const item of channels.values()) validateChannelSettings(item);
    if (includeMeters) validateMeters(channels, false);
    if (writable && data.firmware !== capabilities?.firmware) {
      throw new Error(t("The router's write capabilities do not match the DSP firmware"));
    }
    if (typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt))) {
      throw new Error(t("The channel status timestamp is missing or invalid"));
    }
    setLiveReading(liveReading, recordedAt);
  }
  levelLeds.setFirmware(data.firmware);
  if (includeMeters && host) {
    if (data.channels.some(row => Object.hasOwn(row, "level_db") || Object.hasOwn(row, "editor_level_db")))
      showHostMeters(data, channels);
  } else if (includeMeters) {
    showMeterReading(channels, liveConsole ? new Date(recordedAt) : new Date(), !saved);
    setLiveMeterStatus("online", "");
  }
  if (host) cachedSettingsVersion = data.settings_version;
  currentChannels = channels;
  deviceFirmware = data.firmware;
  showFirmware(deviceFirmware);
  showAssistantDevice();
  preset.textContent = typeof data.preset_name === "string" && data.preset_name.trim()
    ? data.preset_name
    : "—";
  document.querySelector("#active-preset").hidden = preset.textContent === "—";
  statusValid = !liveConsole || writable;
  for (const card of cards.values()) {
    const item = channels.get(card.id);
    renderChannelSettings(card, item);
  }
  if (!liveMetering) syncSettings();
  return channels;
}

function setCachedAvailability(ready, state, message) {
  statusValid = ready;
  setConnection(state, message);
  const hint = document.querySelector("#live-edit-hint");
  hint.hidden = !liveWrites || writableStatus();
  if (!hint.hidden) {
    const text = ready
      ? t("Editing is unavailable for this DSP firmware.")
      : t("Editing becomes available when channel settings are up to date.");
    if (hint.textContent !== text) hint.textContent = text;
  }
  for (const card of cards.values()) renderControls(card);
  syncSettings();
}

async function readCachedStatus() {
  const data = await request(operationUrl("cached-status"));
  if (linkEditorOnly) return false;
  if (!["ready", "syncing", "offline"].includes(data?.state) ||
      (data.status === null && (data.recorded_at !== null || data.state === "ready"))) {
    throw new Error(t("Invalid cached channel settings"));
  }
  if (data.status !== null) {
    if (typeof data.settings_version !== "string" || !/^[1-9][0-9]{0,18}$/.test(data.settings_version)) {
      throw new Error(t("The DSP settings snapshot version is unavailable"));
    }
    const readingKey = JSON.stringify([data.recorded_at, data.status]);
    // A repeated cache reading must not undo a value verified by a basic write.
    if (readingKey !== cachedReadingKey) {
      applyStatus(data.status, data.recorded_at, { includeMeters: false });
      cachedReadingKey = readingKey;
      cachedRecordedAt = data.recorded_at;
    }
    cachedSettingsVersion = data.settings_version;
  }
  if (liveWrites && (!capabilities || (deviceFirmware && capabilities.firmware !== deviceFirmware))) {
    await getCapabilities();
  }
  const ready = data.state === "ready" && data.recorded_at !== replacedAfter;
  if (ready) {
    replacedAfter = undefined;
    const mode = liveWrites && deviceFirmware === capabilities?.firmware ? t("Editing enabled") : t("Read-only");
    setCachedAvailability(true, "online", t("Channel settings up to date · {0}", mode));
  } else {
    const lastKnown = liveReading.dateTime ? t(" · Showing last known settings") : "";
    if (data.state === "offline") {
      setCachedAvailability(false, "error", t("DSP offline") + lastKnown);
    } else {
      setCachedAvailability(false, "loading", t("Syncing channel settings …") + lastKnown);
    }
  }
  return ready;
}

async function pollCachedStatus() {
  if (!canPollCachedStatus()) return;
  cachedReadInFlight = readCachedStatus();
  try {
    await cachedReadInFlight;
  } catch (error) {
    if (!linkEditorOnly) showCachedReadError(error);
  } finally {
    cachedReadInFlight = undefined;
    scheduleRead();
  }
}

function canPollCachedStatus() {
  return !pageIsAway && !document.hidden && !writing && !settingsTask && !readInFlight && !cachedReadInFlight;
}

function showCachedReadError(error) {
  const lastKnown = liveReading.dateTime ? t(" · Showing last known settings") : "";
  setCachedAvailability(false, "error", t("Channel settings unavailable · {0}", error.message) + lastKnown);
}

async function refreshStatus({ enableLiveWrites = false, requireNewCache = false, meterIsCurrent } = {}) {
  if (liveMetering) {
    if (requireNewCache) {
      replacedAfter = cachedRecordedAt;
      invalidateStatus();
    }
    try {
      if (await readCachedStatus()) return currentChannels;
    } catch (error) {
      showCachedReadError(error);
      throw error;
    }
    throw new Error(t("Waiting for current channel settings"));
  }
  const data = await request(operationUrl(liveConsole ? "channel-status" : "status"));
  const channels = applyStatus(data, liveConsole ? new Date().toISOString() : undefined, {
    enableLiveWrites, includeMeters: !liveConsole && (!meterIsCurrent || meterIsCurrent()),
  });
  const connectionMessage = liveConsole
    ? t("Channel status updated · {0}", writableStatus() ? t("Editing enabled") : t("Read-only"))
    : writableStatus() ? t("DSP connected") : t("DSP connected · Read-only");
  setConnection("online", connectionMessage);
  return channels;
}

async function refreshMeters(meterIsCurrent) {
  const data = await request(operationUrl("meters"), undefined, meterIsCurrent);
  if (meterIsCurrent && !meterIsCurrent()) return;
  if (data === undefined) {
    markSkippedMeter();
    return;
  }
  const channels = channelsById(data);
  validateMeters(channels);
  if (deviceFirmware === undefined) {
    deviceFirmware = data.firmware;
    levelLeds.setFirmware(deviceFirmware);
    showFirmware(deviceFirmware);
    showAssistantDevice();
  }
  if (data.firmware !== deviceFirmware) {
    if (liveConsole) throw new Error(t("The DSP firmware has changed. Read channel status again."));
    statusValid = false;
    for (const card of cards.values()) {
      renderControls(card);
    }
    clearPreviewMeters(t("Waiting for current levels"));
    setConnection("loading", t("Updating DSP status …"));
    return;
  }
  if (host && data.settings_version != null && cachedSettingsVersion !== data.settings_version) {
    await getCapabilities();
    await refreshStatus({meterIsCurrent});
    if (meterIsCurrent && !meterIsCurrent()) return;
  }
  if (host) return showHostMeters(data, channels);
  showMeterReading(channels);
  setLiveMeterStatus("online", "", liveConsole && !liveMetering);
  if (liveConsole) {
    setConnection("online", t("Levels updated · {0}", writableStatus() ? t("Editing enabled") : t("Read-only")));
  }
}

function bindLegacyOverviewReads() {
  document.querySelector("#legacy-live-reads").hidden = false;
  const statusButton = document.querySelector("#read-live-status");
  const metersButton = document.querySelector("#read-live-meters");
  statusButton.setAttribute("aria-describedby", "live-edit-hint");
  const enableReads = (enabled) => {
    statusButton.disabled = !enabled;
    metersButton.disabled = !enabled;
  };
  async function readOnce(read, message) {
    if (statusButton.disabled || writing || settingsTask || readInFlight) return;
    enableReads(false);
    levelLeds.setCurrent(false);
    setConnection("loading", message);
    readInFlight = read();
    for (const card of cards.values()) renderControls(card);
    try {
      await readInFlight;
    } catch (error) {
      showReadError(error);
    } finally {
      readInFlight = undefined;
      for (const card of cards.values()) renderControls(card);
      enableReads(true);
      scheduleRead(0);
    }
  }

  statusButton.addEventListener("click", () => readOnce(async () => {
    if (liveWrites) {
      invalidateStatus();
      await getCapabilities();
    }
    await refreshStatus({ enableLiveWrites: liveWrites });
  }, t("Reading channel status …")));
  metersButton.addEventListener("click", () => readOnce(async () => {
    try {
      await refreshMeters();
    } catch (error) {
      setLiveMeterStatus(liveMeterReading.dateTime ? "stale" : "error", liveMeterReading.dateTime
        ? t("Level reading failed · Showing last known levels")
        : t("Levels unavailable · {0}", error.message));
      throw error;
    }
  }, t("Reading levels …")));
  return () => enableReads(true);
}

async function startLiveOverview() {
  const enableLegacyReads = liveMetering ? undefined : bindLegacyOverviewReads();
  if (validEditPort) {
    const login = new URL("./", location.href);
    login.protocol = "https:";
    login.port = String(liveEditPort);
    const wlan = document.querySelector("#router-wlan");
    wlan.href = languageLink(new URL("wlan.html", login));
    wlan.hidden = false;
    document.querySelector("#live-access").hidden = false;
    if (liveWrites) {
      const hint = document.querySelector("#live-edit-hint");
      hint.hidden = false;
      if (liveMetering) hint.textContent = t("Editing becomes available when channel settings are up to date.");
    } else {
      const link = document.querySelector("#live-edit-login");
      link.href = languageLink(login);
      link.hidden = false;
    }
  }
  document.querySelector("#channel-reading").hidden = false;
  showFirmware("Firmware —");
  setConnection("loading", t("Loading saved channel status …"));
  if (liveMetering) scheduleRead(0);
  try {
    const data = await fetchDsp("./initial-status.json", { redirect: "error" });
    if (liveMetering && data?.status === null) {
      linkEditorOnly = true;
      document.querySelector("#live-edit-hint").hidden = true;
      document.querySelector("#channel-reading").hidden = true;
      document.querySelector("#open-presets").disabled = true;
      setConnection("online", liveWrites ? t("Channel link editor") : t("Sign in over HTTPS to edit channel links."));
      syncSettings.linksOnly();
      return;
    }
    if (!cachedReadingKey) {
      applyStatus(data, data?.recorded_at, { includeMeters: !liveMetering, saved: true });
      if (!liveMetering || connection.textContent === t("Loading saved channel status …")) {
        setConnection("online", t("Saved channel status · Read-only"));
      }
      if (liveMetering) syncSettings();
    }
  } catch (error) {
    if (!liveMetering) {
      setConnection("error", t("Could not load saved channel status · {0}", error.message));
      setLiveMeterStatus("error", t("Saved levels unavailable · {0}", error.message));
    }
  } finally {
    enableLegacyReads?.();
  }
}

function showReadError(error) {
  invalidateStatus();
  if (!liveConsole) {
    clearPreviewMeters(t("Levels unavailable · {0}", error.message));
  }
  setConnection("error", t("DSP request failed · {0}", error.message));
}

function scheduleRead(delay = liveMetering ? cachedStatusIntervalMs : intervalMs) {
  if (linkEditorOnly) return;
  if (!canMonitorMeters() && !liveMetering) pauseLiveMeters();
  if (liveConsole) {
    if (liveMetering) {
      clearTimeout(pollTimer);
      if (canPollCachedStatus()) pollTimer = setTimeout(pollCachedStatus, delay);
    }
    scheduleLiveMeters();
    return;
  }
  clearTimeout(pollTimer);
  if (canMonitorMeters() && !readInFlight) {
    pollTimer = setTimeout(startRead, delay);
  }
}

async function startRead() {
  if (liveConsole || !canMonitorMeters() || readInFlight) return;
  const revision = liveMeterRevision;
  const isCurrent = () => revision === liveMeterRevision && canMonitorMeters();
  readInFlight = (async () => {
    if (activeView !== "overview" || statusValid) {
      await refreshMeters(isCurrent);
    } else {
      if (!capabilities) await getCapabilities();
      if (activeView === "overview" && isCurrent()) await refreshStatus({ meterIsCurrent: isCurrent });
    }
  })();
  try {
    await readInFlight;
  } catch (error) {
    if (isCurrent()) {
      if (activeView === "overview") showReadError(error);
      else clearPreviewMeters(t("Levels unavailable · {0}", error.message));
    }
  } finally {
    readInFlight = undefined;
    scheduleRead();
  }
}

function writeChange(card, operation, value) {
  if (activeView !== "overview" || writing || settingsTask || !writableStatus() || (liveConsole && readInFlight)) {
    return;
  }
  const settingsVersion = host && operation === "gain" ? card.draftVersion : (host || liveMetering) ? cachedSettingsVersion : undefined;
  overviewWrite = applyOverviewChange(card, operation, value, settingsVersion).finally(() => {
    overviewWrite = undefined;
  });
  return overviewWrite;
}

async function applyOverviewChange(card, operation, value, settingsVersion) {
  writing = true;
  scheduleRead();
  for (const channel of cards.values()) {
    renderControls(channel);
  }
  if (lastFeedback && lastFeedback !== card) {
    setFeedback(lastFeedback, "", "");
  }
  lastFeedback = card;
  setFeedback(card, "pending", t("Sending change …"));

  // Let the current status request finish before starting the write.
  if (cachedReadInFlight) await cachedReadInFlight.catch(() => {});
  if (readInFlight) {
    try {
      await readInFlight;
    } catch {
      // startRead handles this error and invalidates the last confirmed status.
    }
  }

  try {
    let writeError;
    let confirmed;
    if (writableStatus()) {
      try {
        confirmed = await postSetting(operation, card.id, [value], settingsVersion);
        if (operation === "gain") {
          card.draft = undefined;
        }
      } catch (error) {
        writeError = error;
      }
    } else {
      writeError = new Error(t("Could not read DSP status before sending the change"));
    }

    // Reconcile uncertain and older responses when the POST has no confirmed channel value.
    if (!liveWrites) invalidateStatus();
    if (writeError) handleWriteError(writeError);
    try {
      if (!confirmed || host) await refreshStatus();
    } catch (error) {
      showReadError(error);
      setFeedback(card, "error", writeError
        ? t("Change unconfirmed · {0}", writeError.message)
        : t("DSP acknowledged the change · Verification failed"));
      return;
    }
    if (writeError) {
      setFeedback(card, "error", t("Change unconfirmed · {0}", writeError.message));
    } else if (confirmed?.acknowledgedOnly) {
      setFeedback(card, "", t("Command accepted · Readback pending"));
    } else if (operation === "gain") {
      const target = Number(value);
      // Account for decimal serialization only, well below the DSP's smallest gain step.
      const matches = (db) => Number.isFinite(db) && Math.abs(db - target) < 1e-8;
      const observed = confirmed && !matches(confirmed.gain_db) ? confirmed.gain_db : card.gain;
      if (matches(observed)) {
        setFeedback(card, "success", t("Gain confirmed · {0}", formatDb(observed)));
      } else {
        if (liveWrites) invalidateStatus();
        setFeedback(card, "error", t("Gain differs · Requested {0} · DSP reports {1}", formatDb(target), formatDb(observed)));
      }
    } else if (operation === "mute" && card.muted === (value === "on")) {
      setFeedback(card, "success", t("Mute setting confirmed"));
    } else {
      if (liveWrites) invalidateStatus();
      setFeedback(card, "error", t("Could not verify the change on the DSP"));
    }
  } finally {
    writing = false;
    for (const channel of cards.values()) {
      renderControls(channel);
    }
    scheduleRead();
  }
}

function queueTask(work) {
  const previous = settingsTask;
  const task = (async () => {
    if (previous) await previous.catch(() => {});
    if (overviewWrite) await overviewWrite;
    if (readInFlight) await readInFlight.catch(() => {});
    if (cachedReadInFlight) await cachedReadInFlight.catch(() => {});
    return work();
  })();
  settingsTask = task;
  scheduleRead(0);
  for (const card of cards.values()) renderControls(card);
  const release = () => {
    if (settingsTask === task) {
      settingsTask = undefined;
      for (const card of cards.values()) renderControls(card);
      if (liveMetering) syncSettings();
      scheduleRead(0);
    }
  };
  task.then(release, release);
  return task;
}

async function postSetting(operation, channel, [value, ...args], settingsVersion) {
  const body = new URLSearchParams({ channel, value });
  args.forEach((arg, index) => body.set(`arg${index + 1}`, arg));
  if (settingsVersion) body.set("settings_version", settingsVersion);
  const key = (liveConsole || host) && readbackKeys.get(operation);
  const crossoverReadback = operation === "crossover";
  if (key || crossoverReadback) body.set("readback", "1");
  const data = await request(operationUrl(operation), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (data?.ok !== true) {
    throw new Error(t("The response did not confirm the change"));
  }
  if (host && data.outcome === "acknowledged") return { acknowledgedOnly: true };
  if (crossoverReadback) {
    const confirmed = data.readback;
    const filtersValid = (filter) => Number.isFinite(filter?.frequency_hz) && typeof filter.mode === "string";
    if (confirmed?.channel !== channel || !filtersValid(confirmed.hp) || !filtersValid(confirmed.lp) ||
        confirmed[value]?.mode !== args[1] || !matchesFrequencyReadback(confirmed[value].frequency_hz, Number(args[0]))) {
      throw new Error(t("The response did not confirm the requested crossover"));
    }
    return confirmed;
  }
  if (!key) return undefined;
  if (!liveMetering && data.readback === undefined) return undefined;
  const patch = data.readback;
  const previous = currentChannels.get(channel);
  if (!previous || patch?.id !== channel || !Object.hasOwn(patch, key) ||
      (operation === "mute" && patch.muted !== (value === "on"))) {
    throw new Error(t("The response did not confirm the requested channel value"));
  }
  const updated = { ...previous, [key]: patch[key] };
  if (host) {
    const actual = updated[key];
    const valid = key === "muted" ? typeof actual === "boolean" : key === "phase" ? phases.has(actual) :
      key === "name" ? typeof actual === "string" : Number.isFinite(actual);
    if (!valid) throw new Error(t("The response did not confirm the requested channel value"));
  } else validateChannelSettings(updated);
  currentChannels.set(channel, updated);
  renderChannelSettings(cards.get(channel), updated);
  if (liveMetering) {
    try {
      await readCachedStatus();
      return currentChannels.get(channel);
    } catch (error) {
      showCachedReadError(error);
    }
  }
  return updated;
}

initLanguage({ canSwitch: () => {
  if (writing || overviewWrite || settingsTask) {
    window.alert(t("Wait for the current DSP request to finish before switching language."));
    return false;
  }
  const hasDrafts = Array.from(cards.values()).some((card) => card.draft !== undefined) || syncSettings.hasDrafts?.() ||
    document.querySelector("#offline-surfaces [data-surface-draft]");
  return !hasDrafts || window.confirm(t("Discard unapplied changes and switch language?"));
} });

for (const [ids, selector] of [[inputIds, "#inputs"], [outputIds, "#outputs"]]) {
  const container = document.querySelector(selector);
  for (const id of ids) {
    createChannel(id, container);
  }
}
const bankFilter = document.querySelector(".bank-filter");
bindSoundcheck();
const mixerBanks = document.querySelector("#mixer-banks");
const workspaceBar = document.querySelector(".workspace-bar");
new ResizeObserver(() => {
  bankFilter.style.setProperty("--workspace-bar-height", `${workspaceBar.offsetHeight}px`);
}).observe(workspaceBar);
for (const button of bankFilter.querySelectorAll("button")) {
  button.addEventListener("click", () => {
    const pinned = bankFilter.getBoundingClientRect().top <= workspaceBar.getBoundingClientRect().bottom + 1;
    mixerBanks.dataset.bank = button.dataset.bank;
    for (const choice of bankFilter.querySelectorAll("button")) {
      choice.setAttribute("aria-pressed", String(choice === button));
    }
    if (pinned) bankFilter.scrollIntoView({ block: "start" });
  });
}
document.querySelector(".preview").hidden = !previewMode;
document.addEventListener("visibilitychange", () => scheduleRead(0));
window.addEventListener("pagehide", () => {
  pageIsAway = true;
  assistantFaders?.disable();
  if (activeView === "faders") syncSettings();
  notifySurfaceDisplays();
  scheduleRead(0);
});
window.addEventListener("pageshow", () => {
  pageIsAway = false;
  assistantFaders?.sync();
  if (activeView === "faders") syncSettings();
  notifySurfaceDisplays();
  scheduleRead(0);
});
if (host && !host.state.connected) {
  showFirmware("—");
  setConnection("idle", t("Disconnected"));
} else if (liveConsole) {
  document.title = "DSP408 · Live";
  liveStatusReady = startLiveOverview();
} else {
  scheduleRead(0);
}

const consoleDevice = {
  host: host?.state,
  getSurfacePublisher: host?.adapter?.getSurfacePublisher?.bind(host.adapter),
  get readChannels() { return host?.state.readChannels; },
  canRead(op, channel) {
    if (!host) return true;
    const scope = host.state.readChannels?.[op];
    return host.state.reads.includes(op) && (!channel || !scope || scope.includes(channel));
  },
  canWriteOp(op) { return !host || (!host.state.readOnly && host.state.writes?.includes(op)); },
  inputIds, outputIds, liveConsole, liveWrites, previewMode, cachedSettings: liveMetering,
  operationUrl, request, queueTask, getCapabilities, refreshStatus, getFaderProfiles,
  writableStatus, postSetting, invalidateStatus, handleWriteError, showReadError,
  get activeView() { return activeView; },
  get capabilities() { return capabilities; },
  get channels() { return currentChannels; },
  get cachedReady() { return liveMetering && statusValid; },
  get linkEditorOnly() { return linkEditorOnly; },
  get cachedError() { return connection.dataset.state === "error" ? connection.textContent : ""; },
  get cachedRecordedAt() { return cachedRecordedAt; },
  get cachedSettingsVersion() { return cachedSettingsVersion; },
  get firmware() { return deviceFirmware; },
  get ready() { return liveStatusReady; },
  get busy() { return Boolean(settingsTask); },
  get pendingWork() { return [settingsTask, overviewWrite, readInFlight, cachedReadInFlight].filter(Boolean); },
  get presetName() { return preset.textContent; },
  get surfaceMeters() { return surfaceMeters; },
  get surfaceMeterRevision() { return surfaceMeterRevision; },
  get surfaceOnline() { return !pageIsAway && connection.dataset.state === "online"; },
  subscribeSurfaceDisplay(listener) {
    surfaceDisplayListeners.add(listener);
    return () => surfaceDisplayListeners.delete(listener);
  },
  get targetIdentity() {
    if (pageIsAway || connection.dataset.state === "error" ||
        (host && (host.transitioning || !host.state.connected))) return null;
    return JSON.stringify([location.origin, host?.state.deviceId, host?.state.identity, host?.state.target]);
  },
  selectView(view) {
    activeView = view;
  },
  refreshPreview() {
    if (liveConsole || activeView !== "overview") return;
    statusValid = false;
    scheduleRead(0);
    for (const card of cards.values()) renderControls(card);
  },
  discardGainDrafts() {
    for (const card of cards.values()) {
      card.draft = undefined;
      setFeedback(card, "", "");
      renderControls(card);
    }
  },
};

function bindOfflineSettings(name, mount) {
  const launcher = document.querySelector(`#open-offline-${name}`);
  const panel = document.querySelector(`#offline-${name}`);
  if (!launcher || !panel) return;
  launcher.hidden = false;
  let mounted;
  let loading;
  function close() {
    mounted.destroy();
    mounted = undefined;
    panel.hidden = true;
    launcher.setAttribute("aria-expanded", "false");
  }
  async function open() {
    if (mounted) return mounted;
    if (loading) return loading;
    launcher.disabled = true;
    loading = mount(panel).then(result => {
      mounted = result;
      panel.hidden = false;
      launcher.setAttribute("aria-expanded", "true");
      return result;
    }).catch(() => {
      panel.textContent = t("Could not load this view.");
      panel.hidden = false;
    }).finally(() => {
      loading = undefined;
      launcher.disabled = false;
    });
    return loading;
  }
  launcher.addEventListener("click", () => {
    if (!mounted) { void open(); return; }
    if (panel.querySelector("[data-fader-draft], [data-surface-draft]") && !window.confirm(t("Discard unapplied changes?"))) return;
    close();
  });
  return { open, close, get visible() { return Boolean(mounted); } };
}

if (!host || host.state.connected) syncSettings = mountSettings(consoleDevice, channelTabs);
else {
  const tools = document.querySelector("#console-tools");
  tools.classList.add("shell");
  const shortcuts = document.querySelector("#offline-shortcuts");
  shortcuts.after(tools);
  const disconnected = {
    describe: () => ({ deviceId: null, identity: null, label: t("No DSP connected"), channels: [] }),
    capture: async () => { throw new Error(t("No DSP connected")); },
    disarm() {},
  };
  bindOfflineSettings("faders", async panel => {
    const [{ mountFaders }, profiles] = await Promise.all([import("./settings-faders.js"), getFaderProfiles()]);
    return { destroy: mountFaders(panel, disconnected, profiles) };
  });
  const offlineSurfaces = bindOfflineSettings("surfaces", async panel => {
    const [{ mountSurfaceLibrary }, profiles] = await Promise.all([import("./surface-library.js"), getFaderProfiles()]);
    return mountSurfaceLibrary(panel, { runtime: disconnected, readProfile: () => profiles.read().profile,
      getSurfacePublisher: consoleDevice.getSurfacePublisher,
      display: widget => ({ available: widget.source === "online", value: false }) });
  });
  mountSurfaceShortcuts([shortcuts], async (id, shortcut) => {
    const wasOpen = offlineSurfaces.visible;
    const library = await offlineSurfaces.open();
    if (!library) return;
    const restore = () => {
      if (!wasOpen) offlineSurfaces.close();
      shortcut.focus({ preventScroll: true });
    };
    if (!library.openShortcut(id, restore)) restore();
  });
}

function showAssistantDevice() {
  const label = document.getElementById("assistant-device");
  if (label) label.textContent = [host?.state.label, deviceFirmware].filter(Boolean).join(" · ") || t("No DSP connected");
}

async function openAssistant() {
  await liveStatusReady;
  if (linkEditorOnly) return;
  showAssistantDevice();
  const [{ createAssistantDevice }, { mountAssistant }, { createAssistantFaders }, { createFaderRuntime }, profiles] = await Promise.all([
    import("./assistant-device.js"), import("./assistant-panel.js"), import("./assistant-faders.js"),
    import("./fader-runtime.js"), getFaderProfiles(),
  ]);
  if (syncSettings.faderOptions) {
    const runtime = createFaderRuntime(consoleDevice, { ...syncSettings.faderOptions,
      isCurrent: () => consoleDevice.targetIdentity !== null && !linkEditorOnly });
    assistantFaders = createAssistantFaders({ profiles, runtime, translate: t });
  }
  const device = createAssistantDevice({
    async status() {
      const channels = await refreshStatus();
      return { firmware: deviceFirmware, channels: [...channels.values()] };
    },
    async capabilities() {
      await getCapabilities();
      return capabilities;
    },
    read: (operation, query) => request(operationUrl(operation, query)),
    canRead: consoleDevice.canRead,
    canWrite: () => writableStatus() && (Boolean(host) || deviceFirmware !== "DSP408 V0104"),
    identity: () => host?.transitioning ? null :
      JSON.stringify([location.origin, host?.state.deviceId, host?.state.identity, host?.state.target, host?.state.transport]),
    queue: queueTask,
    async postSetting(...args) {
      try { return await postSetting(...args); }
      catch (error) { handleWriteError(error); throw error; }
    },
    translate: t,
  });
  mountAssistant({ device, faders: assistantFaders });
}

if ((!host || host.state.connected) && document.querySelector("#view-assistant")) void openAssistant();

if (host?.state.connected) {
  document.querySelector("#host-connection").addEventListener("disconnecting", event => {
    if (writing || overviewWrite || settingsTask ||
        ((Array.from(cards.values()).some(card => card.draft !== undefined) || syncSettings.hasDrafts?.()) && !window.confirm(t("Discard unapplied changes?")))) event.preventDefault();
  });
}
