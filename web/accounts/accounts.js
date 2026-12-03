import { formatMessage, initLanguage, language, locale } from "./i18n.js";
import { storedDbStep } from "./db-steps.js";
import { accountLink, bindSignOut, rememberLoginName, sessionHome } from "./account-session.js";

const messages = {
  "DSP408 · Sign in": "DSP408 · Anmelden",
  "DSP408 · Control surfaces": "DSP408 · Bedienoberflächen",
  "DSP408 · Volume": "DSP408 · Lautstärke",
  "Sign in": "Anmelden",
  "Sign out": "Abmelden",
  "Username": "Benutzername",
  "Password": "Passwort",
  "Account": "Konto",
  "Administration": "Verwaltung",
  "Control panel": "Bedienkonsole",
  "Allowed control surfaces": "Erlaubte Bedienoberflächen",
  "Control surfaces": "Bedienoberflächen",
  "DSP408 · Users": "DSP408 · Benutzer",
  "Users": "Benutzer",
  "Published control surfaces": "Veröffentlichte Bedienoberflächen",
  "New password": "Neues Passwort",
  "Account enabled": "Konto aktiviert",
  "Outputs": "Ausgänge",
  "Choose at least one output.": "Wähle mindestens einen Ausgang aus.",
  "Could not load control surfaces.": "Die Bedienoberflächen konnten nicht geladen werden.",
  "Areas": "Bereiche",
  "Area": "Bereich",
  "Area ID": "Bereichs-ID",
  "Name": "Name",
  "Device": "Gerät",
  "Allowed channels": "Freigegebene Kanäle",
  "Use * for all channels, or list channels such as Out1, Out2 or InA.": "Für alle Kanäle * eingeben. Einzelne Kanäle durch Kommas trennen, etwa Out1, Out2 oder InA.",
  "Minimum volume (dB)": "Minimale Lautstärke (dB)",
  "Maximum volume (dB)": "Maximale Lautstärke (dB)",
  "Volume only": "Nur Lautstärke",
  "Volume": "Lautstärke",
  "Read-only": "Nur Lesen",
  "Technician": "Technik",
  "Administrator": "Administration",
  "Router administrator": "Router-Administratorkonto",
  "Individual assignments": "Einzelne Freigaben",
  "Use individual assignments": "Auf einzelne Freigaben umstellen",
  "DSP functions": "DSP-Funktionen",
  "Add function": "Funktion hinzufügen",
  "Choose channels": "Kanäle auswählen",
  "Remove function": "Funktion entfernen",
  "Direct controls require a synchronized FIR408 V0113P connected over LAN.": "Direkte Bedienelemente erfordern einen über LAN verbundenen, synchronisierten FIR408 V0113P.",
  "Manage accounts": "Benutzerkonten verwalten",
  "Minimum": "Minimum",
  "Maximum": "Maximum",
  "{0} (unavailable)": "{0} (nicht verfügbar)",
  "Invalid function permissions.": "Prüfe die gewählten Geräte, Funktionen, Kanäle und Wertebereiche.",
  "Invalid account permissions.": "Die Kontoberechtigungen sind ungültig.",
  "Only administrators can change privileged accounts.": "Nur Administratoren können privilegierte Konten ändern.",
  "Minimum cannot exceed maximum.": "Das Minimum darf das Maximum nicht überschreiten.",
  "Choose at least one channel.": "Wähle mindestens einen Kanal aus.",
  "This channel already has this function.": "Diese Funktion ist dem Kanal bereits zugewiesen.",
  "{0} DSP functions": "DSP-Funktionen: {0}",
  "1 DSP function": "1 DSP-Funktion",
  "Assigned controls": "Zugewiesene Bedienelemente",
  "Disabled": "Deaktiviert",
  "New account": "Neues Konto",
  "New area": "Neuer Bereich",
  "Edit area": "Bereich bearbeiten",
  "Edit": "Bearbeiten",
  "Edit {0}": "{0} bearbeiten",
  "Delete": "Löschen",
  "Delete {0}": "{0} löschen",
  "Delete account {0}?": "Konto {0} löschen?",
  "Delete area {0}?": "Bereich {0} löschen?",
  "Save account": "Konto speichern",
  "Save area": "Bereich speichern",
  "Cancel": "Abbrechen",
  "Choose an area": "Bereich auswählen",
  "Choose a device": "Gerät auswählen",
  "Technicians need an area with all channels (*).": "Technikkonten benötigen einen Bereich mit allen Kanälen (*).",
  "Volume accounts need an area with a list of outputs.": "Lautstärkekonten benötigen einen Bereich mit einer Liste von Ausgängen.",
  "All channels": "Alle Kanäle",
  "No areas configured.": "Keine Bereiche eingerichtet.",
  "Refresh": "Aktualisieren",
  "Signal level": "Signalpegel",
  "Increase volume on {0}": "Lautstärke erhöhen für {0}",
  "Decrease volume on {0}": "Lautstärke senken für {0}",
  "Signed in as {0}": "Angemeldet als {0}",
  "Allowed volume range from {0} to {1}": "Erlaubter Lautstärkebereich von {0} bis {1}",
  "Checking sign-in …": "Anmeldung wird geprüft …",
  "Signing in …": "Anmeldung läuft …",
  "Signing out …": "Abmeldung läuft …",
  "Invalid username or password.": "Benutzername oder Passwort ist ungültig.",
  "Too many sign-in attempts. Try again shortly.": "Zu viele Anmeldeversuche. Versuche es in Kürze erneut.",
  "Could not check the sign-in.": "Die Anmeldung konnte nicht geprüft werden.",
  "Could not sign in.": "Anmeldung fehlgeschlagen.",
  "Could not sign out.": "Abmeldung fehlgeschlagen.",
  "This action is outside your account permissions.": "Dein Konto hat für diese Aktion keine Berechtigung.",
  "The assigned area or device is unavailable.": "Der zugewiesene Bereich oder das Gerät ist nicht verfügbar.",
  "Volume changes require a FIR408 V0113P connected over LAN.": "Lautstärkeänderungen erfordern einen FIR408 V0113P mit LAN-Verbindung.",
  "Volume changes are unavailable until the DSP settings have synchronized.": "Lautstärkeänderungen sind erst nach der Synchronisierung der DSP-Einstellungen verfügbar.",
  "Reading channels …": "Kanäle werden gelesen …",
  "None of the assigned channels are available on this device.": "Keiner der zugewiesenen Kanäle ist auf diesem Gerät verfügbar.",
  "Could not read the DSP.": "Der DSP konnte nicht ausgelesen werden.",
  "Changing volume …": "Lautstärke wird geändert …",
  "The DSP settings changed. Review the current volume before trying again.": "Die DSP-Einstellungen haben sich geändert. Prüfe die aktuelle Lautstärke und versuche es erneut.",
  "This write requires a confirmed independent output.": "Für die Änderung muss der Ausgang eigenständig und unverknüpft sein.",
  "The selected channel must be independent for this write.": "Für die Änderung muss der ausgewählte Kanal unverknüpft sein.",
  "The gain is outside the limits for this area.": "Die Lautstärke liegt außerhalb der Grenzen für diesen Bereich.",
  "Could not confirm the volume change. Check the current volume before trying again.": "Die Lautstärkeänderung konnte nicht bestätigt werden. Prüfe die aktuelle Lautstärke und versuche es erneut.",
  "Loading accounts and areas …": "Konten und Bereiche werden geladen …",
  "Could not load accounts and areas.": "Konten und Bereiche konnten nicht geladen werden.",
  "Saving …": "Wird gespeichert …",
  "Account saved.": "Konto gespeichert.",
  "The selected account has changed. Reload and try again.": "Das gewählte Konto hat sich geändert. Aktualisiere die Liste und versuche es erneut.",
  "Reload to review the current surface permissions before saving again.": "Aktualisiere die Liste und prüfe die aktuellen Oberflächenfreigaben, bevor du erneut speicherst.",
  "Account saved. Its surface permissions still need to be saved.": "Konto gespeichert. Seine Oberflächenfreigaben müssen noch gespeichert werden.",
  "Area saved.": "Bereich gespeichert.",
  "Account deleted.": "Konto gelöscht.",
  "Area deleted.": "Bereich gelöscht.",
  "The change was saved. Refresh the lists to see it.": "Die Änderung wurde gespeichert. Aktualisiere die Listen, um sie anzuzeigen.",
  "Could not save the account.": "Das Konto konnte nicht gespeichert werden.",
  "Could not save the area.": "Der Bereich konnte nicht gespeichert werden.",
  "Could not delete the account.": "Das Konto konnte nicht gelöscht werden.",
  "Could not delete the area. The area may still be assigned to an account.": "Der Bereich konnte nicht gelöscht werden. Möglicherweise ist er noch einem Konto zugewiesen.",
  "Remove the area's account assignments first.": "Entferne zuerst die Kontozuweisungen für diesen Bereich.",
  "Remove the area's published surfaces first.": "Entferne zuerst die veröffentlichten Oberflächen dieses Bereichs.",
  "The channels are incompatible with assigned account roles.": "Die Kanäle sind mit den Rollen der zugewiesenen Konten nicht vereinbar.",
  "The area limit has been reached.": "Die maximale Anzahl an Bereichen ist erreicht.",
  "The account limit has been reached.": "Die maximale Anzahl an Konten ist erreicht.",
  "Use letters or digits, followed by up to 31 letters, digits, dots, hyphens or underscores.": "Beginne mit einem Buchstaben oder einer Ziffer. Danach sind bis zu 31 Buchstaben, Ziffern, Punkte, Bindestriche oder Unterstriche erlaubt.",
  "This username is already in use.": "Dieser Benutzername wird bereits verwendet.",
  "Use lowercase letters or digits, followed by up to 23 lowercase letters, digits or hyphens.": "Beginne mit einem Kleinbuchstaben oder einer Ziffer. Danach sind bis zu 23 Kleinbuchstaben, Ziffern oder Bindestriche erlaubt.",
  "This area ID is already in use.": "Diese Bereichs-ID wird bereits verwendet.",
  "Enter a name of at most 80 UTF-8 bytes.": "Gib einen Namen mit höchstens 80 UTF‑8-Bytes ein.",
  "Enter each channel once or use *.": "Gib jeden Kanal nur einmal ein oder verwende *.",
  "Minimum volume cannot exceed maximum volume.": "Die minimale Lautstärke darf die maximale Lautstärke nicht überschreiten.",
  "Use decimal numbers for the volume limits.": "Gib die Lautstärkegrenzen als Dezimalzahlen ein.",
  "Enter a password of at most 256 UTF-8 bytes.": "Gib ein Passwort mit höchstens 256 UTF‑8-Bytes ein.",
};

