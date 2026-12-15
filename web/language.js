// Shared by the console and host pages that do not need its message catalogs.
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

export function languageLink(href) {
  if (!supported(preference)) return String(href);
  const target = new URL(href, globalThis.location.href);
  target.searchParams.set("lang", preference);
  return target.href;
}

export function initLanguage({ canSwitch = () => true } = {}) {
  document.documentElement.lang = language;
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
