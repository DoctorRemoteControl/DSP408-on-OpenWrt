import { initLanguage, language } from "./language.js";
import { account, rememberLoginName, routeSession, session, sessionMessages, validSession } from "./account-session.js";

const messages = {
  ...sessionMessages,
  "DSP408 · Sign in": "DSP408 · Anmelden",
  "Sign in": "Anmelden",
  "Signing in …": "Anmeldung läuft …",
  "Invalid username or password.": "Benutzername oder Passwort ist ungültig.",
  "Too many sign-in attempts. Try again shortly.": "Zu viele Anmeldeversuche. Versuche es in Kürze erneut.",
  "Could not sign in.": "Anmeldung fehlgeschlagen.",
};
const tr = text => language === "de" && Object.hasOwn(messages, text) ? messages[text] : text;
const feedback = document.querySelector("[data-account-status]");

function show(message, error = false) {
  feedback.textContent = tr(message);
  feedback.dataset.state = error ? "error" : "";
}

async function login() {
  const form = document.getElementById("login");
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
      else if (Object.hasOwn(messages, error.message)) show(error.message, true);
      else show(error.httpStatus === 403 ? "This action is outside your account permissions." : "Could not sign in.", true);
      fields.disabled = false;
      entered.password.focus();
    }
  });
  fields.disabled = false;
}

addEventListener("pageshow", event => {
  if (event.persisted) location.reload();
});
initLanguage();
for (const node of document.querySelectorAll("[data-account-text]")) node.textContent = tr(node.textContent);
login().catch(() => show("Could not check the sign-in.", true));
