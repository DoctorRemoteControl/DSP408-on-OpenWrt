import { formatMessage, initLanguage, language, languageLink, locale } from "./i18n.js";
import { storedDbStep } from "./db-steps.js";

const messages = {
  "DSP408 · Sign in": "DSP408 · Anmelden",
  "DSP408 · Accounts and areas": "DSP408 · Konten und Bereiche",
  "DSP408 · Control surfaces": "DSP408 · Bedienoberflächen",
  "DSP408 · Volume": "DSP408 · Lautstärke",
  "Sign in": "Anmelden",
  "Sign out": "Abmelden",
  "Username": "Benutzername",
  "Password": "Passwort",
  "Account": "Konto",
  "Administration": "Verwaltung",
  "Control panel": "Bedienkonsole",
  "Control surfaces": "Bedienoberflächen",
  "Accounts and areas": "Konten und Bereiche",
  "Accounts": "Konten",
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
  "Permissions": "Rechte",
  "Enabled": "Aktiv",
  "Disabled": "Deaktiviert",
  "New account": "Neues Konto",
  "New area": "Neuer Bereich",
  "Edit permissions": "Rechte ändern",
  "Edit permissions for {0}": "Rechte für {0} ändern",
  "Set password": "Passwort setzen",
  "Set password for {0}": "Passwort für {0} setzen",
  "Deactivate": "Deaktivieren",
  "Deactivate {0}": "{0} deaktivieren",
  "Activate": "Aktivieren",
  "Activate {0}": "{0} aktivieren",
  "Surface permissions": "Oberflächenfreigaben",
  "Surface permissions for {0}": "Oberflächenfreigaben für {0}",
  "Edit area": "Bereich bearbeiten",
  "Edit": "Bearbeiten",
  "Edit {0}": "{0} bearbeiten",
  "Delete": "Löschen",
  "Delete {0}": "{0} löschen",
  "Delete account {0}?": "Konto {0} löschen?",
  "Delete area {0}?": "Bereich {0} löschen?",
  "Save account": "Konto speichern",
  "Save permissions": "Rechte speichern",
  "Save password": "Passwort speichern",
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
  "Account saved. Its surface permissions still need to be saved.": "Konto gespeichert. Seine Oberflächenfreigaben müssen noch gespeichert werden.",
  "Ask another administrator to change your permissions and assign a surface.": "Bitte einen anderen Admin, deine Rechte zu ändern und dir eine Oberfläche zuzuweisen.",
  "Choose at least one element for this account.": "Wähle mindestens ein Element für dieses Konto aus.",
  "Password updated.": "Passwort geändert.",
  "Account deactivated.": "Konto deaktiviert.",
  "Account activated.": "Konto aktiviert.",
  "Area saved.": "Bereich gespeichert.",
  "Account deleted.": "Konto gelöscht.",
  "Area deleted.": "Bereich gelöscht.",
  "The change was saved. Refresh the lists to see it.": "Die Änderung wurde gespeichert. Aktualisiere die Listen, um sie anzuzeigen.",
  "Could not save the account.": "Das Konto konnte nicht gespeichert werden.",
  "Could not set the password.": "Das Passwort konnte nicht gesetzt werden.",
  "Could not update the account status.": "Der Kontostatus konnte nicht geändert werden.",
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
const go = href => location.replace(languageLink(href));
const feedback = document.querySelector("[data-account-status]");

function show(message = "", error = false) {
  feedback.textContent = tr(message);
  feedback.dataset.state = error ? "error" : "";
}

function problem(error, message) {
  if (error.httpStatus === 401) go("./");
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

function routeSession(current) {
  if (current.role === "tech") go("./devices.html?account=1");
  else if (current.role !== "admin") go("./operator.html");
  else go("./");
}

function activeUser(current) {
  byId("signed-in").textContent = tr("Signed in as {0}", current.username);
  byId("sign-out").addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    show("Signing out …");
    try {
      await account("logout", {});
      go("./");
    } catch (error) {
      problem(error, "Could not sign out.");
      button.disabled = false;
    }
  });
}

