import { language, languageLink } from "./i18n.js";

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
