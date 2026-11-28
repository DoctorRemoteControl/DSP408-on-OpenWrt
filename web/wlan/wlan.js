/* DSP408 C50 managed WLAN asset */
import { initLanguage, languageLink, locale, t } from "../i18n.js";

(() => {

  const byId = (id) => document.getElementById(id);
  const status = byId("status");
  const notice = byId("notice");
  const refresh = byId("refresh");
  const scan = byId("scan");
  const form = byId("join");
  const networks = byId("networks");
  const passwordRow = byId("password-row");
  const password = byId("password");
  const connect = byId("connect");
  const language = byId("ui-language");
  let selected;
  initLanguage({ canSwitch: () => !language.disabled && (!selected || window.confirm(
    t("Discard the selected network and any entered password to change the language?"))) });
  byId("dsp-console").href = languageLink(new URL("/", location.href));
  const number = new Intl.NumberFormat(locale);

  function show(element, state, message) {
    element.dataset.state = state;
    element.textContent = message;
  }

  const editPort = Number(document.body.dataset.liveEditPort);
  const configured = Number.isInteger(editPort) && editPort > 0 && editPort <= 65535;
  if (!configured || location.protocol !== "https:" || Number(location.port || 443) !== editPort) {
    refresh.disabled = scan.disabled = networks.disabled = password.disabled = connect.disabled = true;
    if (configured) {
      const url = new URL(location.pathname, location.href);
      url.protocol = "https:";
      url.port = String(editPort);
      const login = byId("login");
      login.href = languageLink(url);
      login.hidden = false;
    }
    show(status, "", configured ? t("Sign in over HTTPS to manage Wi-Fi.") :
      t("Open Wi-Fi settings from the web console installed on the Archer C50."));
    form.addEventListener("submit", (event) => event.preventDefault());
    return;
  }

  const base = "/cgi-bin/dsp/v1/";
  const retryDelay = 2500;
  const recoveryWindow = 120000;
  const phases = new Map([
    ["idle", ["", "No connection attempt is in progress."]],
    ["connecting", ["pending", "The Archer C50 is joining the Wi-Fi network."]],
    ["connected", ["success", "Connected to Wi-Fi."]],
    ["rolled-back", ["error", "The previous Wi-Fi settings were restored."]],
    ["error", ["error", "The Wi-Fi connection failed."]],
  ]);

  let busy = false;
  let suspended = document.hidden;
  let refreshOnFinish = false;
  let timer;
  let attempt;
  let lastStatus;

  async function request(operation, timeout, body) {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), timeout);
    const method = body ? "POST" : "GET";
    const headers = { "X-HTTP-Method-Override": method };
    if (body) headers["Content-Type"] = "application/x-www-form-urlencoded";
    try {
      const response = await fetch(base + operation, {
        method, headers, body, signal: controller.signal,
        mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
      });
      if (!response.ok) {
        const error = new Error();
        error.httpStatus = response.status;
        throw error;
      }
      return await response.json();
    } finally {
      clearTimeout(deadline);
    }
  }

  function controls() {
    const recovering = Boolean(attempt && attempt.until > Date.now());
    language.disabled = recovering;
    refresh.disabled = busy;
    scan.disabled = busy || recovering;
    networks.disabled = scan.disabled;
    passwordRow.hidden = !selected || selected.secure === false;
    password.required = selected?.secure === true;
    password.disabled = passwordRow.hidden || scan.disabled;
    connect.hidden = !selected;
    connect.disabled = !selected || scan.disabled;
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (!suspended) timer = setTimeout(readStatus, delay);
  }

  function begin() {
    clearTimeout(timer);
    busy = true;
    controls();
  }

  function finish() {
    busy = false;
    controls();
    if (refreshOnFinish) {
      refreshOnFinish = false;
      schedule(0);
    } else if (attempt && attempt.until > Date.now()) {
      schedule(Math.min(retryDelay, attempt.until - Date.now()));
    }
  }

  function accessError(error, fallback) {
    if (error.httpStatus === 401) return t("Sign in to the Archer C50 and try again.");
    if (error.httpStatus === 403) return t("The Archer C50 denied access. Check your login.");
    return error.httpStatus ? t(fallback) + " (HTTP " + error.httpStatus + ")" : t(fallback);
  }

  function describeStatus(data) {
    const [state, text] = phases.get(data.phase);
    const ssid = typeof data.ssid === "string" ? data.ssid : "";
    const details = [ssid && data.phase === "connected" ? t("Connected to “{0}”.", ssid) : t(text)];
    if (ssid && data.phase !== "connected") details.push(t("Selected network “{0}”.", ssid));
    if (state === "error" && typeof data.message === "string" && data.message) {
      const backup = /^Could not fully restore the Wi-Fi configuration\. Backup saved in (.+)\.$/.exec(data.message);
      details.push(backup ? t("Could not fully restore the Wi-Fi configuration. Backup saved in {0}.", backup[1]) :
        t(data.message));
    }
    show(status, state, details.join(" "));
  }

  function statusReceived(data) {
    if (data?.ok !== true || !phases.has(data.phase)) throw new Error();
    if (!attempt && data.phase === "connecting") {
      attempt = { until: Date.now() + recoveryWindow, confirmed: true };
    }
    lastStatus = data;
    if (attempt) {
      const sameTarget = !attempt.ssid || data.ssid === attempt.ssid ||
        (!data.ssid && (attempt.confirmed || data.phase !== "connected"));
      const previous = attempt.before;
      const changed = previous && (previous.phase !== data.phase ||
        previous.ssid !== data.ssid || previous.message !== data.message);
      // A lost POST response can be followed by the previous attempt's status.
      // Without a baseline, the first status alone cannot confirm this attempt.
      attempt.before ??= data;
      if (sameTarget && data.phase === "connecting") {
        attempt.confirmed = true;
        show(notice, "", "");
      } else if (sameTarget && data.phase !== "idle" && data.phase !== "connecting" &&
          (attempt.confirmed || changed)) {
        attempt = undefined;
        show(notice, "", "");
      } else {
        show(status, "pending", attempt.ssid ? t("Waiting for confirmation of the connection to “{0}”.", attempt.ssid) :
          t("Waiting for confirmation of the connection."));
      }
      if (attempt && Date.now() >= attempt.until) {
        show(notice, "error", t("The result is still unknown. Select Refresh status to check again."));
      } else if (attempt && (!sameTarget || data.phase !== "connecting")) {
        show(notice, "pending", t("Checking the connection again."));
      }
      if (attempt && (!sameTarget || data.phase !== "connecting")) return;
    }
    describeStatus(data);
  }

  async function readStatus() {
    if (busy || suspended) return;
    begin();
    try {
      statusReceived(await request("wlan-status", 4000));
    } catch (error) {
      const pending = attempt && Date.now() < attempt.until;
      const message = pending
        ? "The Archer C50 is temporarily unreachable. Checking again shortly."
        : "Wi-Fi status is unavailable. Check your connection and select Refresh status.";
      show(status, pending ? "pending" : "error", accessError(error, message));
      if (attempt && !pending) show(notice, "error", t("The result of the connection attempt is still unknown."));
    } finally {
      finish();
    }
  }

  function validNetwork(network) {
    if (typeof network?.ssid !== "string" || !network.ssid || !Number.isFinite(network.signal) ||
        !Number.isInteger(network.channel) || (network.secure !== undefined && typeof network.secure !== "boolean")) return false;
    return (network.band === "2g" && network.channel >= 1 && network.channel <= 14) ||
      (network.band === "5g" && network.channel >= 32 && network.channel <= 177);
  }

  function addNetwork(network) {
    const row = document.createElement("label");
    row.className = "network";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "network";
    const name = document.createElement("span");
    name.className = "network-name";
    name.dir = "auto";
    name.textContent = network.ssid;
    const meta = document.createElement("span");
    meta.className = "network-meta";
    const security = network.secure === undefined ? t("Security unknown") : network.secure ? "WPA2" : t("Open");
    const band = number.format(network.band === "2g" ? 2.4 : 5) + " GHz";
    meta.textContent = [band, t("Channel {0}", network.channel), number.format(network.signal) + " dBm", security].join(" · ");
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      selected = network;
      password.value = "";
      password.setCustomValidity("");
      show(notice, "", network.secure === undefined ? t("Leave the password blank for an open network.") : "");
      controls();
    });
    row.append(radio, name, meta);
    networks.append(row);
  }

  async function scanNetworks() {
    if (suspended || scan.disabled) return;
    selected = undefined;
    password.value = "";
    networks.querySelectorAll(".network").forEach((row) => row.remove());
    networks.hidden = true;
    begin();
    show(notice, "pending", t("Scanning for Wi-Fi networks…"));
    try {
      const data = await request("wlan-scan", 25000);
      if (data?.ok !== true || !Array.isArray(data.networks)) throw new Error();
      const found = data.networks.filter(validNetwork);
      found.forEach(addNetwork);
      networks.hidden = !found.length;
      const message = found.length === 1 ? t("Found one Wi-Fi network.") : t("Found {0} Wi-Fi networks.", number.format(found.length));
      show(notice, "", found.length ? message : t("No Wi-Fi networks found."));
    } catch (error) {
      show(notice, "error", accessError(error, "The Wi-Fi scan failed."));
    } finally {
      finish();
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (suspended || connect.disabled || !selected) return;
    const key = selected.secure === false ? "" : password.value;
    if ((key || selected.secure === true) && !/^[\x20-\x7e]{8,63}$/.test(key)) {
      password.setCustomValidity(t("Enter 8 to 63 printable ASCII characters."));
      password.reportValidity();
      return;
    }
    const body = new URLSearchParams({ channel: selected.band, value: selected.ssid, arg1: key, arg2: selected.channel });
    password.value = "";
    attempt = { ssid: selected.ssid, before: lastStatus, until: Date.now() + recoveryWindow, confirmed: false };
    begin();
    show(notice, "", "");
    show(status, "pending", t("The Archer C50 is joining the network. Your connection may drop briefly."));
    try {
      const data = await request("wlan-connect", 5000, body);
      if (data?.ok === false) {
        attempt = undefined;
        show(notice, "error", t("The Archer C50 rejected the connection attempt."));
      } else if (data?.ok === true && data.phase === "connecting") {
        attempt.confirmed = true;
      } else {
        throw new Error();
      }
    } catch (error) {
      if (error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 409) {
        attempt = undefined;
        show(notice, "error", accessError(error, "The Archer C50 rejected the connection attempt."));
      } else {
        show(notice, "pending", t("Waiting for confirmation. Checking the connection status."));
      }
    } finally {
      refreshOnFinish = true;
      finish();
    }
  });

  function suspend() {
    suspended = true;
    password.value = "";
    password.setCustomValidity("");
    clearTimeout(timer);
  }

  function resume() {
    if (document.hidden || !suspended) return;
    suspended = false;
    if (busy) refreshOnFinish = true;
    else schedule(0);
  }

  password.addEventListener("input", () => password.setCustomValidity(""));
  refresh.addEventListener("click", readStatus);
  scan.addEventListener("click", scanNetworks);
  document.addEventListener("visibilitychange", () => document.hidden ? suspend() : resume());
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", resume);
  controls();
  readStatus();
})();
