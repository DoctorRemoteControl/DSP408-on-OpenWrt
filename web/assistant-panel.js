import { t } from "./i18n.js";
import { createCrossoverPlot } from "./settings-crossover-plot.js";
import { displayDecimal, element } from "./settings-fields.js";

const publicToolErrors = new Set([
  "unavailable", "read_only", "linked_or_fir", "stale", "invalid_arguments", "proposal_pending", "device_error",
]);

function secureOrigin(url) {
  return url.protocol === "https:" || (url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)));
}

function companionOrigin(address) {
  let url;
  try { url = new URL(address); } catch { /* show the same address hint for invalid input */ }
  if (!url || !secureOrigin(url) || url.username || url.password || url.href !== url.origin + "/") {
    throw new Error(t("Enter an HTTPS address or a loopback address such as http://127.0.0.1:17840, without credentials, paths or query parameters."));
  }
  return url.origin;
}

// The browser supplies Origin. Keep the bearer on the selected origin across every request.
function post(connection, endpoint, payload, options) {
  return fetch(connection.origin + "/v1/" + endpoint, {
    method: "POST", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + connection.token },
    body: JSON.stringify(payload), ...options,
  });
}

async function request(connection, endpoint, payload, timeoutMs = 15000) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  connection.signal.throwIfAborted();
  connection.signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, timeoutMs);
  try {
    const response = await post(connection, endpoint, payload, { signal: controller.signal });
    // A command can time out while the DSP is still replying. The next poll checks the lease.
    if (endpoint === "result" && response.status === 409) return null;
    if (!response.ok) {
      const message = response.status === 401 && endpoint !== "chat" ? t("Check the pairing token.") :
        response.status === 409 && endpoint === "attach" ? t("Another console is already paired.") :
        response.status === 409 && endpoint !== "chat" ? t("The companion session has ended.") :
        endpoint === "chat" ? t("Chat failed. Check your model, API key and companion connection.") :
        t("The companion rejected the request (HTTP {0}).", response.status);
      throw new Error(message);
    }
    return await response.json();
  } catch (error) {
    if (error.name === "TypeError" || error.name === "SyntaxError" || error.name === "AbortError")
      throw new Error(t("Companion unavailable. Check its address, certificate and allowed console origin."));
    throw error;
  } finally {
    clearTimeout(timeout);
    connection.signal.removeEventListener("abort", cancel);
  }
}

function filterText(filter, measured = true) {
  const hz = measured ? Number(filter.frequency_hz.toFixed(2)) : filter.frequency_hz;
  return displayDecimal(hz) + " Hz · " + filter.mode.toUpperCase();
}

