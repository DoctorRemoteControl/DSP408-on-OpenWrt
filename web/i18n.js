import { consoleMessages } from "./messages-console.js";
import { settingsMessages } from "./messages-settings.js";
import { wlanMessages } from "./messages-wlan.js";
import faderMessages from "./messages-faders.js";
import surfaceMessages from "./messages-surfaces.js";

const messages = {
  ...consoleMessages, ...settingsMessages, ...wlanMessages, ...faderMessages, ...surfaceMessages,
  "DSP408 · Control Panel": "DSP408 · Bedienkonsole",
  "DSP408 · Live Meters": "DSP408 · Live-Pegel",
  "Test mode": "Testbetrieb",
  "Reading firmware version …": "Firmwareversion wird gelesen …",
  "Configuration name": "Konfiguration",
  "Open presets": "Presets öffnen",
  "Connecting to the DSP …": "Verbindung zum DSP wird aufgebaut …",
  "Control panel views": "Ansichten der DSP-Konsole",
  "Menu": "Menü",
  "Close menu": "Menü schließen",
  "Input GEQ": "Eingangs-GEQ",
  "This firmware has no input GEQ.": "Diese Firmware hat keinen Eingangs-GEQ.",
  "This host does not expose input GEQ values for {0}.": "Dieser Host stellt für {0} keine Eingangs-GEQ-Werte bereit.",
  "Input GEQ values are unavailable on this connection.": "Für diese Verbindung sind keine Eingangs-GEQ-Werte verfügbar.",
  "Stored input GEQ · Read only": "Gespeicherter Eingangs-GEQ · Nur lesen",
  "Invalid GEQ response for {0}": "Ungültige GEQ-Antwort für {0}",
  "No confirmed GEQ bands for {0}.": "Für {0} liegen keine bestätigten GEQ-Bandwerte vor.",
  "Settings refresh requested": "Aktualisierung der Geräteeinstellungen angefordert",
  "Preset directory": "Preset-Verzeichnis",
  "Factory preset": "Werkspreset",
  "Availability unknown": "Belegung unbekannt",
  "Channel PEQ bypassed": "Kanal-PEQ im Bypass",
  "Common": "Gemeinsam",
  "Channel controls": "Kanalbearbeitung",
  "Overview": "Übersicht",
  "Channel": "Kanal",
  "Channels": "Kanäle",
  "Routing": "Routing",
  "Crossovers": "Weichen",
  "Diagnostics": "Diagnose",
  "Device settings": "Geräteeinstellungen",
  "Channel level indicators": "Pegelanzeigen der Kanäle",
  "Sign in to edit": "Zum Bearbeiten anmelden",
  "Read the channel status under Overview → Gain before making changes to the DSP.": "Vor Änderungen am DSP den Kanalstatus unter Übersicht → Gain lesen.",
  "Read channel status": "Kanalstatus lesen",
  "Read levels once": "Pegel einmal lesen",
  "Channel status": "Kanalstatus",
  "Last level reading": "Letzte Pegelmessung",
  "Soundcheck meters": "Soundcheck-Pegel",
  "Close": "Schließen",
  "Inputs": "Eingänge",
  "Outputs": "Ausgänge",
  "Show channels": "Angezeigte Kanäle",
  "All": "Alle",
  "Edit channel": "Kanal bearbeiten",
  "Select channel": "Kanal wählen",
  "Routing matrix": "Routingmatrix",
  "Full screen routing": "Routing im Vollbild",
  "Full screen": "Vollbild",
  "Close routing workspace": "Routing schließen",
  "Output crossovers": "Frequenzweichen der Ausgänge",
  "Full screen crossovers": "Frequenzweichen im Vollbild",
  "Close crossover workspace": "Frequenzweichen schließen",
  "Device diagnostics": "Gerätediagnose",
  "Router Wi-Fi settings": "WLAN-Einstellungen des Routers",
  "Download the OpenAPI specification": "OpenAPI-Spezifikation herunterladen",
  "Gain": "Verstärkung",
  "Reading mute status …": "Stummschaltung wird gelesen …",
  "Mute": "Stummschalten",
  "Level": "Pegel",
  "Target gain": "Zielverstärkung",
  "Apply": "Übernehmen",
  "Phase": "Phase",
  "Delay": "Verzögerung",
  "Live meters": "Live-Pegel",
  "Last reading": "Letzte Messung",
  "Loading saved meter reading …": "Gespeicherte Pegel werden geladen …",
  "Channel levels": "Kanalpegel",
  "Discard unapplied changes and switch language?": "Ungespeicherte Änderungen verwerfen und Sprache wechseln?",
};

const preferenceKey = "dsp408.ui.language";
function supported(value) { return value === "en" || value === "de"; }

export function chooseLanguage(preference, languages = []) {
  if (supported(preference)) return preference;
  for (const tag of languages) {
    const code = String(tag).toLowerCase().split("-")[0];
    if (supported(code)) return code;
  }
  return "en";
}

function savedPreference() {
  try { return globalThis.localStorage?.getItem(preferenceKey); } catch { return null; }
}
function remember(value) {
  try {
    globalThis.localStorage.setItem(preferenceKey, value);
    return true;
  } catch {
    return false;
  }
}

const requested = new URLSearchParams(globalThis.location?.search).get("lang");
const preference = supported(requested) ? requested : savedPreference();
export const language = chooseLanguage(preference, globalThis.navigator?.languages ?? [globalThis.navigator?.language]);
export const locale = language === "de" ? "de-DE" : "en-GB";

export function formatMessage(message, values) {
  return message.replace(/\{(\d+)\}/g, (placeholder, index) =>
    Number(index) < values.length ? String(values[index]) : placeholder);
}

export function t(key, ...values) {
  const message = language === "de" && Object.hasOwn(messages, key) ? messages[key] : key;
  return values.length ? formatMessage(message, values) : message;
}

export function languageLink(href) {
  if (!supported(preference)) return String(href);
  const target = new URL(href, globalThis.location.href);
  target.searchParams.set("lang", preference);
  return target.href;
}

function translateMarkup(root) {
  for (const node of root.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n || node.textContent);
  for (const [marker, attr] of [["data-i18n-aria", "aria-label"], ["data-i18n-title", "title"]]) {
    for (const node of root.querySelectorAll("[" + marker + "]")) {
      node.setAttribute(attr, t(node.getAttribute(marker) || node.getAttribute(attr)));
    }
  }
  for (const template of root.querySelectorAll("template")) translateMarkup(template.content);
}

export function initLanguage({ canSwitch = () => true } = {}) {
  document.documentElement.lang = language;
  translateMarkup(document);
  if (supported(requested) && remember(requested)) {
    const page = new URL(location.href);
    page.searchParams.delete("lang");
    // A bookmark should follow later preferences. Keep the handoff if storage is unavailable.
    globalThis.history?.replaceState(globalThis.history.state, "", page.href);
  }
  const selector = document.getElementById("ui-language");
  selector.value = language;
  selector.addEventListener("change", () => {
    const next = selector.value;
    if (next === language) return;
    if (!supported(next) || !canSwitch(next)) {
      selector.value = language;
      return;
    }
    remember(next);
    const page = new URL(location.href);
    page.searchParams.set("lang", next);
    location.replace(page.href);
  });
}
