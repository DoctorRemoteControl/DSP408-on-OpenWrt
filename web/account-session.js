import { language, languageLink } from "./language.js";

export function accountLink(href) {
  const url = new URL(languageLink(href), location.href);
  const version = document.querySelector('meta[name="dsp408-ui-version"]')?.content;
  if (version) url.searchParams.set("v", version);
  return url.href;
}

export function sessionHome(role) {
  return role === "admin" || role === "tech" ? "./devices.html?account=1" : "./operator.html";
}

// The bootstrap administrator can sign in as "admin" with the internal username "dsp".
// Remember only the chosen label in this tab. The server session determines access.
const aliasKey = "dsp408.bootstrap-admin-label";
export function rememberLoginName(session, enteredName) {
  try {
    if (session?.username === "dsp" && session.role === "admin" && enteredName === "admin")
      sessionStorage.setItem(aliasKey, "admin");
    else sessionStorage.removeItem(aliasKey);
  } catch { /* The session remains usable when browser storage is disabled. */ }
}

export function bindSignOut(button, session, logout, onError) {
  let name = session?.username;
  if (name === "dsp" && session.role === "admin") {
    try {
      if (sessionStorage.getItem(aliasKey) === "admin") name = "admin";
    } catch { /* Use the session username. */ }
  }
  const action = language === "de" ? "Abmelden" : "Sign out";
  button.textContent = name ? name + " · " + action : action;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await logout();
      rememberLoginName(null);
      location.replace(accountLink("./"));
    } catch (error) {
      button.disabled = false;
      onError(error);
    }
  });
}

export const sessionMessages = {
  "Username": "Benutzername",
  "Password": "Passwort",
  "Checking sign-in …": "Anmeldung wird geprüft …",
  "Could not check the sign-in.": "Die Anmeldung konnte nicht geprüft werden.",
  "This action is outside your account permissions.": "Dein Konto hat für diese Aktion keine Berechtigung.",
};

export const roleNames = { admin: "Administrator", tech: "Technician", volume: "Volume only", read: "Read-only", surface: "Control surfaces" };
const endpoint = "./cgi-bin/dsp/v1";

export async function api(path, body, { headers, signal, validateFaderBinding } = {}) {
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

export const account = (operation, body, options) => api(`/account/${operation}`, body, options);

export function validSession(data) {
  return typeof data.username === "string" && Object.hasOwn(roleNames, data.role);
}

export async function session() {
  const result = await account("session");
  if (!validSession(result)) throw new Error("Invalid session.");
  return result;
}

export function routeSession(current, requestedView) {
  const home = (current.role === "admin" || current.manage_accounts === true) && requestedView === "accounts" ? "./accounts.html" : sessionHome(current.role);
  location.replace(accountLink(home));
}