async function login() {
  const form = byId("login");
  const fields = form.querySelector("fieldset");
  const entered = form.elements;
  const menu = new URLSearchParams(location.search).get("view") === "menu";
  function showSession(current) {
    const admin = current.role === "admin";
    if (admin || (menu && current.role === "tech")) {
      byId("login-panel").hidden = true;
      byId("admin-home").hidden = false;
      byId("admin-title").textContent = tr(admin ? "Administration" : "Account");
      byId("manage-accounts").hidden = !admin;
      activeUser(current);
      show();
    } else {
      routeSession(current);
    }
  }

  show("Checking sign-in …");
  try {
    showSession(await session());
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
      const current = await account("login", body);
      form.reset();
      showSession(validSession(current) ? current : await session());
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
    const { mountSurfaceOperator } = await import("./surface-operator.js");
    document.title = tr("DSP408 · Control surfaces");
    byId("operator").hidden = false;
    byId("operator-title").textContent = tr("Control surfaces");
    byId("operator-channels").hidden = byId("refresh").hidden = true;
    root.hidden = false;
    activeUser(current);
    show();
    await mountSurfaceOperator(root, { api, onUnauthorized: () => go("./"),
      sessionTools: byId("sign-out"), sessionStatus: feedback });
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
        if (error.httpStatus === 401) return go("./");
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
      button.className = action === "Delete" ? "account-danger" : "account-secondary";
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
  if (current.role !== "admin") {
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
  const { mountFirstSurface, mountSurfaceAdmin } = await import("./accounts-surfaces.js");
  const firstSurface = mountFirstSurface(byId("user-surface-field"));
  let users = [];
  let areas = [];
  let devices = [];
  let busy = false;
  let surfaceAdmin;
  let userMode = "new";
  let editedRole;

  function userAreas(value = userFields.area.value) {
    const { role } = userFields;
    const showPermissions = userMode !== "password";
    const visible = showPermissions && role.value !== "admin" && role.value !== "surface";
    byId("user-area-field").hidden = !visible;
    byId("user-surface-field").hidden = !showPermissions || role.value !== "surface" || editedRole === "surface";
    userFields.area.disabled = !visible;
    userFields.area.required = visible;
    const eligible = areas.filter(area => {
      if (role.value === "tech") return area.channels === "*";
      if (role.value === "volume") return channelsIn(area).every(id => outputId.test(id)) && channelsIn(area).length > 0;
      return visible;
    });
    userFields.area.replaceChildren(option("", tr("Choose an area")),
      ...eligible.map(area => option(area.id, area.name)));
    userFields.area.value = eligible.some(area => area.id === value) ? value : "";
    byId("user-new-area").hidden = !visible || Boolean(eligible.length);
    const hint = role.value === "tech" ? "Technicians need an area with all channels (*)."
      : role.value === "volume" ? "Volume accounts need an area with a list of outputs." : "";
    byId("user-area-hint").textContent = tr(hint);
  }

  function areaDevices(value = areaFields.device.value) {
    areaFields.device.replaceChildren(option("", tr("Choose a device")),
      ...devices.map(device => option(device.id, device.label)));
    areaFields.device.value = devices.some(device => device.id === value) ? value : "";
  }

  function editUser(user, mode = user ? "rights" : "new") {
    if (busy) return;
    userMode = mode;
    editedRole = user?.role;
    userForm.reset();
    firstSurface.reset();
    userForm.hidden = false;
    userFields.username.readOnly = Boolean(user);
    userFields.username.value = user?.username ?? "";
    userFields.role.value = user?.role ?? "read";
    userFields.role.disabled = byId("user-role-field").hidden = mode === "password";
    userFields.password.disabled = byId("user-password-field").hidden = mode === "rights";
    byId("user-editor-title").textContent = tr(mode === "password" ? "Set password" : user ? "Edit permissions" : "New account");
    byId("save-user").textContent = tr(mode === "password" ? "Save password" : user ? "Save permissions" : "Save account");
    userAreas(user?.area ?? "");
    (mode === "password" ? userFields.password : user ? userFields.role : userFields.username).focus();
  }

  function editArea(area) {
    if (busy) return;
    areaForm.reset();
    areaForm.hidden = false;
    areaFields.id.readOnly = Boolean(area);
    areaFields.id.value = area?.id ?? "";
    areaFields.name.value = area?.name ?? "";
    areaFields.channels.value = area?.channels ?? "";
    areaFields.min_gain.value = area?.min_gain ?? "-60";
    areaFields.max_gain.value = area?.max_gain ?? "0";
    byId("area-editor-title").textContent = tr(area ? "Edit area" : "New area");
    areaDevices(area?.device ?? "");
    (area ? areaFields.name : areaFields.id).focus();
  }

  function closeEditor(form, focus) {
    form.reset();
    form.hidden = true;
    focus.focus();
  }

  async function load() {
    const [userData, areaData, registry] = await Promise.all([account("users"), account("areas"), api("/devices")]);
    if (![userData.users, areaData.areas, registry.devices].every(Array.isArray)) throw new Error("Invalid account data.");
    users = userData.users;
    areas = areaData.areas;
    devices = registry.devices;
    userAreas();
    areaDevices();
    await surfaceAdmin?.setAccountData({ users, areas });
    const namedAdmin = users.some(user => user.username === "admin" && !user.bootstrap);
    if (users.some(user => user.bootstrap && user.username === current.username)) {
      byId("signed-in").textContent = tr("Signed in as {0}", namedAdmin ? current.username : "admin");
    }
    userList.replaceChildren();
    for (const user of users) {
      const area = areas.find(item => item.id === user.area);
      const state = user.enabled ? "Enabled" : "Disabled";
      const description = user.bootstrap ? [tr("Router administrator")] : [tr(roleNames[user.role]), tr(state)];
      if (area) description.push(area.name);
      const actions = user.bootstrap ? [] : [
        ["Edit permissions", "Edit permissions for {0}", user.username, () => editUser(user)],
        ["Set password", "Set password for {0}", user.username, () => editUser(user, "password")],
        ...(user.role === "surface" ? [["Surface permissions", "Surface permissions for {0}", user.username,
          () => { if (!busy) surfaceAdmin?.focusGrant(user.username); }]] : []),
        user.enabled ? ["Deactivate", "Deactivate {0}", user.username, () => switchAccount(user, false)]
          : ["Activate", "Activate {0}", user.username, () => switchAccount(user, true)],
        ["Delete", "Delete {0}", user.username, () => {
          if (!busy && confirm(tr("Delete account {0}?", user.username))) {
            mutate("users", { action: "delete", username: user.username }, "Account deleted.", "Could not delete the account.");
          }
        }],
      ];
      listEntry(userList, user.bootstrap && !namedAdmin ? "admin" : user.username, description.join(" · "), actions);
    }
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
            mutate("areas", { action: "delete", id: area.id }, "Area deleted.",
              "Could not delete the area. The area may still be assigned to an account.");
          }
        }],
      ]);
    }
    content.hidden = false;
  }

  function setBusy(value) {
    busy = value;
    content.setAttribute("aria-busy", String(value));
    reload.disabled = value;
    userForm.querySelector("fieldset").disabled = value;
    areaForm.querySelector("fieldset").disabled = value;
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

  function switchAccount(user, enabled) {
    void mutate("users", { action: "enabled", username: user.username, enabled: enabled ? "1" : "0" },
      enabled ? "Account activated." : "Account deactivated.", "Could not update the account status.");
  }

  async function mutate(resource, payload, success, failure, initialGrant) {
    if (busy) return;
    setBusy(true);
    show("Saving …");
    try {
      await account(resource, payload);
      if (resource === "users" && payload.action !== "enabled" &&
          (payload.action === "save" || userFields.username.value === payload.username)) {
        closeEditor(userForm, newUser);
      }
      if (resource === "areas" && (payload.action === "save" || areaFields.id.value === payload.id)) {
        closeEditor(areaForm, newArea);
      }
      let pendingGrant;
      if (initialGrant) {
        try {
          await account("surface-grants", { action: "save", username: payload.username,
            id: initialGrant.id, widgets: initialGrant.widgets.join(",") });
        } catch (error) {
          if (error.httpStatus === 401) {
            go("./");
            return;
          }
          pendingGrant = initialGrant;
        }
      }
      try {
        await load();
        if (pendingGrant) {
          surfaceAdmin?.focusGrant(payload.username, pendingGrant);
          show("Account saved. Its surface permissions still need to be saved.", true);
        } else show(success);
      } catch (error) {
        problem(error, pendingGrant ? "Account saved. Its surface permissions still need to be saved."
          : "The change was saved. Refresh the lists to see it.");
      }
    } catch (error) {
      problem(error, failure);
    } finally {
      setBusy(false);
    }
  }

  userForm.addEventListener("submit", event => {
    event.preventDefault();
    const username = userFields.username.value.trim();
    const { role, area, password } = userFields;
    if (!usernameId.test(username)) {
      return invalid(userFields.username, "Use letters or digits, followed by up to 31 letters, digits, dots, hyphens or underscores.");
    }
    if (userMode === "new" && (["dsp", "admin"].includes(username) || users.some(user => user.username === username))) {
      return invalid(userFields.username, "This username is already in use.");
    }
    if (encoder.encode(password.value).length > 256) return invalid(password, "Enter a password of at most 256 UTF-8 bytes.");
    if (userMode === "password") {
      void mutate("users", { action: "password", username, password: password.value }, "Password updated.", "Could not set the password.");
      return;
    }
    const grant = byId("user-surface-field").hidden ? undefined : firstSurface.selection();
    if (grant && !grant.widgets.length) return show("Choose at least one element for this account.", true);
    if (grant && username === current.username) {
      return show("Ask another administrator to change your permissions and assign a surface.", true);
    }
    mutate("users", {
      action: "save", username, role: role.value, area: area.disabled ? "" : area.value,
      ...(userMode === "new" ? { enabled: "1", password: password.value } : {}),
    }, "Account saved.", "Could not save the account.", grant);
  });

  areaForm.addEventListener("submit", event => {
    event.preventDefault();
    const { id, name, device, channels, min_gain: min, max_gain: max } = areaFields;
    const key = id.value.trim();
    const label = name.value.trim();
    const allowed = channels.value.split(",").map(channel => channel.trim());
    if (!areaId.test(key)) return invalid(id, "Use lowercase letters or digits, followed by up to 23 lowercase letters, digits or hyphens.");
    if (!id.readOnly && areas.some(area => area.id === key)) return invalid(id, "This area ID is already in use.");
    if (!label || encoder.encode(label).length > 80) return invalid(name, "Enter a name of at most 80 UTF-8 bytes.");
    if (!(allowed.length === 1 && allowed[0] === "*") &&
        (new Set(allowed).size !== allowed.length || allowed.some(channel => !channelId.test(channel)))) {
      return invalid(channels, "Enter each channel once or use *.");
    }
    const decimal = /^-?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
    if (!decimal.test(min.value)) return invalid(min, "Use decimal numbers for the volume limits.");
    if (!decimal.test(max.value)) return invalid(max, "Use decimal numbers for the volume limits.");
    if (min.valueAsNumber > max.valueAsNumber) return invalid(min, "Minimum volume cannot exceed maximum volume.");
    mutate("areas", {
      action: "save", id: key, name: label, device: device.value, channels: allowed.join(","),
      min_gain: min.value, max_gain: max.value,
    }, "Area saved.", "Could not save the area.");
  });

  userFields.role.addEventListener("change", () => userAreas());
  newUser.addEventListener("click", () => editUser());
  newArea.addEventListener("click", () => editArea());
  byId("user-new-area").addEventListener("click", () => editArea());
  byId("cancel-user").addEventListener("click", () => closeEditor(userForm, newUser));
  byId("cancel-area").addEventListener("click", () => closeEditor(areaForm, newArea));
  reload.addEventListener("click", refresh);
  byId("accounts-nav").hidden = false;
  activeUser(current);
  await refresh();
  surfaceAdmin = mountSurfaceAdmin(byId("surface-admin"), { account, openLogin: () => go("./"),
    onSurfaces: firstSurface.setSurfaces });
  await surfaceAdmin.setAccountData({ users, areas });
}

async function start() {
  initLanguage();
  translate(document);
  for (const link of document.querySelectorAll("[data-account-link]")) link.href = languageLink(link.href);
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
