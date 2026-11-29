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
    const noPresets = !device.canRead("active-preset-slot") && !device.canRead("presets-json") &&
      !device.canWriteOp("preset-store") && !device.canWriteOp("preset-recall");
    document.querySelector("#open-presets").disabled = noPresets;
    document.querySelector("#nav-presets").disabled = noPresets;
  }
  const channelPicker = document.querySelector("#shared-channel-picker");
  const channelSelect = document.querySelector("#channel-select");
  const channelIds = [...inputIds, ...outputIds];
  let selectedChannel;
  const channelViews = new Set(["channel", "eq", "crossover", "dynamics"]);
  const channelControls = document.querySelector("#channel-controls");
  const routingControls = document.querySelector("#routing-controls");
  const crossoverControls = document.querySelector("#crossover-controls");
  const eqControls = document.querySelector("#eq-controls");
  const dynamicsControls = document.querySelector("#dynamics-controls");
  const presetControls = document.querySelector("#preset-controls");
  const crossoverSelection = {
    channel: outputIds[0],
    select(channel) {
      this.channel = selectedChannel = channel;
      channelSelect.value = channel;
    },
  };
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

  function syncChannelPicker(view) {
    channelPicker.hidden = !channelViews.has(view) || device.linkEditorOnly;
    if (channelPicker.hidden) return;
    const eligible = view !== "crossover" ? channelIds : channelIds.filter((id) => {
      if (device.host && !device.canRead("crossovers-json", id)) return false;
      return outputIds.includes(id) || device.firmware === "DSP408 V0104" ||
        device.host?.readChannels?.["crossovers-json"]?.includes(id);
    });
    const fallback = view === "crossover" && eligible.includes(crossoverSelection.channel) ?
      crossoverSelection.channel : eligible[0];
    const current = eligible.includes(selectedChannel) ? selectedChannel : fallback;
    channelSelect.replaceChildren(...eligible.map((id) => option(id, channelLabel(device.channels, id))));
    channelSelect.disabled = !eligible.length;
    channelSelect.value = current ?? "";
    if (view === "crossover") crossoverSelection.channel = current;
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
    for (const root of [channelControls, routingControls, eqControls, crossoverControls, dynamicsControls]) root.replaceChildren();
    device.discardGainDrafts();
  }

  function refreshPresetView() {
    const active = device.activeView;
    if (channelViews.has(active) || active === "routing") void showView(active);
  }

  const settings = {
    discardCrossoverReadback() { crossoverControls.replaceChildren(); },
    beginView, sameView, onStatusUpdate, settingSupported, firImportSupported, settingRead, readText, readStructured,
    updateChannelLabels, readDeviceStatus, discardPresetDrafts, refreshPresetView,
  };
  let formsReady;
  let forms;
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

  const viewRoots = { channel: channelControls, routing: routingControls, eq: eqControls, crossover: crossoverControls,
    dynamics: dynamicsControls, presets: presetControls, diagnostics: diagnosticControls };
  const loadViews = {
    async channel() {
      const [{ createChannelView }, forms] = await Promise.all([import("./settings-channel.js"), loadForms()]);
      return createChannelView(device, settings, forms, channelSelect, channelControls);
    },
    async routing() {
      const [{ createRoutingView }, forms] = await Promise.all([import("./settings-routing.js"), loadForms()]);
      return createRoutingView(device, settings, forms, routingControls);
    },
    async eq() {
      const { createEqView } = await import("./settings-eq.js");
      return createEqView(device, settings, channelSelect, eqControls);
    },
    async crossover() {
      const [{ createCrossoverView }, forms] = await Promise.all([import("./settings-crossover.js"), loadForms()]);
      return createCrossoverView(device, settings, forms, crossoverControls, crossoverSelection);
    },
    async diagnostics() {
      const { createDiagnosticsView } = await import("./settings-diagnostics.js");
      return createDiagnosticsView(device, settings, diagnosticControls).show;
    },
    async dynamics() {
      const [{ createDynamicsView }, forms] = await Promise.all([import("./settings-dynamics.js"), loadForms()]);
      return createDynamicsView(device, settings, forms, channelSelect, dynamicsControls);
    },
    async presets() {
      const { createPresetsView } = await import("./settings-diagnostics.js");
      return createPresetsView(device, settings, presetControls);
    },
  };
  const loadedViews = new Map();

  let renderedView;
  let disposeView;
  async function showView(name, afterRender) {
    disposeView?.();
    disposeView = undefined;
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
        disposeView = show();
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

  function hasViewDrafts(view) {
    const root = viewRoots[view];
    return Boolean(root && (forms?.hasDrafts(root) || root.querySelector(".eq-band-list .draft, .eq-point.draft") ||
      root.querySelector("[data-preset-draft]")?.value));
  }

  function canLeaveView(view) {
    const messages = { channel: "Discard unapplied changes to this channel?", routing: "Discard unapplied routing changes?",
      crossover: "Discard unapplied crossover changes?", eq: "Discard unapplied EQ changes?" };
    return !hasViewDrafts(view) || window.confirm(t(messages[view] ?? "Discard unapplied changes?"));
  }

  function openView(next, { channel, afterRender } = {}) {
    const switching = next !== device.activeView;
    if ((switching || channel && channel !== selectedChannel) && !canLeaveView(device.activeView)) return false;
    if (channel) selectedChannel = channel;
    const pinnedTop = Number.parseFloat(getComputedStyle(navigation).insetBlockStart);
    if (switching && navigation.getBoundingClientRect().top <= pinnedTop + 1) {
      navigation.parentElement.scrollIntoView({ block: "start" });
    }
    if (!switching) {
      if (channel) {
        syncChannelPicker(next);
        void showView(next, afterRender);
      } else if (afterRender) {
        if (renderedView === next) afterRender();
        else void showView(next, afterRender);
      }
      return true;
    }
    viewRoots[device.activeView]?.closest("dialog[open]")?.close();
    device.selectView(next);
    for (const tab of views) {
      const active = tab.dataset.view === next;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
      if (active) {
        tab.setAttribute("aria-current", "page");
        if (tab.closest(".view-tabs")) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      } else tab.removeAttribute("aria-current");
    }
    syncChannelPicker(next);
    device.refreshPreview();
    void showView(next, afterRender);
    return true;
  }

  for (const nav of views) {
    nav.addEventListener("click", () => openView(nav.dataset.view));
  }
  document.querySelector("#open-presets").addEventListener("click", () => {
    openView("presets", { afterRender: () => presetControls.querySelector("#presets-panel")?.focus({ preventScroll: true }) });
  });
  document.querySelector("#view-overview").addEventListener("click", (event) => {
    const button = event.target.closest(".channel-name button");
    if (!button) return;
    if (openView("channel", { channel: button.closest(".channel").dataset.channel })) channelSelect.focus();
  });
  channelSelect.addEventListener("change", () => {
    const next = channelSelect.value;
    const view = device.activeView;
    if (view === "crossover") {
      const row = Array.from(crossoverControls.querySelectorAll(".crossover-row"))
        .find((item) => item.getAttribute("aria-controls") === "crossover-editor-" + next);
      if (row) {
        row.click();
        return;
      }
    }
    if (!openView(view, { channel: next })) syncChannelPicker(view);
  });
  function sync() {
    updateChannelLabels(device.channels);
    for (const update of statusUpdates) update();
    const view = viewRoots[device.activeView];
    if (view) forms?.enableForms(view);
  }
  sync.hasDrafts = () => Boolean(document.querySelector("dialog[open] .eq-band-list .draft, dialog[open] .eq-point.draft") ||
    hasViewDrafts(device.activeView));
  return sync;
}
