import { channelProcessor } from "./settings-dynamics.js";
import { hasDiagnostics, hasScalar, routerFir } from "./settings-capabilities.js";
import { t } from "./i18n.js";
import { button, channelLabel, feedback, status } from "./settings-fields.js";
import { mountSurfaceShortcuts } from "./surface-shortcuts.js";
import { mountWorkspaceNavigation } from "./workspace-navigation.js";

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
  let collapsedBank;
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
  const utilityViews = new Set(["presets", "diagnostics", "assistant", "surfaces"]);
  const channelViews = new Set(["channel", "eq", "crossover", "dynamics"]);
  const channelControls = document.querySelector("#channel-controls");
  const routingControls = document.querySelector("#routing-controls");
  const crossoverControls = document.querySelector("#crossover-controls");
  const eqControls = document.querySelector("#eq-controls");
  const dynamicsControls = document.querySelector("#dynamics-controls");
  const presetControls = document.querySelector("#preset-controls");
  const faderControls = document.querySelector("#fader-controls");
  const surfaceControls = document.querySelector("#surface-controls");
  let surfaceLibrary;
  const crossoverSelection = {
    channel: outputIds[0],
    select(channel) {
      this.channel = groups[group].channel = channel;
      syncNavigation();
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

  function supportsPeq(channel) {
    return device.host ? device.canRead("peq-json", channel) : routerFir(device);
  }

  function markCurrent(tab, current) {
    if (current) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }

  const workspaceNav = mountWorkspaceNavigation(syncNavigation);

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
      const tab = document.querySelector("#nav-" + key);
      markCurrent(tab, group === key && !utility && !onlyLinks);
      const browsing = workspaceNav.open && key !== "common";
      bank.tabs.hidden = onlyLinks || (browsing ? workspaceNav.expandedBank !== key : key !== group || utility || key === collapsedBank);
      if (key !== "common") tab.setAttribute("aria-expanded", String(!bank.tabs.hidden));
    }
    for (const [id, tab] of channelButtons) markCurrent(tab, !utility && channel === id);
    channelTools.hidden = !inChannel || onlyLinks || utility;
    document.querySelector("#nav-eq").hidden = !inChannel || !supportsPeq(channel);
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
    const activeTab = commonTabs.querySelector('[aria-current]') ?? document.querySelector('#nav-' + view);
    workspaceNav.title(onlyLinks && view === "channel" ? t("Channel links") :
      inChannel && !utility ? channelLabel(device.channels, channel) :
      view === "overview" ? t("Overview") : view === "presets" ? t("Presets") : activeTab?.textContent ?? t("Overview"));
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
      const [{ mountSurfaceLibrary }, { createFaderRuntime }, { surfaceDisplay, createSurfaceReadCache },
        { mappingRead, readMappingValue }, profiles] = await Promise.all([
        import("./surface-library.js"), import("./fader-runtime.js"), import("./surface-display.js"),
        import("./fader-codecs.js"), device.getFaderProfiles(),
      ]);
      return () => {
        const token = beginView();
        const isCurrent = () => sameView(token) && device.targetIdentity !== null;
        const updates = new Set();
        const notify = () => { for (const listener of updates) listener(); };
        const cache = createSurfaceReadCache({ isCurrent, notify, async readStructured(operation, params) {
          const data = await readStructured(operation, params);
          if (!device.cachedSettings || !device.cachedSettingsVersion || data.settings_version === device.cachedSettingsVersion) return data;
        } });
        const revision = () => JSON.stringify([device.targetIdentity, device.firmware, device.cachedSettingsVersion]);
        let applicationChannels = device.channels;
        let scalarRows = applicationChannels;
        const runtime = createFaderRuntime(device, {
          ...settings, isCurrent,
          onSnapshot(channels, limiters, payloads) {
            applicationChannels = device.channels;
            scalarRows = channels;
            for (const [key, data] of payloads ?? []) cache.remember(key, data, revision());
            notify();
          },
        });
        function valueFor(widget) {
          if (!isCurrent() || !device.surfaceOnline) return;
          const spec = mappingRead(device, widget);
          if (!spec) return;
          const periodic = Boolean(device.host && device.surfaceMeterRevision === undefined);
          if (spec.operation === "status") {
            if (applicationChannels !== device.channels) scalarRows = applicationChannels = device.channels;
            if (!periodic || device.busy) return readMappingValue(device, widget, { channels: [...scalarRows.values()] });
            if (device.canRead("channel-status", widget.channel)) spec.operation = "channel-status";
          }
          if (device.busy || !device.canRead(spec.operation, widget.channel)) return;
          const data = cache.read(spec, revision(), { periodic });
          return data && readMappingValue(device, widget, data);
        }
        surfaceLibrary = mountSurfaceLibrary(surfaceControls, {
          runtime, readProfile: () => profiles.read().profile, getSurfacePublisher: device.getSurfacePublisher,
          display: widget => surfaceDisplay(widget, { online: device.surfaceOnline, meters: device.surfaceMeters, valueFor }),
          subscribe(listener) { updates.add(listener); return () => updates.delete(listener); },
        });
        const stop = device.subscribeSurfaceDisplay(notify);
        return () => { stop(); surfaceLibrary.destroy(); surfaceLibrary = undefined; };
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
      root.querySelector("[data-surface-draft], [data-routing-draft]") || (presetName && presetName.value !== presetName.defaultValue)));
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
        next = "channel";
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
    viewRoots[device.activeView]?.closest("dialog[open]")?.close();
    if (group !== bank || channel !== channelSelection.value) collapsedBank = undefined;
    group = bank;
    if (!utilityViews.has(next)) groups[bank].view = next;
    if (channel) groups[bank].channel = channel;
    if (next === "dynamics") groups[bank].processor = processor;
    if (next === "crossover") crossoverSelection.channel = channel;
    device.selectView(next);
    for (const panel of document.querySelectorAll("#workspace-content > .view")) panel.hidden = panel.id !== "view-" + next;
    syncNavigation();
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
    let processor = groups[bank].processor;
    if (bank !== group && group !== "common" && bank !== "common") {
      const current = device.activeView;
      if ((current === "eq" && supportsPeq(channel)) ||
          (current === "crossover" && supportsCrossover(channel))) next = current;
      if (current === "dynamics" && channelProcessor(device, channel, groups[group].processor)) {
        next = current;
        processor = groups[group].processor;
      }
    }
    if ((next === "eq" && !supportsPeq(channel)) ||
        (next === "crossover" && !supportsCrossover(channel)) ||
        (next === "geq" && bank !== "common" && !device.canRead("geq-json", channel))) next = "channel";
    if (bank === group && next === "crossover" && device.activeView === next && channel !== channelSelection.value) {
      const row = crossoverControls.querySelector(`.crossover-row[aria-controls="crossover-editor-${channel}"]`);
      if (row) {
        row.click();
        return channel === channelSelection.value;
      }
    }
    return openView(next, { bank, channel, processor });
  }

  mountSurfaceShortcuts([document.querySelector("#sidebar-shortcuts"), document.querySelector("#home-shortcuts")],
    (id, shortcut) => {
      if (device.linkEditorOnly) return;
      const previous = device.activeView;
      const previousSelection = { bank: group, channel: channelSelection.value, processor: groups[group].processor };
      const restore = () => {
        if (previous !== "surfaces") openView(previous, previousSelection);
        if (shortcut.getClientRects().length) shortcut.focus({ preventScroll: true });
        else document.querySelector("#navigation-menu").focus({ preventScroll: true });
      };
      openView("surfaces", { bank: "common", afterRender() {
        workspaceNav.selected();
        if (!surfaceLibrary.openShortcut(id, restore)) restore();
      } });
    });
  for (const tab of navigation.querySelectorAll("[data-group]")) {
    tab.addEventListener("click", () => {
      const bank = tab.dataset.group;
      if (workspaceNav.open && bank !== "common") {
        workspaceNav.browse(workspaceNav.expandedBank === bank ? undefined : bank);
      } else if (bank !== "common" && group === bank && !utilityViews.has(device.activeView)) {
        collapsedBank = collapsedBank === bank ? undefined : bank;
        syncNavigation();
      } else if (openBank(bank)) workspaceNav.selected();
    });
  }
  for (const [id, tab] of channelButtons) {
    tab.addEventListener("click", () => {
      if (openBank(inputIds.includes(id) ? "inputs" : "outputs", id)) workspaceNav.selected();
    });
  }
  for (const tab of document.querySelectorAll("button[data-view]")) {
    tab.addEventListener("click", () => {
      if (openView(tab.dataset.view, { bank: channelTools.contains(tab) ? group : "common", processor: tab.dataset.processor }) &&
          navigation.contains(tab)) workspaceNav.selected();
    });
  }
  document.querySelector("#nav-links-only").addEventListener("click", () => {
    if (openView("channel", { bank: "inputs" })) workspaceNav.selected();
  });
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
    if (openChannel(id)) {
      workspaceNav.selected();
      workspaceNav.focus();
    }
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
