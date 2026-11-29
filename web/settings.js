import { t } from "./i18n.js";
import { channelLabel, feedback, option, status } from "./settings-fields.js";

export function mountSettings(device) {
  const { inputIds, outputIds, liveConsole, liveWrites, request,
    operationUrl, refreshStatus, getCapabilities, showReadError, writableStatus } = device;
  const navigation = document.querySelector(".view-nav");
  const views = Array.from(navigation.querySelectorAll("button[data-view]"));
  if (device.host) {
    document.querySelector("#nav-routing").hidden = !device.canRead("matrix-json");
    document.querySelector("#nav-crossover").hidden = !device.canRead("crossovers-json");
    document.querySelector(".diagnostic-links").hidden = true;
    document.querySelector("#open-presets").disabled = !device.canRead("active-preset-slot") && !device.canRead("presets-json") &&
      !device.canWriteOp("preset-store") && !device.canWriteOp("preset-recall");
  }
  const channelSelect = document.querySelector("#channel-select");
  const channelControls = document.querySelector("#channel-controls");
  const routingControls = document.querySelector("#routing-controls");
  const crossoverControls = document.querySelector("#crossover-controls");
  const crossoverSelection = { channel: outputIds[0] };
  const diagnosticControls = document.querySelector("#diagnostic-controls");
  let revision = 0;
  const statusUpdates = new Set();

  function beginView() {
    statusUpdates.clear();
    return ++revision;
  }

  function onStatusUpdate(update) {
    statusUpdates.add(update);
    return () => statusUpdates.delete(update);
  }

  function settingSupported(op, channel) {
    if (liveConsole && !liveWrites) return false;
    const channels = device.capabilities?.write_channels?.[`--set-${op}`];
    return Array.isArray(channels) && channels.includes(channel);
  }

  function firImportSupported(channel, requireCurrent = true) {
    const channels = device.capabilities?.fir_import_channels;
    return (!requireCurrent || writableStatus()) && Array.isArray(channels) && channels.includes(channel);
  }

  function settingRead(op, params) {
    return request(operationUrl(op, params));
  }

  async function readText(op, params) {
    const data = await settingRead(op, params);
    if (typeof data?.text !== "string" || !data.text.endsWith("\n")) {
      throw new Error(t("Invalid text response from the DSP"));
    }
    return data.text.slice(0, -1);
  }

  function checkFirmware(firmware) {
    if (typeof firmware !== "string" || !firmware || (device.firmware && firmware !== device.firmware)) {
      const error = new Error(t("DSP firmware does not match the last device status reading"));
      showReadError(error);
      throw error;
    }
  }

  async function readStructured(op, params) {
    const data = await settingRead(op, params);
    checkFirmware(data?.firmware);
    return data;
  }

  function sameView(token) {
    return token === revision;
  }

  function updateChannelLabels(channels) {
    for (const child of channelSelect.options) {
      const label = channelLabel(channels, child.value);
      if (child.textContent !== label) child.textContent = label;
    }
  }

  async function readDeviceStatus(options) {
    try {
      if (!liveConsole && !device.capabilities) await getCapabilities();
      const channels = await refreshStatus(options);
      updateChannelLabels(channels);
      return channels;
    } catch (error) {
      if (!device.cachedSettings) showReadError(error);
      throw error;
    }
  }

  function discardPresetDrafts() {
    channelControls.replaceChildren();
    routingControls.replaceChildren();
    crossoverControls.replaceChildren();
    device.discardGainDrafts();
  }

  function refreshPresetView() {
    const active = device.activeView;
    if (active === "channel" || active === "routing" || active === "crossover") void showView(active);
  }

  const settings = {
    discardCrossoverReadback() { crossoverControls.replaceChildren(); },
    openCrossovers(channel) { openView("crossover", () => { crossoverSelection.channel = channel; }); },
    beginView, sameView, onStatusUpdate, settingSupported, firImportSupported, settingRead, readText, readStructured,
    updateChannelLabels, readDeviceStatus, discardPresetDrafts, refreshPresetView,
  };
  let formsReady;
  let forms;
  let diagnostics;
  function loadForms() {
    formsReady ??= import("./settings-forms.js")
      .then(({ createSettingForms }) => {
        forms = createSettingForms(device, settings);
        return forms;
      })
      .catch((error) => {
        formsReady = undefined;
        throw error;
      });
    return formsReady;
  }

  const viewRoots = { channel: channelControls, routing: routingControls, crossover: crossoverControls, diagnostics: diagnosticControls };
  const loadViews = {
    async channel() {
      const [{ createChannelView }, forms] = await Promise.all([import("./settings-channel.js"), loadForms()]);
      return createChannelView(device, settings, forms, channelSelect, channelControls);
    },
    async routing() {
      const [{ createRoutingView }, forms] = await Promise.all([import("./settings-routing.js"), loadForms()]);
      return createRoutingView(device, settings, forms, routingControls);
    },
    async crossover() {
      const [{ createCrossoverView }, forms] = await Promise.all([import("./settings-crossover.js"), loadForms()]);
      return createCrossoverView(device, settings, forms, crossoverControls, crossoverSelection);
    },
    async diagnostics() {
      const { createDiagnosticsView } = await import("./settings-diagnostics.js");
      diagnostics = createDiagnosticsView(device, settings, diagnosticControls);
      return diagnostics.show;
    },
  };
  const loadedViews = new Map();

  let renderedView;
  async function showView(name, afterRender) {
    renderedView = undefined;
    const token = beginView();
    const root = viewRoots[name];
    if (!root) return;
    if (!loadedViews.has(name)) {
      root.replaceChildren();
      feedback(status(root), "pending", t("Loading view…"));
      loadedViews.set(name, loadViews[name]());
    }
    try {
      const show = await loadedViews.get(name);
      if (sameView(token)) {
        show();
        renderedView = name;
        afterRender?.();
      }
    } catch {
      loadedViews.delete(name);
      if (sameView(token)) {
        root.replaceChildren();
        feedback(status(root), "error", t("Could not load this view."));
      }
    }
  }

  function canLeaveView(view) {
    const messages = { channel: t("Discard unapplied changes to this channel?"),
      routing: t("Discard unapplied routing changes?"), crossover: t("Discard unapplied crossover changes?") };
    return !messages[view] || !forms?.hasDrafts(viewRoots[view]) || window.confirm(messages[view]);
  }

  function openView(next, afterRender) {
    if (next !== device.activeView && !canLeaveView(device.activeView)) return;
    const pinnedTop = Number.parseFloat(getComputedStyle(navigation).insetBlockStart);
    if (navigation.getBoundingClientRect().top <= pinnedTop + 1) {
      navigation.parentElement.scrollIntoView({ block: "start" });
    }
    if (next === device.activeView) {
      if (afterRender) {
        if (renderedView === next) afterRender();
        else void showView(next, afterRender);
      }
      return;
    }
    viewRoots[device.activeView]?.closest("dialog[open]")?.close();
    device.selectView(next);
    for (const tab of views) {
      const active = tab.dataset.view === next;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
      if (active) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    device.refreshPreview();
    void showView(next, afterRender);
  }

  for (const nav of views) {
    nav.addEventListener("click", () => openView(nav.dataset.view));
  }
  document.querySelector("#open-presets")?.addEventListener("click", () => {
    openView("diagnostics", () => diagnostics.openPresets());
  });
  channelSelect.append(...[...inputIds, ...outputIds].map((id) => option(id)));
  let selectedChannel = channelSelect.value;
  document.querySelector("#view-overview").addEventListener("click", (event) => {
    const button = event.target.closest(".channel-name button");
    if (!button) return;
    selectedChannel = button.closest(".channel").dataset.channel;
    channelSelect.value = selectedChannel;
    openView("channel");
    channelSelect.focus();
  });
  channelSelect.addEventListener("change", () => {
    if (channelSelect.value === selectedChannel) return;
    if (!canLeaveView("channel")) {
      channelSelect.value = selectedChannel;
      return;
    }
    selectedChannel = channelSelect.value;
    void showView("channel");
  });
  function sync() {
    updateChannelLabels(device.channels);
    for (const update of statusUpdates) update();
    const view = viewRoots[device.activeView];
    if (view) forms?.enableForms(view);
  }
  sync.hasDrafts = () => {
    const view = viewRoots[device.activeView];
    return Boolean(document.querySelector("dialog[open] .eq-band-list .draft, dialog[open] .eq-point.draft") || view && (forms?.hasDrafts(view) || view.querySelector("[data-preset-draft]")?.value));
  };
  return sync;
}