export function mountAssistant({ device }) {
  const panel = document.getElementById("assistant-panel");
  if (!panel) return;
  const get = id => panel.querySelector("#assistant-" + id);
  const pairing = get("pairing"), pair = get("pair"), disconnect = get("disconnect");
  const address = get("address"), token = get("token"), key = get("key");
  const badge = get("badge"), connectionStatus = get("connection"), readback = get("readback");
  const chat = get("chat"), compose = get("compose"), send = get("send"), message = get("message");
  const log = get("messages"), chatStatus = get("chat-status"), review = get("review");
  const allowed = (globalThis.origin !== "null" && secureOrigin(location)) ||
    (location.protocol === "file:" && Boolean(globalThis.dsp408));
  let current, pending, pollTimer;
  panel.hidden = false;

  function renderConnection() {
    address.disabled = token.disabled = pair.disabled = !allowed || Boolean(current);
    pair.hidden = Boolean(current);
    disconnect.hidden = !current;
    chat.hidden = key.disabled = !current?.session;
    badge.textContent = pending ? t("Review change") : current?.session ? t("Paired") : "";
  }

  function clearReview() {
    pending = undefined;
    review.hidden = true;
    get("curve").replaceChildren();
    get("apply").disabled = true;
    renderConnection();
  }

  function endSession(reason = "") {
    const previous = current;
    current = undefined;
    clearTimeout(pollTimer);
    previous?.controller.abort();
    if (previous?.session) {
      // Detach also on pagehide. The companion's lease handles a tab that is killed.
      void post(previous, "detach", { session: previous.session }, { keepalive: true }).catch(() => {});
    }
    if (previous) previous.token = "";
    token.value = key.value = message.value = "";
    log.replaceChildren();
    send.disabled = false;
    readback.textContent = chatStatus.textContent = "";
    clearReview();
    connectionStatus.textContent = reason;
  }

  function showProposal(result) {
    get("target").textContent = [result.channel, result.pass === "hp" ? t("High-pass") : t("Low-pass"), result.firmware].join(" · ");
    get("original").textContent = filterText(result.original);
    get("desired").textContent = filterText(result.desired, false);
    const draw = createCrossoverPlot(get("curve"));
    draw({ pair: result.filters, draft: { ...result.filters, [result.pass]: result.desired } });
    pending = result;
    readback.textContent = "";
    get("apply").disabled = false;
    get("discard").disabled = false;
    review.hidden = false;
    renderConnection();
  }

  async function poll(connection) {
    if (current !== connection) return;
    try {
      const job = await request(connection, "poll", { session: connection.session });
      if (current !== connection) return;
      if (!job || typeof job !== "object" || Array.isArray(job)) throw new Error(t("Invalid companion response."));
      if (Object.keys(job).length) {
        if (!job.id || typeof job.name !== "string") throw new Error(t("Invalid companion response."));
        const report = { session: connection.session, id: job.id };
        const proposes = job.name === "dsp_propose_crossover";
        let proposal;
        if (proposes && pending) {
          report.error = "proposal_pending";
        } else {
          try {
            report.result = await device.call(job.name, job.arguments);
            if (proposes) proposal = report.result;
          } catch (error) {
            report.error = publicToolErrors.has(error?.code) ? error.code : "device_error";
          }
        }
        if (current !== connection) return;
        const accepted = await request(connection, "result", report);
        if (accepted && proposal && current === connection) showProposal(proposal);
      }
      if (connection === current) pollTimer = setTimeout(() => poll(connection), 200);
    } catch (error) {
      if (current === connection) endSession(error.message);
    }
  }

  pairing.addEventListener("submit", async event => {
    event.preventDefault();
    if (current || !allowed || !token.value.trim()) return;
    let origin;
    try { origin = companionOrigin(address.value.trim()); }
    catch (error) { connectionStatus.textContent = error.message; return; }
    const controller = new AbortController();
    const connection = { origin, token: token.value.trim(), controller, signal: controller.signal };
    current = connection;
    token.value = "";
    renderConnection();
    connectionStatus.textContent = t("Pairing …");
    try {
      const response = await request(connection, "attach", {});
      if (current !== connection) return;
      if (typeof response?.session !== "string" || !response.session) throw new Error(t("Invalid companion response."));
      connection.session = response.session;
      connectionStatus.textContent = t("Paired with {0}", origin);
      renderConnection();
      void poll(connection);
    } catch (error) { if (current === connection) endSession(error.message); }
  });

  disconnect.addEventListener("click", () => endSession(t("Disconnected")));
  window.addEventListener("pagehide", () => endSession());
  document.getElementById("host-connection")?.addEventListener("disconnecting", event => {
    queueMicrotask(() => { if (!event.defaultPrevented) endSession(); });
  });

  get("discard").addEventListener("click", () => clearReview());
  get("apply").addEventListener("click", async () => {
    if (!current || !pending || get("apply").disabled) return;
    const connection = current, proposal = pending;
    get("apply").disabled = get("discard").disabled = true;
    readback.textContent = t("Sending change …");
    try {
      const result = await device.apply(proposal);
      if (current !== connection) return;
      readback.textContent = result?.actual
        ? t("DSP readback · {0} · {1}", get("target").textContent, filterText(result.actual))
        : t("Command accepted · Readback pending");
    } catch (error) {
      if (current !== connection) return;
      readback.textContent = error.actual
        ? error.message + " · " + t("DSP readback · {0} · {1}", get("target").textContent, filterText(error.actual))
        : error.message;
    } finally {
      if (current === connection) clearReview();
    }
  });

  function appendMessage(sender, text) {
    log.append(element("strong", "", sender), element("p", "", text));
    log.scrollTop = log.scrollHeight;
  }

  compose.addEventListener("submit", async event => {
    event.preventDefault();
    const connection = current, question = message.value.trim(), model = get("model").value.trim();
    if (!connection?.session || send.disabled || !question || !model) return;
    send.disabled = true;
    appendMessage(t("You"), question);
    message.value = "";
    chatStatus.textContent = t("Waiting for OpenAI …");
    try {
      const response = await request(connection, "chat", { session: connection.session, key: key.value.trim(), model, message: question }, 180000);
      if (current !== connection) return;
      if (typeof response?.text !== "string") throw new Error(t("Invalid companion response."));
      appendMessage("OpenAI", response.text);
      chatStatus.textContent = "";
    } catch (error) {
      if (current === connection) chatStatus.textContent = error.message;
    } finally { if (current === connection) send.disabled = false; }
  });

  renderConnection();
  if (!allowed) connectionStatus.textContent = t("Open this console over HTTPS or on loopback to pair a companion.");
}
