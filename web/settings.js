import { channelProcessor } from "./settings-dynamics.js";
import { hasDiagnostics, hasScalar, routerFir } from "./settings-capabilities.js";
import { t } from "./i18n.js";
import { button, channelLabel, feedback, status } from "./settings-fields.js";

export function mountSettings(device) {
  const { inputIds, outputIds, liveConsole, liveWrites, request,
    operationUrl, refreshStatus, getCapabilities, showReadError, writableStatus } = device;
  const navigation = document.querySelector(".view-nav");
  const channelTools = document.querySelector("#channel-tools");
  const commonTabs = document.querySelector("#common-tabs");
  const presets = document.querySelector("#open-presets");
  const groups = {
    common: { tabs: commonTabs, view: "overview" },
    inputs: { tabs: document.querySelector("#input-tabs"), channel: inputIds[0], view: "channel" },
    outputs: { tabs: document.querySelector("#output-tabs"), channel: outputIds[0], view: "channel" },
  };
  let group = "common";
  const channelSelection = { get value() { return groups[group].channel; } };
  const channelButtons = new Map();
  for (const [key, ids] of [["inputs", inputIds], ["outputs", outputIds]]) {
    document.querySelector(`#nav-${key}`).disabled = ids.length === 0;
    for (const id of ids) {
      const tab = button(id);
      tab.dataset.channelTab = id;
      tab.setAttribute("aria-controls", "channel-tools");
      groups[key].tabs.append(tab);
      channelButtons.set(id, tab);
    }
  }
  if (device.host) {
    document.querySelector(".diagnostic-links").hidden = true;
  }
  const utilityViews = new Set(["presets", "diagnostics", "assistant"]);
  const channelViews = new Set(["channel", "eq", "crossover", "dynamics"]);
  const channelControls = document.querySelector("#channel-controls");
  const routingControls = document.querySelector("#routing-controls");
  const crossoverControls = document.querySelector("#crossover-controls");
  const eqControls = document.querySelector("#eq-controls");
  const dynamicsControls = document.querySelector("#dynamics-controls");
  const presetControls = document.querySelector("#preset-controls");
  const faderControls = document.querySelector("#fader-controls");
  const surfaceControls = document.querySelector("#surface-controls");
  const crossoverSelection = {
    channel: outputIds[0],
    select(channel) {
      this.channel = groups[group].channel = channel;
      syncNavigation();
      revealTab(channelButtons.get(channel));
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
    for (const [id, tab] of channelButtons) {
      const label = channelLabel(channels, id);
      if (tab.textContent !== label) tab.textContent = label;
    }
  }

  function supportsCrossover(channel) {
    if (!device.canRead("crossovers-json", channel)) return false;
    if (!device.host && !routerFir(device) && device.firmware !== "DSP408 V0104") return false;
    return outputIds.includes(channel) || device.firmware === "DSP408 V0104" ||
      Boolean(device.readChannels?.["crossovers-json"]?.includes(channel));
  }

  function markCurrent(tab, current) {
    if (current) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }

  // Scroll just this button strip. Vertical scroll and keyboard focus belong to the editor.
  function revealTab(tab) {
    if (!tab || !tab.offsetWidth) return;
    const strip = tab.parentElement;
    const item = tab.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
    if (item.left < bounds.left) strip.scrollLeft += item.left - bounds.left;
    else if (item.right > bounds.right) strip.scrollLeft += item.right - bounds.right;
  }

  function syncNavigation() {
    const onlyLinks = device.linkEditorOnly;
    const inChannel = group !== "common";
    const view = device.activeView;
    const utility = utilityViews.has(view);
    const channel = channelSelection.value;
    const channels = [...inputIds, ...outputIds];
    if (device.host) presets.disabled = !device.canRead("active-preset-slot") && !device.canRead("presets-json") &&
      !device.canWriteOp("preset-store") && !device.canWriteOp("preset-recall");
    for (const kind of ["gate", "compressor", "limiter"]) {
      document.querySelector("#nav-" + kind).hidden = !channels.some(id => channelProcessor(device, id, kind));
    }
    document.querySelector("#nav-delay").hidden = !channels.some(id => hasScalar(device, id, "delay", "delay_ms"));
    document.querySelector("#nav-routing").hidden = device.host ? !outputIds.some(id => device.canRead("matrix-json", id)) :
      !routerFir(device) && device.firmware !== "DSP408 V0104";
    document.querySelector("#nav-geq").hidden = !device.host || !inputIds.some(id => device.canRead("geq-json", id));
    document.querySelector("#assistant-settings").hidden = onlyLinks;
    document.querySelector("#nav-diagnostics").hidden = onlyLinks && !hasDiagnostics(device);
    const linksOnly = document.querySelector("#nav-links-only");
    linksOnly.hidden = !onlyLinks || !liveWrites;
    markCurrent(linksOnly, view === "channel" && onlyLinks);
    navigation.querySelector(".view-tabs").hidden = onlyLinks;
    for (const [key, bank] of Object.entries(groups)) {
      markCurrent(document.querySelector("#nav-" + key), group === key && !utility);
      bank.tabs.hidden = key !== group || onlyLinks || utility;
    }
    for (const [id, tab] of channelButtons) markCurrent(tab, !utility && channel === id);
    channelTools.hidden = !inChannel || onlyLinks || utility;
    document.querySelector("#nav-eq").hidden = !inChannel ||
      !(device.host ? device.canRead("peq-json", channel) : routerFir(device));
    document.querySelector("#nav-crossover").hidden = !inChannel || !supportsCrossover(channel);
    document.querySelector("#nav-channel-geq").hidden = !inChannel || group !== "inputs" ||
      !device.host || !device.canRead("geq-json", channel);
    for (const tab of document.querySelectorAll("button[data-view]")) {
      const inContext = tab.closest("#channel-tools") ? inChannel : !inChannel;
      const processor = tab.dataset.processor;
      if (processor) {
        tab.disabled = !inChannel || !channelProcessor(device, channel, processor);
        tab.hidden = tab.disabled;
      }
      const selected = inContext && tab.dataset.view === view && (!processor || processor === groups[group].processor);
      markCurrent(tab, selected);
      if (processor) tab.setAttribute("aria-pressed", String(selected));
    }
    markCurrent(presets, view === "presets");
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
    if (channelViews.has(active) || ["routing", "gate", "compressor", "limiter", "delay", "geq"].includes(active)) void showView(active, undefined, groups[group].processor);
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
    dynamics: dynamicsControls, presets: presetControls, diagnostics: diagnosticControls, faders: faderControls,
    surfaces: surfaceControls };
  const loadViews = {
    async channel() {
      const [{ createChannelView }, forms] = await Promise.all([import("./settings-channel.js"), loadForms()]);
      return createChannelView(device, settings, forms, channelSelection, channelControls);
    },
    async routing() {
      const [{ createRoutingView }, forms] = await Promise.all([import("./settings-routing.js"), loadForms()]);
      return createRoutingView(device, settings, forms, routingControls);
    },
    async eq() {
      const { createEqView } = await import("./settings-eq.js");
      return createEqView(device, settings, channelSelection, eqControls);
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
      return createDynamicsView(device, settings, forms, channelSelection, dynamicsControls);
    },
    async presets() {
      const { createPresetsView } = await import("./settings-diagnostics.js");
      return createPresetsView(device, settings, presetControls);
    },
    async faders() {
      const [{ mountFaders }, { createFaderRuntime }, profiles] = await Promise.all([
        import("./settings-faders.js"), import("./fader-runtime.js"), device.getFaderProfiles(),
      ]);
      return () => {
        const token = beginView();
        const runtime = createFaderRuntime(device, { ...settings, isCurrent: () => sameView(token) });
        const dispose = mountFaders(faderControls, runtime, profiles);
        const stop = onStatusUpdate(() => dispose.sync?.());
        return () => { stop(); dispose(); };
      };
    },
    async surfaces() {
      const [{ mountSurfaceLibrary }, { createFaderRuntime }, { surfaceDisplay }, profiles] = await Promise.all([
        import("./surface-library.js"), import("./fader-runtime.js"), import("./surface-display.js"), device.getFaderProfiles(),
      ]);
      return () => {
        const token = beginView();
        const isCurrent = () => sameView(token) && device.targetIdentity !== null;
        const updates = new Set();
        const notify = () => { for (const listener of updates) listener(); };
        const reads = new Map();
        let applicationChannels = device.channels;
        let gainRows = applicationChannels;
        let limiterRows = new Map();
        function refreshValues(operation, channel, periodic) {
          if (!isCurrent() || device.busy || !device.surfaceOnline || !device.canRead(operation, channel)) return;
          const revision = device.cachedSettingsVersion ?? device.firmware;
          const previous = reads.get(operation);
          const now = performance.now();
          if (previous?.pending || (previous && (periodic ? now - previous.at < 4000 : revision === previous.revision))) return;
          const marker = { pending: true, at: now, revision };
          reads.set(operation, marker);
          void readStructured(operation).then(data => {
            if (!isCurrent()) return;
            if (operation === "limiters-json") limiterRows = new Map(data.outputs?.map(row => [row.channel, row]));
            else gainRows = new Map(data.channels?.map(row => [row.id, row]));
          }, () => {
            if (operation === "limiters-json") limiterRows = new Map();
          }).finally(() => { marker.pending = false; if (isCurrent()) notify(); });
        }
        const runtime = createFaderRuntime(device, {
          ...settings, isCurrent,
          onSnapshot(channels, limiters) {
            applicationChannels = device.channels;
            gainRows = channels;
            if (limiters) limiterRows = new Map(limiters.map(row => [row.channel, row]));
            notify();
          },
        });
        const library = mountSurfaceLibrary(surfaceControls, {
          runtime, readProfile: () => profiles.read().profile,
          display(widget) {
            if (applicationChannels !== device.channels) gainRows = applicationChannels = device.channels;
            if (widget.type === "value") {
              const periodic = Boolean(device.host && device.surfaceMeterRevision === undefined);
              if (widget.parameter === "limiter-threshold") refreshValues("limiters-json", widget.channel, periodic);
              else if (periodic) refreshValues(device.canRead("channel-status") ? "channel-status" : "status", widget.channel, true);
            }
            return surfaceDisplay(widget, { online: device.surfaceOnline, channels: gainRows,
              meters: device.surfaceMeters, limiters: limiterRows });
          },
          subscribe(listener) { updates.add(listener); return () => updates.delete(listener); },
        });
        const stop = device.subscribeSurfaceDisplay(notify);
        return () => { stop(); library.destroy(); };
      };
    },
  };
  for (const kind of ["gate", "compressor", "limiter", "delay"]) {
    const controls = document.querySelector(`#${kind}-controls`);
    viewRoots[kind] = controls;
    loadViews[kind] = async () => {
      const [{ createComparisonView }, forms] = await Promise.all([import("./settings-comparison.js"), loadForms()]);
      const show = createComparisonView(device, settings, forms, controls, openChannel);
      return () => show(kind);
    };
  }
  viewRoots.geq = document.querySelector("#geq-controls");
  loadViews.geq = async () => {
    const [{ createGeqView }, forms] = await Promise.all([import("./settings-geq.js"), loadForms()]);
    const show = createGeqView(device, settings, forms, viewRoots.geq);
    return () => show(channelSelection.value);
  };
  const loadedViews = new Map();

  let renderedView;
  let disposeView;
  async function showView(name, afterRender, processor) {
    disposeView?.();
    disposeView = undefined;
    renderedView = undefined;
    const token = beginView();
    const root = viewRoots[name];
    if (!root || (name === "diagnostics" && !hasDiagnostics(device))) {
      renderedView = name;
      afterRender?.();
      return;
    }
    if (!loadedViews.has(name)) {
      root.replaceChildren();
      feedback(status(root), "pending", t("Loading view…"));
      loadedViews.set(name, loadViews[name]());
    }
    try {
      const show = await loadedViews.get(name);
      if (sameView(token)) {
        disposeView = show(processor);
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
    const presetName = root?.querySelector("[data-preset-draft]");
    return Boolean(root && (forms?.hasDrafts(root) || root.querySelector(".eq-band-list .draft, .eq-point.draft, [data-fader-draft]") ||
      root.querySelector("[data-surface-draft]") || (presetName && presetName.value !== presetName.defaultValue)));
  }

  function canLeaveView(view) {
    const messages = { channel: "Discard unapplied changes to this channel?", routing: "Discard unapplied routing changes?",
      crossover: "Discard unapplied crossover changes?", eq: "Discard unapplied EQ changes?" };
    return !hasViewDrafts(view) || window.confirm(t(messages[view] ?? "Discard unapplied changes?"));
  }

  function openView(next, { bank = group, channel = groups[bank].channel, afterRender, processor } = {}) {
    if (next === "dynamics") {
      processor ??= groups[bank].processor;
      if (!channelProcessor(device, channel, processor)) {
        processor = ["gate", "compressor", "limiter"].find(id => channelProcessor(device, channel, id));
        if (!processor) next = "channel";
      }
    }
    const switching = next !== device.activeView || bank !== group || channel !== channelSelection.value ||
      next === "dynamics" && processor !== groups[bank].processor;
    if (switching && !canLeaveView(device.activeView)) return false;
    if (!switching) {
      if (afterRender && renderedView === next) afterRender();
      else if (afterRender) void showView(next, afterRender);
      return true;
    }
    const pinnedTop = Number.parseFloat(getComputedStyle(navigation).insetBlockStart);
    if (navigation.getBoundingClientRect().top <= pinnedTop + 1) {
      navigation.parentElement.scrollIntoView({ block: "start" });
    }
    viewRoots[device.activeView]?.closest("dialog[open]")?.close();
    group = bank;
    if (!utilityViews.has(next)) groups[bank].view = next;
    if (channel) groups[bank].channel = channel;
    if (next === "dynamics") groups[bank].processor = processor;
    if (next === "crossover") crossoverSelection.channel = channel;
    device.selectView(next);
    for (const panel of document.querySelectorAll("main > .view")) panel.hidden = panel.id !== "view-" + next;
    syncNavigation();
    revealTab(groups[group].tabs.querySelector('[aria-current="page"]'));
    device.refreshPreview();
    void showView(next, afterRender, processor);
    return true;
  }

  function openChannel(channel, kind) {
    const bank = inputIds.includes(channel) ? "inputs" : "outputs";
    const basic = !kind || kind === "delay";
    return openView(basic ? "channel" : "dynamics", { bank, channel, processor: kind });
  }

  function openBank(bank, channel = groups[bank].channel) {
    let next = groups[bank].view;
    if ((next === "eq" && !device.canRead("peq-json", channel)) ||
        (next === "crossover" && !supportsCrossover(channel)) ||
        (next === "geq" && bank !== "common" && !device.canRead("geq-json", channel))) next = "channel";
    if (bank === group && next === "crossover" && device.activeView === next && channel !== channelSelection.value) {
      const row = crossoverControls.querySelector(`.crossover-row[aria-controls="crossover-editor-${channel}"]`);
      if (row) {
        row.click();
        return;
      }
    }
    openView(next, { bank, channel });
  }

  for (const tab of navigation.querySelectorAll("[data-group]")) {
    tab.addEventListener("click", () => openBank(tab.dataset.group));
  }
  for (const [id, tab] of channelButtons) {
    tab.addEventListener("click", () => openBank(inputIds.includes(id) ? "inputs" : "outputs", id));
  }
  for (const tab of document.querySelectorAll("button[data-view]")) {
    tab.addEventListener("click", () => openView(tab.dataset.view, { bank: channelTools.contains(tab) ? group : "common", processor: tab.dataset.processor }));
  }
  document.querySelector("#nav-links-only").addEventListener("click", () => openView("channel", { bank: "inputs" }));
  document.querySelector("#assistant-setup").addEventListener("click", () => {
    if (openView("diagnostics", { bank: "common" })) {
      document.querySelector("#assistant-settings").open = true;
      document.querySelector("#assistant-settings-heading").focus();
    }
  });
  document.querySelector("#assistant-back").addEventListener("click", () => {
    if (openView("assistant", { bank: "common" })) document.querySelector("#assistant-heading").focus();
  });
  presets.addEventListener("click", () => {
    openView("presets", { bank: "common", afterRender: () => presetControls.querySelector("#presets-panel")?.focus({ preventScroll: true }) });
  });
  document.querySelector("#view-overview").addEventListener("click", (event) => {
    const button = event.target.closest(".channel-name button");
    if (!button) return;
    const id = button.closest(".channel").dataset.channel;
    if (openChannel(id)) channelButtons.get(id).focus({ preventScroll: true });
  });
  syncNavigation();
  function sync() {
    updateChannelLabels(device.channels);
    syncNavigation();
    for (const update of statusUpdates) update();
    const view = viewRoots[device.activeView];
    if (view) forms?.enableForms(view);
  }
  sync.linksOnly = () => {
    syncNavigation();
    if (liveWrites) openView("channel", { bank: "inputs" });
    else document.querySelector("#view-overview").hidden = true;
  };
  sync.hasDrafts = () => Boolean(document.querySelector("dialog[open] .eq-band-list .draft, dialog[open] .eq-point.draft") ||
    hasViewDrafts(device.activeView));
  sync.faderOptions = { settingSupported, readStructured, readDeviceStatus };
  return sync;
}