const roleNames = { admin: "Administrator", tech: "Technician", volume: "Volume only", read: "Read-only", surface: "Control surfaces" };
const endpoint = "./cgi-bin/dsp/v1";
const outputId = /^Out[1-8]$/;
const channelId = /^(?:In[A-D]|Out[1-8])$/;
const areaId = /^[a-z0-9][a-z0-9-]{0,23}$/;
const usernameId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/;
const minGain = -60;
const maxGain = 12;
const number = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 4 });
const encoder = new TextEncoder();
const byId = id => document.getElementById(id);
const tr = (message, ...values) => formatMessage(language === "de" ? messages[message] ?? message : message, values);
const go = href => location.replace(accountLink(href));
const feedback = document.querySelector("[data-account-status]");

function openLogin() {
  go(document.body.dataset.accountPage === "accounts" ? "./login.html?view=accounts" : "./");
}

function show(message = "", error = false) {
  feedback.textContent = tr(message);
  feedback.dataset.state = error ? "error" : "";
}

function problem(error, message) {
  if (error.httpStatus === 401) openLogin();
  else if (Object.hasOwn(messages, error.message)) show(error.message, true);
  else show(error.httpStatus === 403 ? "This action is outside your account permissions." : message, true);
}

function translate(root) {
  for (const node of root.querySelectorAll("[data-account-text]")) node.textContent = tr(node.textContent);
  for (const template of root.querySelectorAll("template")) translate(template.content);
}

