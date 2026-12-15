import { mappingRead, readMappingValue } from "./fader-codecs.js";
import { policyOperation } from "./mapping-parameters.js";
import { createFaderRuntime } from "./fader-runtime.js";
import { language, t } from "./i18n.js";
import { button, element, feedback, status } from "./settings-fields.js";
import { createSurfaceReadCache, surfaceDisplay } from "./surface-display.js";
import { compileSurface } from "./surface-layout.js";
import { mountSurfacePlayer } from "./surface-panel.js";

const idPattern = /^[a-z0-9][a-z0-9-]{0,23}$/;
const channelPattern = /^(?:In[A-D]|Out[1-8])$/;
const settingsVersion = /^[1-9][0-9]{0,18}$/;
const liveFirmware = "FIR408 V0113P";
const messages = {
  "Surface": "Oberfläche",
  "DSP functions": "DSP-Funktionen",
  "Some assigned functions are unavailable.": "Einige der zugewiesenen Funktionen sind nicht verfügbar.",
  "This function is no longer available. Reload the page to check your assignments.":
    "Diese Funktion ist nicht mehr verfügbar. Lade die Seite neu, um deine Zuweisungen zu prüfen.",
  "Loading your surfaces…": "Deine Oberflächen werden geladen …",
  "No surfaces are assigned to your account.": "Deinem Konto sind keine Oberflächen zugewiesen.",
  "Some assigned surfaces are unavailable.": "Einige der zugewiesenen Oberflächen sind nicht verfügbar.",
  "Could not load your surfaces.": "Deine Oberflächen konnten nicht geladen werden.",
  "Reading DSP status…": "DSP-Status wird gelesen …",
  "The DSP is unavailable.": "Der DSP ist nicht verfügbar.",
  "Invalid DSP response.": "Ungültige DSP-Antwort.",
  "Duplicate DSP channel.": "DSP-Kanal doppelt vorhanden.",
  "This surface is no longer available. Reload the page to check your assignments.":
    "Diese Oberfläche ist nicht mehr verfügbar. Lade die Seite neu, um deine Zuweisungen zu prüfen.",
  "Live control requires synchronized settings from a FIR408 V0113P over LAN.":
    "Die Live-Steuerung benötigt synchronisierte Einstellungen eines FIR408 V0113P über LAN.",
};
const tr = message => language === "de" ? messages[message] : message;

function readAssignedSurface(item) {
  if (typeof item?.id !== "string" || !idPattern.test(item.id) ||
      typeof item.device !== "string" || !idPattern.test(item.device) ||
      typeof item.revision !== "string" || !/^[0-9a-f]{64}$/.test(item.revision) ||
      !Array.isArray(item.widgets) || typeof item.channels !== "string" ||
      !Number.isFinite(item.min_gain) || !Number.isFinite(item.max_gain) ||
      item.min_gain < -60 || item.max_gain > 12 || item.min_gain > item.max_gain) {
    throw new Error("Invalid surface assignment.");
  }
  const json = item.surface ?? item.surface_json;
  const compiled = compileSurface(typeof json === "string" ? JSON.parse(json) : json);
  const allowedWidgets = new Set(item.widgets);
  const knownWidgets = new Set(compiled.widgets.map(widget => widget.id));
  const channels = item.channels === "*" ? null : new Set(item.channels.split(","));
  if (compiled.surface.id !== item.id || (compiled.requiredDevice !== null && compiled.requiredDevice !== item.device) ||
      item.widgets.some(id => !knownWidgets.has(id)) || (channels && [...channels].some(id => !channelPattern.test(id)))) {
    throw new Error("Invalid surface assignment.");
  }
  const allowsChannel = id => channelPattern.test(id) && (!channels || channels.has(id));
  const targetAllowed = target => allowsChannel(target.channel) && (!target.input || allowsChannel(target.input));
  const targets = new Set(compiled.mapping.profile.bindings.filter(targetAllowed)
    .map(binding => binding.channel + "/" + policyOperation(binding)));
  const policy = compiled.policy.filter(rule => allowedWidgets.has(rule.widget) &&
    targets.has(rule.channel + "/" + rule.operation)).map(rule =>
    rule.operation === "gain" ? { ...rule, min: Math.max(rule.min, item.min_gain), max: Math.min(rule.max, item.max_gain) } : rule);
  for (const widget of compiled.widgets) {
    if (widget.channel && !targetAllowed(widget)) allowedWidgets.delete(widget.id);
  }
  return { ...item, compiled: { ...compiled, policy }, name: compiled.surface.name, widgets: compiled.widgets,
    bindings: compiled.mapping.profile.bindings, allowedWidgets, allowsChannel, policy };
}

