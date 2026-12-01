import { createFaderRuntime } from "./fader-runtime.js";
import { language, t } from "./i18n.js";
import { button, element, feedback, status } from "./settings-fields.js";
import { surfaceDisplay } from "./surface-display.js";
import { compileSurface } from "./surface-layout.js";
import { mountSurfacePlayer } from "./surface-panel.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

const idPattern = /^[a-z0-9][a-z0-9-]{0,23}$/;
const channelPattern = /^(?:In[A-D]|Out[1-8])$/;
const settingsVersion = /^[1-9][0-9]{0,18}$/;
const liveFirmware = "FIR408 V0113P";
const messages = {
  "Surface": "Oberfläche",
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
  const policy = compiled.policy.filter(rule => allowedWidgets.has(rule.widget) && allowsChannel(rule.channel)).map(rule =>
    rule.operation === "gain" ? { ...rule, min: Math.max(rule.min, item.min_gain), max: Math.min(rule.max, item.max_gain) } : rule);
  return { ...item, compiled: { ...compiled, policy }, allowedWidgets, allowsChannel };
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
  const { compiled, allowedWidgets, allowsChannel } = record;
  const controller = new AbortController();
  const isCurrent = () => !controller.signal.aborted;
  const prefix = `/devices/${record.device}/`;
  const headers = { "X-DSP408-Surface": record.id, "X-DSP408-Surface-Revision": record.revision };
  const visibleWidgets = compiled.widgets.filter(widget => allowedWidgets.has(widget.id));
  const wantsMeters = visibleWidgets.some(widget => widget.type === "meter" || widget.source === "clip");
  const wantsLimiters = visibleWidgets.some(widget => widget.type === "value" && widget.parameter === "limiter-threshold");
  const state = { online: false, firmware: undefined, channels: new Map(), meters: new Map(), limiters: new Map() };
  let runtime, runtimeKey, timer, player, polling;
  let nextSettings = 0;
  let queued = 0;
  let metersUnavailable = false;
  let limiterVersion;

  async function request(operation, { body, method, signal, widgetId, validateFaderBinding } = {}) {
    const binding = method === "POST";
    if (!isCurrent() || (binding && (!allowedWidgets.has(widgetId) || !validateFaderBinding))) {
      throw new DOMException("The surface is no longer selected.", "AbortError");
    }
    validateFaderBinding?.();
    const requestSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(binding ? 15000 : 6000), ...(signal ? [signal] : [])]);
    const requestHeaders = binding ? { ...headers, "X-DSP408-Surface-Widget": widgetId } : headers;
    try {
      return await api(prefix + operation, body, { headers: requestHeaders, signal: requestSignal, validateFaderBinding });
    } catch (error) {
      if (isCurrent() && error.httpStatus === 401) onUnauthorized();
      throw error;
    }
  }

  function rememberLimiters(data) {
    state.limiters = new Map(data.outputs?.filter(row => allowsChannel(row?.channel)).map(row => [row.channel, row]));
    limiterVersion = data.settings_version;
  }

  function updateRuntime(firmware, ready) {
    const ids = [...state.channels.keys()].sort();
    const key = JSON.stringify([record.revision, firmware, ready, ids]);
    if (runtimeKey === key) return;
    runtime?.disarm();
    runtimeKey = key;
    if (!ready) {
      runtime = undefined;
      return;
    }
    const device = {
      deviceId: record.device, targetIdentity: key, firmware, cachedSettings: true,
      inputIds: ids.filter(id => id.startsWith("In")), outputIds: ids.filter(id => id.startsWith("Out")),
      channels: state.channels,
      canRead: (operation, channel) => allowsChannel(channel) && (operation === "links-json" || operation === "limiters-json"),
      operationUrl: operation => operation,
      writableStatus: () => isCurrent() && runtimeKey === key,
      async request(operation, options) {
        const data = await request(operation, options);
        if (operation === "cached-status" && data.state === "ready" && data.status?.firmware === firmware) {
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
    runtime = createFaderRuntime(device, {
      isCurrent: () => isCurrent() && runtimeKey === key,
      settingSupported: (operation, channel) => compiled.policy.some(rule => rule.channel === channel && rule.operation === operation),
      async readStructured(operation) {
        const data = await request(operation);
        if (operation === "limiters-json") {
          rememberLimiters(data);
          player.sync();
        }
        return data;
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
    updateRuntime(snapshot.firmware, cached);
    const unavailable = compiled.policy.length && !cached;
    feedback(notice, unavailable ? "error" : "",
      unavailable ? tr("Live control requires synchronized settings from a FIR408 V0113P over LAN.") : "");
    if (wantsLimiters && cached && limiterVersion !== cache.settings_version) {
      try {
        const limiters = await request("limiters-json");
        if (limiters.firmware === snapshot.firmware && limiters.settings_version === cache.settings_version) rememberLimiters(limiters);
        else state.limiters = new Map();
      } catch {
        state.limiters = new Map();
      }
    } else if (!cached) {
      state.limiters = new Map();
      limiterVersion = undefined;
    }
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
      state.limiters = new Map();
      limiterVersion = undefined;
      updateRuntime(undefined, false);
      const message = error.httpStatus === 403 ? "This surface is no longer available. Reload the page to check your assignments." :
        "The DSP is unavailable.";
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

  player = mountSurfacePlayer(root, { ...workspace, compiled, allowedWidgets, display: widget => surfaceDisplay(widget, state), runtime: {
    describe: () => runtime?.describe() ?? { deviceId: null, identity: null, label: record.device },
    capture: (...args) => runtime.capture(...args), preview: (...args) => runtime.preview(...args),
    apply: (...args) => runtime.apply(...args), disarm: () => runtime?.disarm(),
  } });
  feedback(notice, "pending", tr("Reading DSP status…"));
  schedule();
  return () => {
    controller.abort();
    clearTimeout(timer);
    player.destroy();
  };
}

export async function mountSurfaceOperator(root, { api, onUnauthorized, sessionTools, sessionStatus } = {}) {
  const controller = new AbortController();
  const records = new Map();
  const toolsHome = sessionTools?.parentElement;
  const statusHome = sessionStatus?.parentElement;
  const dialog = element("dialog", "workspace-dialog surface-workspace");
  dialog.dataset.surfaceWorkspace = "";
  const content = element("div", "surface-workspace-content");
  dialog.append(content);
  const notices = element("div", "account-surface-notices");
  const deviceNotice = status(notices, "control-feedback surface-operation-status");
  const tools = element("div", "account-actions");
  const picker = element("div", "account-surface-picker");
  const select = element("select");
  select.id = "operator-surface-select";
  const label = element("label", "", tr("Surface"));
  label.htmlFor = select.id;
  picker.append(label, select);
  const launcher = button(t("Open control window"));
  // The dialog keeps its fullscreen listener while staff switch surfaces.
  const fullscreenToggle = button(t("Full screen"));
  launcher.hidden = true;
  root.replaceChildren();
  const catalogNotice = status(root);
  root.append(launcher, dialog);

  let disconnect;
  function stopSurface() {
    disconnect?.();
    disconnect = undefined;
    root.prepend(catalogNotice);
    toolsHome?.append(sessionTools);
    statusHome?.append(sessionStatus);
  }

  function destroy() {
    controller.abort();
    stopSurface();
    if (dialog.open) dialog.close();
  }

  function closeWorkspace() {
    stopSurface();
    dialog.close();
    launcher.focus();
  }

  function unauthorized() {
    destroy();
    onUnauthorized?.();
  }

  function openSelected() {
    const record = records.get(select.value);
    if (!record) return;
    const opening = !dialog.open;
    if (opening) {
      notices.prepend(catalogNotice);
      if (sessionTools) tools.append(sessionTools);
      if (sessionStatus) tools.append(sessionStatus);
    }
    disconnect?.();
    dialog.setAttribute("aria-label", record.compiled.surface.name);
    disconnect = connectSurface(content, deviceNotice, record, api, unauthorized, {
      tools, externalStatus: notices, fullscreenToggle, onClose: closeWorkspace,
    });
    if (opening) showWorkspaceDialog(dialog, { toggle: fullscreenToggle });
    dialog.scrollTop = 0;
    content.querySelector("[data-surface-tools-toggle]").focus({ preventScroll: true });
  }

  window.addEventListener("pagehide", destroy, { once: true, signal: controller.signal });
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    closeWorkspace();
  }, { signal: controller.signal });
  launcher.addEventListener("click", openSelected, { signal: controller.signal });
  select.addEventListener("change", openSelected, { signal: controller.signal });

  feedback(catalogNotice, "pending", tr("Loading your surfaces…"));
  try {
    const catalog = await api("/account/surfaces", undefined, { signal: controller.signal });
    if (controller.signal.aborted) return { destroy };
    if (!Array.isArray(catalog.surfaces)) throw new Error("Invalid surface catalog.");
    for (const entry of catalog.surfaces) {
      try {
        const record = readAssignedSurface(entry);
        records.set(record.id, record);
      } catch { /* Continue with usable assignments. */ }
    }
    if (records.size !== catalog.surfaces.length) {
      feedback(catalogNotice, "error", tr("Some assigned surfaces are unavailable."));
    } else {
      feedback(catalogNotice, "", records.size ? "" : tr("No surfaces are assigned to your account."));
    }
    if (records.size) {
      for (const [id, record] of records) {
        const option = element("option", "", record.compiled.surface.name);
        option.value = id;
        select.append(option);
      }
      if (records.size > 1) tools.append(picker);
      launcher.hidden = false;
      openSelected();
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      if (error.httpStatus === 401) unauthorized();
      else feedback(catalogNotice, "error", tr("Could not load your surfaces."));
    }
  }
  return { destroy };
}