async function api(path, body, { headers, signal, validateFaderBinding } = {}) {
  const method = body === undefined ? "GET" : "POST";
  signal?.throwIfAborted();
  validateFaderBinding?.();
  const response = await fetch(endpoint + path, {
    method,
    headers: { ...headers, "X-HTTP-Method-Override": method },
    signal,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    body: body === undefined ? undefined : new URLSearchParams(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.error) {
    const error = new Error(result?.error ?? `HTTP ${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  return result;
}

const account = (operation, body, options) => api(`/account/${operation}`, body, options);

function validSession(data) {
  return typeof data.username === "string" && Object.hasOwn(roleNames, data.role);
}

async function session() {
  const result = await account("session");
  if (!validSession(result)) throw new Error("Invalid session.");
  return result;
}

function routeSession(current, requestedView) {
  go((current.role === "admin" || current.manage_accounts === true) && requestedView === "accounts" ? "./accounts.html" : sessionHome(current.role));
}

function activeUser(current) {
  bindSignOut(byId("sign-out"), current, () => account("logout", {}), error => problem(error, "Could not sign out."));
}

async function login() {
  const form = byId("login");
  const fields = form.querySelector("fieldset");
  const entered = form.elements;
  const requestedView = new URLSearchParams(location.search).get("view");
  show("Checking sign-in …");
  try {
    routeSession(await session(), requestedView);
    return;
  } catch (error) {
    show(error.httpStatus === 401 ? "" : "Could not check the sign-in.", error.httpStatus !== 401);
  }
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const body = { username: entered.username.value.trim(), password: entered.password.value };
    fields.disabled = true;
    show("Signing in …");
    try {
      const result = await account("login", body);
      const current = validSession(result) ? result : await session();
      rememberLoginName(current, body.username);
      form.reset();
      routeSession(current, requestedView);
    } catch (error) {
      if (error.httpStatus === 401) show("Invalid username or password.", true);
      else problem(error, "Could not sign in.");
      fields.disabled = false;
      entered.password.focus();
    }
  });
  fields.disabled = false;
}

function channelsIn(area) {
  return typeof area?.channels === "string" ? area.channels.split(",") : [];
}

function db(value) {
  return Number.isFinite(value) ? `${number.format(value).replace("-", "−")} dB` : "—";
}

function gainLimit(value) {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) ? Number(value) : NaN;
}

function nextGain(gain, direction, min, max) {
  if (!Number.isFinite(gain)) return undefined;
  const current = Math.round(gain * 10);
  // Find the furthest attainable setting within one dB and the area limits.
  for (let tenths = 10; tenths > 0; tenths--) {
    const candidate = (current + direction * tenths) / 10;
    if (candidate >= min && candidate <= max && storedDbStep(candidate, "gain") === candidate) return candidate;
  }
}

async function operator(current) {
  if (current.role === "surface") {
    const root = byId("operator-surfaces");
    byId("operator-users").hidden = current.manage_accounts !== true;
    const { mountSurfaceOperator } = await import("./surface-operator.js");
    const title = tr(current.functions?.length || current.manage_accounts === true ? "Assigned controls" : "Control surfaces");
    document.title = "DSP408 · " + title;
    byId("operator").hidden = false;
    byId("operator-title").textContent = title;
    byId("operator").querySelector("header").after(feedback);
    byId("operator-channels").hidden = byId("refresh").hidden = true;
    root.hidden = false;
    activeUser(current);
    show();
    await mountSurfaceOperator(root, { api, session: current, onUnauthorized: openLogin,
      heading: byId("operator-title") });
    return;
  }
  if (current.role !== "volume" && current.role !== "read") {
    routeSession(current);
    return;
  }
  const area = current.area;
  const channels = channelsIn(area);
  const writable = current.role === "volume";
  const lower = gainLimit(area?.min_gain);
  const upper = gainLimit(area?.max_gain);
  const all = !writable && channels.length === 1 && channels[0] === "*";
  const allowed = writable ? outputId : channelId;
  byId("operator").hidden = false;
  activeUser(current);
  if (!areaId.test(area?.device ?? "") || !channels.length ||
      (!all && channels.some(id => !allowed.test(id))) ||
      (writable && !(lower >= minGain && upper <= maxGain && lower <= upper))) {
    byId("refresh").hidden = true;
    show("The assigned area or device is unavailable.", true);
    return;
  }

  const prefix = `/devices/${area.device}`;
  const deck = byId("operator-channels");
  const template = byId("operator-channel");
  const availability = byId("volume-availability");
  const cards = new Map();
  const permitted = id => allowed.test(id) && (all || channels.includes(id));
  let device;
  let firmware;
  let revision;
  let busy = false;
  let ready = false;
  if (writable) byId("operator-limits").textContent = tr("Allowed volume range from {0} to {1}", db(lower), db(upper));
  byId("operator-limits").after(feedback);
  byId("operator-area").textContent = area.name;

  function setControls() {
    const supported = device?.transport === "tcp" && firmware === "FIR408 V0113P";
    const notice = !supported ? "Volume changes require a FIR408 V0113P connected over LAN."
      : !revision ? "Volume changes are unavailable until the DSP settings have synchronized." : "";
    availability.hidden = !writable || !ready || !notice;
    availability.textContent = availability.hidden ? "" : tr(notice);
    byId("refresh").disabled = busy;
    for (const card of cards.values()) {
      for (const [direction, button] of card.steps) {
        const disabled = busy || !ready || !supported || !revision || nextGain(card.gain, direction, lower, upper) === undefined;
        button.setAttribute("aria-disabled", String(disabled));
      }
    }
  }

  function updateLevel(card, value) {
    const level = Number.isFinite(value);
    card.meter.value = level ? value : -60;
    card.meter.hidden = !level;
    card.level.textContent = db(value);
  }

  function render(snapshot) {
    const present = new Set();
    for (const channel of snapshot.channels) {
      if (!permitted(channel?.id) || present.has(channel.id)) continue;
      const { id } = channel;
      present.add(id);
      const name = typeof channel.name === "string" && channel.name.trim() ? channel.name : id;
      let card = cards.get(id);
      if (!card) {
        const node = template.content.firstElementChild.cloneNode(true);
        const steps = writable ? [[-1, node.querySelector(".gain-down")], [1, node.querySelector(".gain-up")]] : [];
        card = {
          node, steps, title: node.querySelector("h3"), code: node.querySelector(".channel-id"),
          value: node.querySelector(".channel-gain"), meter: node.querySelector("meter"),
          level: node.querySelector(".channel-level"),
        };
        card.title.id = `heading-${id}`;
        node.setAttribute("aria-labelledby", card.title.id);
        const meterLabel = node.querySelector(".meter-label");
        meterLabel.id = `signal-${id}`;
        card.meter.setAttribute("aria-labelledby", `${meterLabel.id} ${card.title.id}`);
        for (const [direction, button] of steps) {
          button.hidden = false;
          button.disabled = false;
          button.setAttribute("aria-describedby", availability.id);
          button.addEventListener("click", () => changeGain(id, direction));
        }
        cards.set(id, card);
        deck.append(node);
      }
      card.title.textContent = name;
      card.code.textContent = name === id ? "" : id;
      card.gain = channel.gain_db;
      card.value.textContent = db(card.gain);
      updateLevel(card, channel.level_db);
      for (const [direction, button] of card.steps) {
        const label = direction === 1 ? "Increase volume on {0}" : "Decrease volume on {0}";
        button.setAttribute("aria-label", tr(label, name));
      }
    }
    for (const [id, card] of cards) {
      if (!present.has(id)) {
        card.node.remove();
        cards.delete(id);
      }
    }
  }

  async function snapshot() {
    if (writable && device?.transport === "tcp") {
      let cached;
      try {
        cached = await api(`${prefix}/cached-status`);
      } catch (error) {
        if (error.httpStatus === 401 || error.httpStatus === 403) throw error;
      }
      if (cached?.state === "ready" && Array.isArray(cached.status?.channels)) return cached;
    }
    return { status: await api(`${prefix}/status`) };
  }

  async function refresh() {
    ready = false;
    const { status, settings_version } = await snapshot();
    if (!Array.isArray(status.channels)) throw new Error("Invalid DSP status.");
    firmware = status.firmware;
    const version = String(settings_version ?? "");
    revision = /^[1-9][0-9]{0,18}$/.test(version) ? version : undefined;
    render(status);
    ready = true;
  }

  async function refreshManually() {
    if (busy) return;
    busy = true;
    setControls();
    show("Reading channels …");
    try {
      if (!device) {
        const { devices } = await api("/devices");
        device = devices.find(item => item?.id === area.device);
        if (!device) {
          show("The assigned area or device is unavailable.", true);
          return;
        }
        byId("operator-area").textContent = `${area.name} · ${device.label}`;
      }
      await refresh();
      show(cards.size ? "" : "None of the assigned channels are available on this device.");
    } catch (error) {
      problem(error, "Could not read the DSP.");
    } finally {
      busy = false;
      setControls();
    }
  }

  async function changeGain(id, direction) {
    const card = cards.get(id);
    const target = nextGain(card?.gain, direction, lower, upper);
    if (!writable || busy || !ready || !revision || device?.transport !== "tcp" ||
        firmware !== "FIR408 V0113P" || target === undefined) return;
    busy = true;
    setControls();
    show("Changing volume …");
    try {
      await api(`${prefix}/gain`, { channel: id, value: target, settings_version: revision });
      await refresh();
      show();
    } catch (error) {
      const message = error.httpStatus === 409
        ? "The DSP settings changed. Review the current volume before trying again."
        : "Could not confirm the volume change. Check the current volume before trying again.";
      if (error.httpStatus !== 401 && error.httpStatus !== 403) {
        try {
          await refresh();
        } catch (refreshError) {
          if (refreshError.httpStatus === 401 || refreshError.httpStatus === 403) error = refreshError;
        }
      } else {
        ready = false;
      }
      problem(error, message);
    } finally {
      busy = false;
      setControls();
    }
  }

  async function updateMeters() {
    if (!document.hidden && ready && !busy && cards.size) {
      try {
        const sample = await api(`${prefix}/live-meters`);
        const levels = new Map(sample.channels.map(channel => [channel.id, channel.level_db]));
        for (const [id, card] of cards) updateLevel(card, levels.get(id));
      } catch (error) {
        if (error.httpStatus === 401) return openLogin();
        if (error.httpStatus === 404) return;
        for (const card of cards.values()) updateLevel(card, undefined);
      }
    }
    setTimeout(updateMeters, 2000);
  }

  byId("refresh").addEventListener("click", refreshManually);
  await refreshManually();
  setTimeout(updateMeters, 2000);
}

function option(value, text) {
  return new Option(text, value);
}

function listEntry(list, title, description, actions = []) {
  const item = document.createElement("li");
  const info = document.createElement("div");
  const label = document.createElement("strong");
  label.textContent = title;
  const details = document.createElement("p");
  details.className = "account-muted";
  details.textContent = description;
  info.append(label, details);
  item.append(info);
  if (actions.length) {
    const tools = document.createElement("div");
    tools.className = "account-actions";
    for (const [action, label, name, handler] of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = action === "Delete" ? "button-danger" : "button-secondary";
      button.textContent = tr(action);
      button.setAttribute("aria-label", tr(label, name));
      button.addEventListener("click", handler);
      tools.append(button);
    }
    item.append(tools);
  }
  list.append(item);
}

function invalid(field, message) {
  field.setCustomValidity(tr(message));
  field.reportValidity();
  field.setCustomValidity("");
}

async function admin(current) {
  const fullAdmin = current.role === "admin";
  if (!fullAdmin && !current.manage_accounts) {
    routeSession(current);
    return;
  }
  const userForm = byId("user-form");
  const areaForm = byId("area-form");
  const userFields = userForm.elements;
  const areaFields = areaForm.elements;
  const userList = byId("user-list");
  const areaList = byId("area-list");
  const content = byId("accounts-admin");
  const newUser = byId("new-user");
  const newArea = byId("new-area");
  const reload = byId("reload-accounts");
  const editorSlot = document.createElement("div");
  editorSlot.className = "user-editor-slot";
  editorSlot.append(userForm);
  byId("new-user-slot").append(editorSlot);
  const { mountUserGrants, mountSurfaceAdmin, saveAccountSurface } = await import("./accounts-surfaces.js");
  const { mountFunctions, encodeFunctions } = await import("./account-functions.js");
  const functions = mountFunctions(byId("user-function-rows"), byId("add-function"), tr);
  const grants = mountUserGrants(byId("user-surface-choices"));
  const catalog = fullAdmin && mountSurfaceAdmin(byId("surface-admin"), { account, openLogin, reloadCatalog });
  byId("surface-admin").hidden = byId("areas-admin").hidden = !fullAdmin;
  if (!fullAdmin) {
    const home = byId("accounts-nav").querySelector("a");
    home.textContent = tr("Assigned controls");
    home.href = accountLink("./operator.html");
  }
  const editable = user => !user.bootstrap && (fullAdmin || (user.role === "surface" && !user.manage_accounts));
  const rows = new Map();
  let users = [], areas = [], devices = [];
  let editing = null, busy = false, role = "surface";

  function userAreas(value = userFields.area.value) {
    const scoped = ["read", "tech", "volume"].includes(role);
    byId("user-area-field").hidden = !scoped;
    const assigned = role === "surface";
    for (const id of ["user-surface-field", "user-functions"]) byId(id).hidden = byId(id).disabled = !assigned;
    byId("user-manage-field").hidden = userFields.manage_accounts.disabled = !assigned || !fullAdmin;
    byId("user-existing-access").hidden = assigned;
    byId("user-existing-role").textContent = tr(roleNames[role]);
    byId("user-individual").hidden = editing?.username === current.username;
    userFields.area.disabled = !scoped;
    userFields.area.required = scoped;
    const eligible = areas.filter(area => {
      if (role === "tech") return area.channels === "*";
      if (role === "volume") return channelsIn(area).length > 0 && channelsIn(area).every(id => outputId.test(id));
      return scoped;
    });
    userFields.area.replaceChildren(option("", tr("Choose an area")),
      ...eligible.map(area => option(area.id, area.name)));
    userFields.area.value = eligible.some(area => area.id === value) ? value : "";
    byId("user-new-area").hidden = !scoped;
    const hint = role === "tech" ? "Technicians need an area with all channels (*)."
      : role === "volume" ? "Volume accounts need an area with a list of outputs." : "";
    byId("user-area-hint").textContent = tr(hint);
    showScope();
  }

  function showScope() {
    const area = areas.find(item => item.id === userFields.area.value);
    const visible = Boolean(area && role === "volume");
    byId("user-volume-scope").hidden = !visible;
    if (visible) {
      byId("user-outputs").textContent = channelsIn(area).join(", ");
      byId("user-min").textContent = db(gainLimit(area.min_gain));
      byId("user-max").textContent = db(gainLimit(area.max_gain));
    }
  }

  function areaDevices(value = areaFields.device.value) {
    areaFields.device.replaceChildren(option("", tr("Choose a device")),
      ...devices.map(device => option(device.id, device.label)));
    const single = areaForm.parentNode === editorSlot && devices.length === 1;
    byId("area-device-field").hidden = single;
    areaFields.device.value = single ? devices[0].id : devices.some(device => device.id === value) ? value : "";
  }

  function newAreaId(name) {
    const stem = name.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "area";
    const taken = new Set(areas.map(item => item.id));
    for (let count = 1; ; count++) {
      const suffix = count === 1 ? "" : "-" + count;
      const id = stem.slice(0, 24 - suffix.length).replace(/-+$/, "") + suffix;
      if (!taken.has(id)) return id;
    }
  }

  function closeArea() {
    const inline = areaForm.parentNode === editorSlot;
    areaForm.reset();
    areaForm.hidden = true;
    byId("areas-admin").append(areaForm);
    byId("save-user").disabled = false;
    return inline;
  }

  function placeEditor() {
    const row = editing && rows.get(editing.username);
    const trigger = row ?? newUser;
    if (row) row.after(editorSlot);
    else byId("new-user-slot").append(editorSlot);
    for (const button of [newUser, ...rows.values()]) {
      button.setAttribute("aria-expanded", String(!userForm.hidden && button === trigger));
    }
    return trigger;
  }

  function closeUser() {
    if (areaForm.parentNode === editorSlot) closeArea();
    const trigger = editing && rows.get(editing.username);
    userForm.reset();
    userForm.hidden = true;
    editing = null;
    content.before(feedback);
    placeEditor();
    return trigger ?? newUser;
  }

  function editUser(user) {
    if (busy) return;
    if (!userForm.hidden && (user?.username ?? null) === (editing?.username ?? null)) {
      closeUser().focus();
      return;
    }
    closeUser();
    editing = user ?? null;
    const self = user?.username === current.username;
    userFields.username.readOnly = Boolean(user);
    userFields.username.value = user?.username ?? "";
    role = user?.role ?? "surface";
    userFields.manage_accounts.checked = Boolean(user?.manage_accounts);
    functions.edit(user?.functions ?? []);
    userFields.password.required = !user;
    userFields.enabled.checked = user?.enabled ?? true;
    userFields.enabled.disabled = self;
    byId("user-password-label").textContent = tr(user ? "New password" : "Password");
    byId("user-editor-title").textContent = user ? tr("Edit {0}", user.username) : tr("New account");
    byId("delete-user").hidden = !user || self;
    if (user) byId("delete-user").setAttribute("aria-label", tr("Delete {0}", user.username));
    grants.edit(user?.username ?? "");
    userForm.hidden = false;
    placeEditor();
    userAreas(user?.area ?? "");
    editorSlot.append(feedback);
    show();
    (user ? userFields.password : userFields.username).focus();
  }

  function editArea(area, inline = false) {
    if (busy) return;
    closeArea();
    if (inline) {
      editorSlot.append(areaForm);
      byId("save-user").disabled = true;
    }
    areaForm.hidden = false;
    areaFields.id.readOnly = Boolean(area);
    byId("area-id-field").hidden = areaFields.id.disabled = inline;
    areaFields.id.value = area?.id ?? "";
    areaFields.name.value = area?.name ?? "";
    const volumeArea = inline && role === "volume";
    byId("area-outputs").hidden = !volumeArea;
    byId("area-channel-field").hidden = areaFields.channels.disabled = volumeArea;
    areaFields.channels.readOnly = inline && role === "tech";
    areaFields.channels.value = area?.channels ?? (areaFields.channels.readOnly ? "*" : "");
    areaFields.min_gain.value = area?.min_gain ?? "-60";
    areaFields.max_gain.value = area?.max_gain ?? "0";
    byId("area-editor-title").textContent = tr(area ? "Edit area" : "New area");
    areaDevices(area?.device ?? "");
    areaForm.after(feedback);
    show();
    (inline || area ? areaFields.name : areaFields.id).focus();
  }

  function renderUsers() {
    const namedAdmin = users.some(user => user.username === "admin" && !user.bootstrap);
    rows.clear();
    const items = users.map(user => {
      const row = document.createElement("li");
      const summary = document.createElement(editable(user) ? "button" : "div");
      summary.className = "user-summary";
      const username = document.createElement("strong");
      username.textContent = user.bootstrap && !namedAdmin ? "admin" : user.username;
      const role = document.createElement("span");
      role.textContent = tr(user.bootstrap ? "Router administrator" : user.role === "surface" ? "Individual assignments" : roleNames[user.role]);
      if (user.manage_accounts && user.role === "surface") role.textContent += " · " + tr("Manage accounts");
      if (!user.enabled) role.textContent += " · " + tr("Disabled");
      const area = document.createElement("span");
      const summaryParts = user.role === "surface" ? grants.assignedSurfaceNames(user.username) :
        user.area ? [areas.find(item => item.id === user.area)?.name ?? user.area] : [];
      const count = user.functions?.length ?? 0;
      if (count) summaryParts.unshift(count === 1 ? tr("1 DSP function") : tr("{0} DSP functions", count));
      area.textContent = summaryParts.join(", ") || "—";
      summary.append(username, role, area);
      if (editable(user)) {
        summary.type = "button";
        summary.setAttribute("aria-label", tr("Edit {0}", user.username));
        role.id = "user-summary-role-" + user.username;
        area.id = "user-summary-area-" + user.username;
        summary.setAttribute("aria-describedby", role.id + " " + area.id);
        summary.setAttribute("aria-controls", userForm.id);
        summary.addEventListener("click", () => editUser(user));
        rows.set(user.username, summary);
      }
      row.append(summary);
      return row;
    });
    userList.replaceChildren(...items);
    placeEditor();
  }

  function renderAreas() {
    areaList.replaceChildren();
    byId("no-areas").hidden = Boolean(areas.length);
    for (const area of areas) {
      const device = devices.find(item => item.id === area.device);
      const channels = area.channels === "*" ? tr("All channels") : channelsIn(area).join(", ");
      const range = tr("Allowed volume range from {0} to {1}", db(gainLimit(area.min_gain)), db(gainLimit(area.max_gain)));
      listEntry(areaList, area.name, [device?.label ?? area.device, channels, range].join(" · "), [
        ["Edit", "Edit {0}", area.name, () => editArea(area)],
        ["Delete", "Delete {0}", area.name, () => {
          if (!busy && confirm(tr("Delete area {0}?", area.name))) {
            void mutate("areas", { action: "delete", id: area.id }, "Area deleted.",
              "Could not delete the area. The area may still be assigned to an account.");
          }
        }],
      ]);
    }
  }

  async function reloadCatalog() {
    const [surfaces, access] = await Promise.all([account(fullAdmin ? "surfaces" : "surface-catalog"), account("surface-grants")]);
    if (![surfaces.surfaces, access.grants].every(Array.isArray)) throw new Error("Could not load control surfaces.");
    grants.setCatalog(surfaces.surfaces, access.grants, devices, fullAdmin);
    if (fullAdmin) catalog.setCatalog(surfaces.surfaces, areas);
    renderUsers();
  }

  async function load() {
    const [userData, areaData, registry] = await Promise.all([account("users"), account("areas"), api("/devices")]);
    if (![userData.users, areaData.areas, registry.devices].every(Array.isArray)) throw new Error("Invalid account data.");
    users = userData.users;
    areas = areaData.areas;
    devices = registry.devices;
    functions.setDevices(devices);
    if (editing) {
      const current = users.find(user => user.username === editing.username);
      if (!current || current.recipient_revision !== editing.recipient_revision) closeUser();
    }
    userAreas();
    areaDevices();
    renderAreas();
    try {
      await reloadCatalog();
    } catch (error) {
      // User and area management remain available when the surface catalog is offline.
      if (error.httpStatus === 401) throw error;
      renderUsers();
      content.hidden = false;
      throw new Error("Could not load control surfaces.");
    }
    content.hidden = false;
  }

  function setBusy(value) {
    busy = value;
    content.setAttribute("aria-busy", String(value));
    content.inert = value;
    reload.disabled = value;
  }

  async function refresh() {
    if (busy) return;
    setBusy(true);
    show("Loading accounts and areas …");
    try {
      await load();
      show();
    } catch (error) {
      problem(error, "Could not load accounts and areas.");
    } finally {
      setBusy(false);
    }
  }

  async function mutate(resource, payload, success, failure) {
    if (busy) return;
    setBusy(true);
    show("Saving …");
    try {
      try {
        await account(resource, payload);
      } catch (error) {
        const autoId = resource === "areas" && payload.action === "create" && areaForm.parentNode === editorSlot;
        if (!autoId || error.httpStatus !== 409 || error.message !== "This area ID is already in use.") throw error;
        // A concurrent creation took our proposed ID. Keep both drafts and use the next available ID.
        const data = await account("areas");
        if (!Array.isArray(data.areas)) throw error;
        areas = data.areas;
        payload.id = newAreaId(payload.name);
        await account(resource, payload);
      }
      let focus;
      if (resource === "users") {
        closeUser();
        focus = newUser;
      } else if (payload.action !== "delete" || areaFields.id.value === payload.id) {
        const inline = closeArea();
        focus = inline ? userFields.area : newArea;
        if (inline) editorSlot.append(feedback);
        else byId("areas-admin").append(feedback);
      }
      try {
        await load();
        if (focus === userFields.area) userAreas(payload.id);
        show(success);
      } catch (error) {
        problem(error, "The change was saved. Refresh the lists to see it.");
      }
      setBusy(false);
      focus?.focus();
    } catch (error) {
      setBusy(false);
      problem(error, failure);
    }
  }

  async function saveUser() {
    if (busy || areaForm.parentNode === editorSlot) return;
    const username = userFields.username.value.trim();
    const password = userFields.password.value;
    const area = userFields.area.disabled ? "" : userFields.area.value;
    const enabled = userFields.enabled.checked;
    if (!usernameId.test(username)) {
      return invalid(userFields.username, "Use letters or digits, followed by up to 31 letters, digits, dots, hyphens or underscores.");
    }
    if (!editing && (["dsp", "admin"].includes(username) || users.some(user => user.username === username))) {
      return invalid(userFields.username, "This username is already in use.");
    }
    if (encoder.encode(password).length > 256) return invalid(userFields.password, "Enter a password of at most 256 UTF-8 bytes.");
    if (editing?.username === current.username && (role !== "admin" || !enabled)) {
      return show("This action is outside your account permissions.", true);
    }
    const entries = role === "surface" ? functions.read() : [];
    if (!entries) return;
    const manage = role === "surface" && fullAdmin && userFields.manage_accounts.checked;
    const wire = encodeFunctions(entries);
    const originalWire = encodeFunctions(editing?.functions ?? []);
    const rightsChanged = !editing || role !== editing.role || area !== (editing.area ?? "") ||
      wire !== originalWire || manage !== Boolean(editing.manage_accounts);
    const statusChanged = !editing || enabled !== editing.enabled;
    const draft = role === "surface" ? grants.changes() : [];
    let payload;
    if (rightsChanged || (statusChanged && password)) {
      payload = { action: editing ? "save" : "create", username, role, area };
      if (role === "surface") Object.assign(payload, { functions: wire, manage_accounts: manage ? "1" : "0" });
      if (password) payload.password = password;
      if (statusChanged) payload.enabled = enabled ? "1" : "0";
    } else if (statusChanged) payload = { action: "enabled", username, enabled: enabled ? "1" : "0" };
    else if (password) payload = { action: "password", username, password };

    setBusy(true);
    show("Saving …");
    try {
      if (payload) {
        if (editing?.recipient_revision) payload.recipient_revision = editing.recipient_revision;
        const saved = await account("users", payload);
        const record = { username, role, area, enabled, functions: entries, manage_accounts: manage,
          recipient_revision: saved.recipient_revision };
        if (!editing) {
          editing = record;
          users.push(record);
        } else {
          Object.assign(editing, record);
        }
        userFields.username.readOnly = true;
        userFields.password.value = "";
        userFields.password.required = false;
        byId("user-password-label").textContent = tr("New password");
        byId("user-editor-title").textContent = tr("Edit {0}", username);
        byId("delete-user").hidden = username === current.username;
        byId("delete-user").setAttribute("aria-label", tr("Delete {0}", username));
        renderUsers();
      }
      for (const change of draft) {
        try {
          await saveAccountSurface(account, username, editing?.recipient_revision, change);
          grants.saved(username, change);
          if (change.compiled) await reloadCatalog();
        } catch (error) {
          if (error.httpStatus === 401) openLogin();
          else if (error.httpStatus === 409 && ["The published surface has changed. Reload and try again.",
            "The surface grant has changed. Reload and try again.", "The selected area has changed. Reload and try again.",
            "The selected account has changed. Reload and try again."].includes(error.message)) {
            show("Reload to review the current surface permissions before saving again.", true);
          } else show("Account saved. Its surface permissions still need to be saved.", true);
          return;
        }
      }
      closeUser();
      try {
        await load();
        show("Account saved.");
      } catch (error) {
        problem(error, "The change was saved. Refresh the lists to see it.");
      }
      setBusy(false);
      (rows.get(username) ?? newUser).focus();
    } catch (error) {
      problem(error, "Could not save the account.");
    } finally {
      setBusy(false);
      if (!userForm.hidden) byId("save-user").focus();
    }
  }

  userForm.addEventListener("submit", event => {
    event.preventDefault();
    void saveUser();
  });

  areaForm.addEventListener("submit", event => {
    event.preventDefault();
    const { id, name, device, channels, min_gain: min, max_gain: max } = areaFields;
    const label = name.value.trim();
    const key = id.disabled ? newAreaId(label) : id.value.trim();
    const outputs = byId("area-outputs");
    const allowed = outputs.hidden ? channels.value.split(",").map(channel => channel.trim()) :
      [...outputs.querySelectorAll("input:checked")].map(input => input.value);
    if (!areaId.test(key)) return invalid(id, "Use lowercase letters or digits, followed by up to 23 lowercase letters, digits or hyphens.");
    if (!id.readOnly && areas.some(area => area.id === key)) return invalid(id, "This area ID is already in use.");
    if (!label || encoder.encode(label).length > 80) return invalid(name, "Enter a name of at most 80 UTF-8 bytes.");
    if (!allowed.length) return invalid(outputs.querySelector("input"), "Choose at least one output.");
    if (!(allowed.length === 1 && allowed[0] === "*") &&
        (new Set(allowed).size !== allowed.length || allowed.some(channel => !channelId.test(channel)))) {
      return invalid(channels, "Enter each channel once or use *.");
    }
    const decimal = /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
    if (!decimal.test(min.value)) return invalid(min, "Use decimal numbers for the volume limits.");
    if (!decimal.test(max.value)) return invalid(max, "Use decimal numbers for the volume limits.");
    if (min.valueAsNumber > max.valueAsNumber) return invalid(min, "Minimum volume cannot exceed maximum volume.");
    void mutate("areas", { action: id.readOnly ? "save" : "create", id: key, name: label, device: device.value, channels: allowed.join(","),
      min_gain: min.value, max_gain: max.value }, "Area saved.", "Could not save the area.");
  });

  for (let i = 1; i <= 8; i++) {
    const label = document.createElement("label");
    label.className = "account-check";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = "Out" + i;
    label.append(input, input.value);
    byId("area-outputs").querySelector(".output-choices").append(label);
  }

  byId("user-individual").addEventListener("click", () => {
    if (!fullAdmin || editing?.username === current.username) return;
    role = "surface";
    if (areaForm.parentNode === editorSlot) closeArea();
    userAreas();
    byId("add-function").focus();
  });
  userFields.area.addEventListener("change", showScope);
  newUser.addEventListener("click", () => editUser());
  newArea.addEventListener("click", () => editArea());
  byId("user-new-area").addEventListener("click", () => editArea(null, true));
  byId("cancel-user").addEventListener("click", () => closeUser().focus());
  byId("cancel-area").addEventListener("click", () => {
    if (closeArea()) {
      editorSlot.append(feedback);
      byId("user-new-area").focus();
    } else newArea.focus();
    show();
  });
  byId("delete-user").addEventListener("click", () => {
    if (!busy && editing && editing.username !== current.username && confirm(tr("Delete account {0}?", editing.username))) {
      const payload = { action: "delete", username: editing.username };
      if (editing.recipient_revision) payload.recipient_revision = editing.recipient_revision;
      void mutate("users", payload, "Account deleted.", "Could not delete the account.");
    }
  });
  reload.addEventListener("click", refresh);
  byId("accounts-nav").hidden = false;
  activeUser(current);
  await refresh();
}

async function start() {
  initLanguage();
  translate(document);
  for (const link of document.querySelectorAll("[data-account-link]")) link.href = accountLink(link.href);
  const page = document.body.dataset.accountPage;
  if (page === "login") {
    await login();
    return;
  }
  show("Checking sign-in …");
  const current = await session();
  if (page === "accounts") await admin(current);
  if (page === "operator") await operator(current);
}

addEventListener("pageshow", event => {
  if (event.persisted) location.reload();
});
start().catch(error => problem(error, "Could not check the sign-in."));