function channelRows(data, allowsChannel) {
  if (typeof data?.firmware !== "string" || !data.firmware || !Array.isArray(data.channels)) {
    throw new Error(tr("Invalid DSP response."));
  }
  const rows = new Map();
  for (const row of data.channels) {
    if (typeof row?.id !== "string" || !allowsChannel(row.id)) continue;
    if (rows.has(row.id)) throw new Error(tr("Duplicate DSP channel."));
    rows.set(row.id, row);
  }
  return rows;
}

function connectSurface(root, notice, record, api, onUnauthorized, workspace) {
  const { allowedWidgets, allowsChannel, bindings, policy } = record;
  const controller = new AbortController();
  const isCurrent = () => !controller.signal.aborted;
  // OpenWrt uhttpd does not forward arbitrary headers to CGI. The server
  // checks these selectors against the signed-in user's current grants.
  const prefix = `/devices/${record.device}/surfaces/${record.id}/${record.revision}/`;
  const visibleWidgets = record.widgets.filter(widget => allowedWidgets.has(widget.id));
  const wantsMeters = visibleWidgets.some(widget => widget.type === "meter" || widget.source === "clip");
  const state = { online: false, firmware: undefined, channels: new Map(), meters: new Map() };
  let runtime, runtimeKey, timer, player, polling;
  let nextSettings = 0;
  let queued = 0;
  let metersUnavailable = false;
  let device, revision;
  const reads = new Set(["links-json", "peq-json", "matrix-json", "gates-json", "input-compressors-json", "limiters-json"]);
  const cache = createSurfaceReadCache({ isCurrent, notify: () => player?.sync(),
    async readStructured(operation, params) {
      const expected = revision;
      const raw = await readStructured(operation, params);
      if (raw?.firmware !== state.firmware || raw.settings_version !== expected || expected !== revision) {
        throw new Error(tr("Invalid DSP response."));
      }
      return raw;
    },
  });

  async function readStructured(operation, params) {
    if (!reads.has(operation) || (operation === "peq-json" && !allowsChannel(params?.channel))) {
      throw new Error(tr("Invalid DSP response."));
    }
    const query = operation === "peq-json" ? "?" + new URLSearchParams({ channel: params.channel }) : "";
    return request(operation + query);
  }

  state.valueFor = widget => {
    if (!isCurrent() || !state.online || !allowedWidgets.has(widget.id)) return;
    const source = device && mappingRead(device, widget);
    if (!source) return;
    const raw = source.operation === "status" ? { channels: [...state.channels.values()] } :
      revision && cache.read(source, revision, { periodic: false });
    return raw ? readMappingValue(device, widget, raw) : undefined;
  };

  async function request(operation, { body, method, signal, widgetId, validateFaderBinding } = {}) {
    const binding = method === "POST";
    if (!isCurrent() || (binding && (!allowedWidgets.has(widgetId) || !idPattern.test(widgetId) || !validateFaderBinding))) {
      throw new DOMException("The surface is no longer selected.", "AbortError");
    }
    validateFaderBinding?.();
    const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(binding ? 15000 : 6000), ...(signal ? [signal] : [])]);
    const target = binding ? `${widgetId}/${operation}` : operation;
    try {
      return await api(prefix + target, body, { signal: requestSignal, validateFaderBinding });
    } catch (error) {
      if (isCurrent() && error.httpStatus === 401) onUnauthorized();
      throw error;
    }
  }

  function updateRuntime(firmware, ready) {
    const ids = [...state.channels.keys()].sort();
    const key = JSON.stringify([record.revision, firmware, ready, ids]);
    if (runtimeKey === key) return;
    runtime?.disarm();
    runtimeKey = key;
    runtime = undefined;
    cache.clear();
    device = {
      deviceId: record.device, targetIdentity: key, firmware, cachedSettings: true,
      inputIds: ids.filter(id => id.startsWith("In")), outputIds: ids.filter(id => id.startsWith("Out")),
      channels: state.channels, matrixInputIds: ["InA", "InB", "InC", "InD"],
      canRead: (operation, channel) => allowsChannel(channel) && reads.has(operation),
      operationUrl: operation => operation,
      writableStatus: () => isCurrent() && runtimeKey === key,
      async request(operation, options) {
        const data = await request(operation, options);
        if (operation === "cached-status" && data.state === "ready" && data.status?.firmware === firmware) {
          revision = data.settings_version;
          state.channels = channelRows(data.status, allowsChannel);
          device.channels = state.channels;
          player.sync();
        }
        return data;
      },
      async queueTask(work) {
        queued++;
        try {
          await polling;
          return await work();
        } finally {
          queued--;
        }
      },
    };
    if (!ready) return;
    const writable = bindings.filter(binding => policy.some(rule =>
      rule.channel === binding.channel && rule.operation === policyOperation(binding)));
    runtime = createFaderRuntime(device, {
      isCurrent: () => isCurrent() && runtimeKey === key,
      settingSupported: (operation, channel) => writable.some(binding =>
        binding.channel === channel && mappingRead(device, binding)?.write === operation),
      readStructured,
      onSnapshot(rows, limiters, payloads) {
        for (const [key, raw] of payloads) {
          if (key !== "status") cache.remember(key, raw, revision);
        }
        player.sync();
      },
    });
  }

  async function refreshSettings() {
    const cache = await request("cached-status").catch(error => {
      if (!isCurrent() || error.httpStatus === 401) throw error;
      return null;
    });
    const cached = cache?.state === "ready" && cache.status?.firmware === liveFirmware &&
      typeof cache.settings_version === "string" && settingsVersion.test(cache.settings_version);
    const snapshot = cached ? cache.status : await request("status");
    if (!isCurrent()) return;
    state.channels = channelRows(snapshot, allowsChannel);
    state.meters = state.meters.size && !metersUnavailable ? state.meters : state.channels;
    state.online = true;
    state.firmware = snapshot.firmware;
    revision = cached ? cache.settings_version : undefined;
    updateRuntime(snapshot.firmware, cached);
    device.channels = state.channels;
    const unavailable = policy.length && !cached;
    feedback(notice, unavailable ? "error" : "",
      unavailable ? tr("Live control requires synchronized settings from a FIR408 V0113P over LAN.") : "");

  }

  async function poll() {
    if (!isCurrent() || document.hidden || queued) return;
    try {
      if (Date.now() >= nextSettings) {
        try {
          await refreshSettings();
        } finally {
          nextSettings = Date.now() + 3000;
        }
      }
      if (isCurrent() && state.online && wantsMeters && !metersUnavailable && !queued) {
        try {
          const sample = await request("live-meters");
          state.meters = sample.firmware === state.firmware ? channelRows(sample, allowsChannel) : new Map();
        } catch (error) {
          metersUnavailable = error.httpStatus === 404 || error.httpStatus === 405;
          state.meters = metersUnavailable ? state.channels : new Map();
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      state.online = false;
      state.meters = new Map();
      revision = undefined;
      cache.clear();
      updateRuntime(undefined, false);
      let message = "The DSP is unavailable.";
      if (error.httpStatus === 403) message = record.mountFunction
        ? "This function is no longer available. Reload the page to check your assignments."
        : "This surface is no longer available. Reload the page to check your assignments.";
      feedback(notice, "error", tr(message));
    }
    if (isCurrent()) player.sync();
  }

  function schedule() {
    polling = poll();
    void polling.finally(() => {
      if (isCurrent()) timer = setTimeout(schedule, wantsMeters ? 500 : 1500);
    });
  }

  if (record.mountFunction) {
    player = record.mountFunction(root, record, state, () => runtime);
  } else {
    player = mountSurfacePlayer(root, { ...workspace, compiled: record.compiled, allowedWidgets,
      display: widget => surfaceDisplay(widget, state),
      runtime: {
        describe: () => runtime?.describe() ?? { deviceId: null, identity: null, label: record.device },
        capture: (...args) => runtime.capture(...args), preview: (...args) => runtime.preview(...args),
        apply: (...args) => runtime.apply(...args), disarm: () => runtime?.disarm(),
      },
    });
  }
  feedback(notice, "pending", tr("Reading DSP status…"));
  schedule();
  return () => {
    controller.abort();
    runtime?.disarm();
    cache.clear();
    clearTimeout(timer);
    player.destroy();
  };
}

export async function mountSurfaceOperator(root, { api, session, onUnauthorized, heading } = {}) {
  const controller = new AbortController();
  const records = new Map();
  const content = element("div", "surface-workspace-content");
  const notices = element("div", "account-surface-notices");
  const deviceNotice = status(notices, "control-feedback surface-operation-status");
  const picker = element("div", "account-surface-picker");
  const select = element("select");
  select.id = "operator-surface-select";
  const surfaces = element("div", "surface-shortcut-tiles");
  surfaces.setAttribute("role", "group");
  surfaces.setAttribute("aria-label", tr("Surface"));
  const functions = element("label");
  functions.append(element("span", "", tr("DSP functions")), select);
  picker.append(surfaces, functions);
  const fullscreenToggle = button("");
  function syncFullscreen() {
    fullscreenToggle.textContent = t(document.fullscreenElement ? "Exit full screen" : "Full screen");
    fullscreenToggle.dataset.icon = document.fullscreenElement ? "collapse" : "expand";
  }
  syncFullscreen();
  fullscreenToggle.hidden = !document.fullscreenEnabled;
  document.addEventListener("fullscreenchange", syncFullscreen, { signal: controller.signal });
  fullscreenToggle.addEventListener("click", async () => {
    fullscreenToggle.disabled = true;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      feedback(catalogNotice, "error", t("Full screen unavailable"));
    } finally {
      fullscreenToggle.disabled = false;
    }
  }, { signal: controller.signal });
  const assignmentNotice = status(notices);
  const catalogNotice = status(notices);
  root.replaceChildren(notices, content);

  let disconnect;
  function destroy() {
    controller.abort();
    disconnect?.();
  }

  function unauthorized() {
    destroy();
    onUnauthorized?.();
  }

  let selectedId;
  function openSelected(id) {
    const record = records.get(id);
    if (!record || selectedId === id) return;
    disconnect?.();
    selectedId = id;
    syncSelection();
    heading.textContent = record.name;
    heading.closest("section").dataset.surfaceWorkspace = "";
    disconnect = connectSurface(content, deviceNotice, record, api, unauthorized, {
      fullscreenToggle,
    });
  }

  window.addEventListener("pagehide", destroy, { once: true, signal: controller.signal });
  select.addEventListener("change", () => openSelected(select.value), { signal: controller.signal });

  function syncSelection() {
    select.value = records.get(selectedId)?.mountFunction ? selectedId : "";
    for (const tile of surfaces.children) {
      if (tile.dataset.surfaceId === selectedId) tile.setAttribute("aria-current", "true");
      else tile.removeAttribute("aria-current");
    }
  }

  function showChoices() {
    if (!records.size) return;
    if (records.size > 1) {
      const counts = new Map();
      for (const { name } of records.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
      const placeholder = new Option(tr("DSP functions"), "");
      placeholder.hidden = placeholder.disabled = true;
      select.replaceChildren(placeholder);
      surfaces.replaceChildren();
      for (const { id, name, choiceDetail, mountFunction } of records.values()) {
        const title = counts.get(name) > 1 ? name + " · " + (choiceDetail ?? id) : name;
        if (mountFunction) {
          select.add(new Option(title, id));
        } else {
          const tile = button(title, "button", "surfaces");
          tile.dataset.surfaceId = id;
          tile.addEventListener("click", () => openSelected(id));
          surfaces.append(tile);
        }
      }
      functions.hidden = select.options.length === 1;
      surfaces.hidden = !surfaces.childElementCount;
      heading.hidden = true;
      heading.after(picker);
    }
    if (!selectedId) openSelected(records.keys().next().value);
    else syncSelection();
  }

  if (Array.isArray(session?.functions) && session.functions.length) {
    const { readAssignedFunction } = await import("./operator-functions.js");
    if (controller.signal.aborted) return { destroy };
    session.functions.forEach((entry, index) => {
      const record = readAssignedFunction(entry, index, session.recipient_revision);
      if (record) records.set(record.id, record);
    });
    if (records.size < session.functions.length) feedback(assignmentNotice, "error", tr("Some assigned functions are unavailable."));
    showChoices();
  }

  feedback(catalogNotice, "pending", tr("Loading your surfaces…"));
  try {
    const catalog = await api("/account/surfaces", undefined, { signal: controller.signal });
    if (controller.signal.aborted) return { destroy };
    if (!Array.isArray(catalog.surfaces)) throw new Error("Invalid surface catalog.");
    const before = records.size;
    for (const entry of catalog.surfaces) {
      try {
        const record = readAssignedSurface(entry);
        records.set(record.id, record);
      } catch { /* Continue with usable assignments. */ }
    }
    if (records.size - before !== catalog.surfaces.length) {
      feedback(catalogNotice, "error", tr("Some assigned surfaces are unavailable."));
    } else {
      feedback(catalogNotice, "", records.size || session?.manage_accounts === true ? "" : tr("No surfaces are assigned to your account."));
    }
    showChoices();
  } catch (error) {
    if (!controller.signal.aborted) {
      if (error.httpStatus === 401) unauthorized();
      else feedback(catalogNotice, "error", tr("Could not load your surfaces."));
    }
  }
  return { destroy };
}
