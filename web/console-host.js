import { mountDeviceOverview } from "./device-overview.js";
import { t } from "./i18n.js";
import { button, element, option, status } from "./settings-fields.js";

const transports = {
  tcp: { label: "Ethernet", icon: "ethernet" },
  usb: { label: "USB", icon: "usb" },
  registered: { label: "Registered device", icon: "device" },
  simulation: { label: "Simulator", icon: "simulator" },
};
let fieldId = 0;
function field(text, input) {
  const label = element("label", "field");
  const caption = element("span", "", text);
  caption.id = `host-field-${++fieldId}`;
  input.setAttribute("aria-labelledby", caption.id);
  label.append(caption, input);
  return label;
}

export async function openConsoleHost() {
  const panel = element("details", "shell host-connection");
  panel.id = "host-connection";
  panel.open = true;
  const summary = element("summary");
  const title = element("span", "", t("Device connection"));
  title.dataset.icon = "device";
  summary.append(title);
  panel.append(summary);
  const main = document.querySelector("main");
  main.before(panel);
  main.hidden = true;
  document.querySelector("#open-presets").disabled = true;
  const message = status(panel);
  try {
    const { createHost } = await import("./console-adapter.js");
    const adapter = await createHost();
    const multi = typeof adapter.listDevices === "function" && typeof adapter.selectDevice === "function" &&
      typeof adapter.readDeviceMeters === "function";
    const overview = multi ? mountDeviceOverview(panel, adapter,
      kind => transports[kind] ? t(transports[kind].label) : "") : undefined;
    const state = await adapter.describe();
    if (!Array.isArray(state.transports) || typeof state.connected !== "boolean" ||
        (state.connected && (!Array.isArray(state.inputs) || !Array.isArray(state.outputs) || !Array.isArray(state.reads)))) {
      throw new Error(t("The device returned incomplete connection information."));
    }
    const host = { adapter, state, transitioning: false };
    const switchDevice = state.connected && state.transports.includes("registered");
    const leaving = () => panel.dispatchEvent(new Event("disconnecting", { cancelable: true }));
    const form = element("form", "host-fields");
    const transport = element("select");
    const address = element("input"), port = element("input"), target = element("select");
    address.required = true;
    address.value = state.target?.address ?? "";
    port.type = "number";
    port.min = "1";
    port.max = "65535";
    port.required = true;
    port.value = state.target?.port ?? 9761;
    for (const id of state.transports) {
      if ((!switchDevice || id === "registered") && Object.hasOwn(transports, id)) transport.append(option(id, t(transports[id].label)));
    }
    if (state.transports.includes(state.target?.transport)) transport.value = state.target.transport;
    const transportField = field(t("Connection type"), transport);
    const addressField = field(t("DSP address"), address);
    const portField = field(t("Port"), port);
    const targetField = field(t("Device"), target);
    const refresh = button(t("Refresh devices"), "button", "refresh");
    const connect = button(switchDevice ? t("Select device") : t("Connect"), "submit", "connect");
    connect.id = "host-connect";
    connect.classList.add("button-primary");
    form.append(transportField, addressField, portField, targetField);
    const alias = element("input");
    alias.maxLength = 64;
    if (multi && !state.transports.includes("registered")) form.append(field(t("Device name (optional)"), alias));
    form.append(refresh, connect);
    const actions = element("div", "settings-actions");
    const disconnect = button(t("Disconnect"), "button", "disconnect");
    disconnect.id = "host-disconnect";
    actions.append(disconnect);
    if (multi && state.connected && !switchDevice) {
      const add = button(t("Add another DSP"), "button", "connect");
      add.addEventListener("click", async () => {
        form.hidden = false;
        add.hidden = true;
        await listTargets();
        transport.focus();
      });
      actions.append(add);
    }
    if (typeof adapter.manage === "function") {
      const manage = button(t("Manage devices"), "button", "device");
      manage.addEventListener("click", () => run(async () => { if (leaving()) await adapter.manage(); }));
      actions.append(manage);
    }
    if (typeof adapter.quit === "function") {
      const quit = button(t("Quit application"), "button", "power");
      quit.addEventListener("click", () => run(async () => { if (!leaving()) return; await adapter.quit(); form.hidden = true; actions.hidden = true; }));
      actions.append(quit);
    }
    panel.append(form, actions);
    panel.open = !state.connected;
    title.textContent = state.connected && state.label ? t("Device connection · {0}", state.label) : t("Device connection");
    if (state.connected) title.dataset.icon = transports[state.transport ?? state.target?.transport]?.icon ?? "device";
    form.hidden = state.connected && !switchDevice;
    disconnect.hidden = !state.connected || state.readOnly && !state.transports.length;
    let busy = false;
    async function run(work) {
      if (busy) return;
      busy = true;
      panel.inert = true;
      message.textContent = "";
      try { await work(); }
      catch (error) { message.textContent = error.message; }
      finally { busy = false; panel.inert = false; }
    }
    const selectedId = state.deviceId ?? state.target?.id;
    overview?.bindSelection(selectedId, id => run(async () => {
      if (id !== selectedId) await changeSelection(() => adapter.selectDevice(id));
    }));
    async function changeSelection(change) {
      if (!leaving()) return;
      host.transitioning = true;
      overview?.stop();
      if (overview) main.inert = true;
      try {
        await change();
        location.reload();
      } catch (error) {
        host.transitioning = false;
        main.inert = false;
        overview?.resume();
        throw error;
      }
    }
    let revision = 0;
    async function listTargets() {
      const key = ++revision, kind = transport.value;
      transportField.firstElementChild.dataset.icon = transports[kind]?.icon ?? "device";
      const tcp = kind === "tcp";
      addressField.hidden = portField.hidden = !tcp;
      address.disabled = port.disabled = !tcp;
      targetField.hidden = refresh.hidden = tcp;
      target.replaceChildren();
      message.textContent = "";
      connect.disabled = !tcp;
      if (!kind || tcp) return;
      try {
        const devices = await adapter.listTargets(kind);
        if (key !== revision) return;
        for (const device of devices) target.append(option(device.id, device.label));
        if (devices.some(device => device.id === state.target?.id)) target.value = state.target.id;
        connect.disabled = !target.options.length;
        if (connect.disabled) message.textContent = t("No device available");
      } catch (error) { if (key === revision) message.textContent = error.message; }
    }
    transport.addEventListener("change", listTargets);
    refresh.addEventListener("click", listTargets);
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (connect.disabled) return;
      const kind = transport.value;
      const selected = kind === "tcp" ? { transport: kind, address: address.value.trim(), port: Number(port.value) }
        : { transport: kind, id: target.value };
      if (alias.value.trim()) selected.label = alias.value.trim();
      void run(() => changeSelection(() => adapter.connect(selected)));
    });
    disconnect.addEventListener("click", () => run(() => changeSelection(() => adapter.disconnect())));
    if (!form.hidden) await listTargets();
    if (state.connected) {
      const selectedDevice = button(state.label || selectedId || t("Device"), "button", "device");
      selectedDevice.id = "active-device-trigger";
      selectedDevice.className = "active-device-trigger";
      selectedDevice.title = t("Select device");
      selectedDevice.setAttribute("aria-controls", multi ? "host-connection host-overview" : "host-connection");
      panel.dataset.headerTrigger = "";
      selectedDevice.addEventListener("click", () => {
        panel.open = true;
        const current = document.querySelector('#host-overview:not([hidden]) button[aria-current="true"]:enabled');
        (current ?? (switchDevice && !target.disabled ? target : summary)).focus();
      });
      document.querySelector(".brand-copy").append(selectedDevice);
    }
    main.hidden = !state.connected;
    return host;
  } catch (error) {
    message.textContent = error.message;
    const retry = button(t("Retry"), "button", "refresh");
    retry.addEventListener("click", () => location.reload());
    panel.append(retry);
    return { state: { connected: false, inputs: [], outputs: [], reads: [] } };
  }
}

export function hostRequest(host, url, options, signal) {
  if (host.transitioning) throw new Error(t("DSP selection is changing."));
  const request = new URL(url, document.baseURI);
  const operation = request.pathname.split("/").pop();
  const method = options?.method?.toUpperCase() ?? "GET";
  if (method === "GET" && !["status", "meters", "capabilities"].includes(operation) &&
      !host.state.reads.includes(operation)) throw new Error(t("Unavailable for this device connection"));
  if (method !== "GET" && host.state.readOnly) throw new Error(t("Read-only"));
  const payload = options?.body;
  const body = operation === "fir-upload" && payload instanceof ArrayBuffer
    ? new Blob([payload], { type: "text/plain" })
    : payload instanceof Blob ? payload : Object.fromEntries(new URLSearchParams(payload));
  return host.adapter.request(operation, { method, query: Object.fromEntries(request.searchParams), body, signal,
    deviceId: host.state.deviceId, identity: host.state.identity,
    ...(options?.faderBinding === true ? { faderBinding: true } : {}) });
}
