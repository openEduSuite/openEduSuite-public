/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * kb.js — Wissensbasis-Kontext (top-K Fakten) für die /nob AI-Antwort.
 *
 * Bevor intercom den LiteLLM-Prompt für `POST /nob/ai/summarize` baut, fragt
 * es das interne Knowledge-Graph-KB über einen streamable-HTTP-MCP-Call
 * (Graphiti, `search_memory_facts`) nach den relevantesten Fakten zur
 * Thread-Frage und stellt sie dem Modell — klar gekennzeichnet als
 * "Kontext aus der Wissensbasis:" — vor den Matrix-Thread.
 *
 * Design-Guardrails:
 *   * Best-effort: JEDER Fehler (nicht konfiguriert, nicht erreichbar,
 *     Nicht-2xx, unparseable Antwort, Timeout) ergibt einen LEEREN Kontext —
 *     die AI-Antwort darf nie am KB hängen. `kbContext` wirft nie.
 *   * Harte Zeitgrenze (KB_TIMEOUT_MS = 2500 ms) über den GESAMTEN
 *     MCP-Handshake (initialize → notifications/initialized → tools/call);
 *     parallel läuft ein AbortController, damit ein signal-bewusster fetch
 *     die offenen Requests sofort abwürgt.
 *   * Read-only: nur `search_memory_facts` — kein add_memory, kein delete_*.
 *   * Keine PII: der KB-Query wird vom Aufrufer (routes/nob.js) mit demselben
 *     PII-Filter wie der Prompt redigiert und enthält keine Sendernamen.
 *   * Keine neue npm-Abhängigkeit: `fetch` ist ab Node 20 nativ.
 *
 * Konfiguration (env; alles optional — ohne Credentials bleibt der Kontext
 * leer und die AI-Antwort verhält sich exakt wie vor dieser Erweiterung):
 *
 *   KB_MCP_URL    MCP-Endpoint (streamable HTTP). Default:
 *                 http://graphiti-mcp-shared.kb.svc.cluster.local:8100/mcp
 *   KB_MCP_USER   Basic-Auth-User des shared MCP (Service-Account `kb-agent`,
 *                 siehe Secret `graphiti-mcp-auth` im Namespace `kb`)
 *   KB_MCP_PASS   Basic-Auth-Passwort dazu
 *   KB_GROUP_IDS  optionale, komma/space-getrennte Graphiti `group_ids`
 *                 (Default: nicht gesetzt → der MCP durchsucht die Gruppen,
 *                 die für den Account freigegeben sind)
 *
 * ## Secret-Nachzug (k8s/openedusuite/deploy-intercom-service.yaml)
 *
 * Die Credentials kommen aus einem Secret und stehen NICHT im Git. Für den
 * Rollout ist am Deployment `intercom-service` (Namespace `openedusuite`,
 * container `intercom-service`, env-Block nach `SOGO_SHARED_SECRET`) dieser
 * Nachzug vorgesehen — gleiche Form wie `LITELLM_KEY`:
 *
 *     - name: KB_MCP_USER
 *       valueFrom:
 *         secretKeyRef:
 *           key: username
 *           name: intercom-kb
 *     - name: KB_MCP_PASS
 *       valueFrom:
 *         secretKeyRef:
 *           key: password
 *           name: intercom-kb
 *
 * Das Secret `intercom-kb` liegt (wie der Service) im Namespace `openedusuite`
 * und spiegelt den `kb-agent`-Zugriff auf den shared Graphiti-MCP — Beispiel
 * (ausschließlich Illustration, nie real einsetzen):
 *
 *     apiVersion: v1
 *     kind: Secret
 *     metadata:
 *       name: intercom-kb
 *       namespace: openedusuite
 *     type: Opaque
 *     stringData:
 *       username: kb-agent            # Beispielwert (MCP-Basic-Auth-User)
 *       password: changeme-kb-agent   # Beispielwert — sops verschlüsselt folgt
 *
 * Hinweis: das Secret wird nachträglich (Nachzug) über den sops-/sealed-secrets
 * Weg der Fleet eingespielt — der Placeholder oben ist nur fürs Review lesbar,
 * kein Klartext-Passwort soll im Manifest landen. KB_MCP_URL selbst ist kein
 * Secret und gehört in cm-intercom-service.yaml (envFrom.configMapRef).
 */

/** Shared Graphiti-MCP im Namespace `kb` (streamable-HTTP-Transport). */
const DEFAULT_KB_MCP_URL =
  "http://graphiti-mcp-shared.kb.svc.cluster.local:8100/mcp";

/** Harte Zeitgrenze (ms) für den kompletten MCP-Call — never block the reply. */
const KB_TIMEOUT_MS = 2500;

/** Top-K Fakten, die dem Modell vorgelegt werden (clientseitig geschnitten). */
const KB_DEFAULT_LIMIT = 5;

/** Prompt-Überschrift — nur gesetzt, wenn tatsächlich Fakten da sind. */
const KB_PROMPT_HEADING = "Kontext aus der Wissensbasis:";

/** Maximale Länge des Such-Strings, der aus dem Thread-Text gebaut wird. */
const KB_QUERY_MAX_LENGTH = 400;

/** MCP-Dialekt des graphiti-mcp (streamable HTTP, wie in scripts/kb/probe_facts.sh). */
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MCP_TOOL_NAME = "search_memory_facts";
const MCP_CLIENT_INFO = { name: "intercom-kb", version: "1.0" };

/** Fehler mit grobem Reason-Code (nie mit Inhalten aus dem KB). */
class KbError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.name = "KbError";
    this.reason = reason;
  }
}

/** Split a comma/space separated env list into trimmed non-empty entries. */
function parseList(value) {
  return String(value ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Resolve the connection settings. Env is read lazily (at call time) so tests
 * can set/override it per case without module-reset gymnastics.
 */
function resolveKbSettings({ url, user, pass, groupIds } = {}) {
  return {
    url: url ?? process.env.KB_MCP_URL ?? DEFAULT_KB_MCP_URL,
    user: user ?? process.env.KB_MCP_USER ?? "",
    pass: pass ?? process.env.KB_MCP_PASS ?? "",
    groupIds: groupIds ?? parseList(process.env.KB_GROUP_IDS),
  };
}

/** Leerer Kontext als Resultat jedes Degradations-Pfads. */
function emptyKbContext(query, reason) {
  return { query, facts: [], block: "", used: false, reason };
}

/** Basic-Auth header value for the MCP endpoint (user `kb-agent`). */
function basicAuth(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function mcpHeaders(auth, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": "intercom-kb/1.0 (openEduSuite)",
    Authorization: auth,
  };
  if (sessionId) {
    headers["Mcp-Session-Id"] = sessionId;
  }
  return headers;
}

/**
 * Extract a JSON-RPC payload from a streamable-HTTP body — either a plain
 * JSON document or an SSE stream (`data:` lines, as graphiti-mcp answers).
 */
function parseMcpBody(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return null;
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.startsWith("data:")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line.slice(5).trim());
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      // Not a JSON data line — keep scanning backwards.
    }
  }
  return null;
}

/**
 * Mcp-Session-Id from a fetch response. Tolerant of the mocked response
 * objects used in tests (plain object headers instead of a Headers instance).
 */
function sessionFromResponse(response) {
  try {
    const headers = response?.headers;
    if (!headers) {
      return null;
    }
    if (typeof headers.get === "function") {
      return (
        headers.get("mcp-session-id") || headers.get("Mcp-Session-Id") || null
      );
    }
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() === "mcp-session-id" && value) {
        return value;
      }
    }
  } catch {
    // Header inspection is best-effort — a missing session id is not fatal.
  }
  return null;
}

/** Normalise one KB fact to { text, group_id, uuid, episodes }. */
function normalizeFact(fact) {
  if (typeof fact === "string") {
    const text = fact.trim();
    return text ? { text, group_id: null, uuid: null, episodes: null } : null;
  }
  if (!fact || typeof fact !== "object") {
    return null;
  }
  const text = String(fact.fact ?? fact.content ?? fact.text ?? "").trim();
  if (!text) {
    return null;
  }
  return {
    text,
    group_id: fact.group_id ?? fact.groupId ?? null,
    uuid: fact.uuid ?? fact.id ?? null,
    episodes: Array.isArray(fact.episodes) ? fact.episodes.length : null,
  };
}

/**
 * Extract the fact list from a tools/call result:
 * `result.content[]` → `{ type: "text", text: "{\"facts\": [ … ]}" }`.
 * Tolerates bare arrays/objects and plain-text content lines.
 */
function factsFromToolResult(payload) {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const result = payload.result;
  if (!result || typeof result !== "object") {
    return [];
  }
  const collected = [];
  const push = (fact) => {
    const normalized = normalizeFact(fact);
    if (normalized) {
      collected.push(normalized);
    }
  };

  const content = Array.isArray(result.content) ? result.content : [];
  for (const item of content) {
    const text = typeof item === "string" ? item : item?.text;
    if (typeof text !== "string" || !text.trim()) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      push(text); // plain-text content line — treat it as one fact
      continue;
    }
    if (Array.isArray(parsed?.facts)) {
      parsed.facts.forEach(push);
    } else if (Array.isArray(parsed)) {
      parsed.forEach(push);
    } else {
      push(parsed);
    }
  }

  if (!content.length && Array.isArray(result.facts)) {
    result.facts.forEach(push);
  }
  return collected;
}

/**
 * Build the labeled prompt block. Returns "" when there is no fact — the
 * heading must never appear without facts underneath it.
 */
function formatKbContextBlock(facts, { limit = KB_DEFAULT_LIMIT } = {}) {
  const max =
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.floor(Number(limit))
      : KB_DEFAULT_LIMIT;
  const lines = [];
  for (const fact of Array.isArray(facts) ? facts : []) {
    const text = typeof fact === "string" ? fact : String(fact?.text ?? "");
    const trimmed = text.trim();
    if (trimmed) {
      lines.push(`- ${trimmed}`);
    }
    if (lines.length >= max) {
      break;
    }
  }
  if (!lines.length) {
    return "";
  }
  return [KB_PROMPT_HEADING, ...lines].join("\n");
}

async function postMcp({ url, auth, body, sessionId, fetchImpl, signal }) {
  return fetchImpl(url, {
    method: "POST",
    headers: mcpHeaders(auth, sessionId),
    body: JSON.stringify(body),
    signal,
  });
}

/**
 * One `search_memory_facts` round-trip against the shared Graphiti MCP
 * (streamable HTTP: initialize → notifications/initialized → tools/call).
 * Throws a KbError with a coarse reason code on every failure path — the
 * caller turns it into an empty context, never into a failed reply.
 */
async function mcpSearchFacts({
  url,
  auth,
  query,
  groupIds,
  fetchImpl,
  signal,
}) {
  let sessionId = null;

  // 1) initialize — establishes the MCP session (id rides on the response).
  const initResponse = await postMcp({
    url,
    auth,
    sessionId,
    fetchImpl,
    signal,
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
    },
  });
  if (!initResponse.ok) {
    throw new KbError(`kb_http_${initResponse.status}`);
  }
  sessionId = sessionFromResponse(initResponse);

  // 2) notifications/initialized — required by the spec, ignorable on failure.
  try {
    await postMcp({
      url,
      auth,
      sessionId,
      fetchImpl,
      signal,
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
  } catch {
    // A failed notification must not block the tool call.
  }

  // 3) tools/call — read-only fact search (query + optional group_ids).
  const args = { query };
  if (Array.isArray(groupIds) && groupIds.length) {
    args.group_ids = groupIds;
  }
  const toolResponse = await postMcp({
    url,
    auth,
    sessionId,
    fetchImpl,
    signal,
    body: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: MCP_TOOL_NAME, arguments: args },
    },
  });
  if (!toolResponse.ok) {
    throw new KbError(`kb_http_${toolResponse.status}`);
  }
  const payload = parseMcpBody(await toolResponse.text());
  if (!payload) {
    throw new KbError("kb_invalid_response");
  }
  if (payload.error) {
    throw new KbError(
      "kb_mcp_error",
      `kb_mcp_error:${payload.error?.code ?? "?"}`,
    );
  }
  return factsFromToolResult(payload);
}

function reasonFromError(error) {
  if (error instanceof KbError) {
    return error.reason;
  }
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return "kb_timeout";
  }
  return "kb_request_failed";
}

/**
 * Top-K Fakten aus dem internen KB für eine Thread-Frage.
 *
 * Resolve-Format:
 *   { query, facts: [{ text, group_id, uuid, episodes }], block, used, reason? }
 *
 * `block` ist der gekennzeichnete Prompt-Baustein ("Kontext aus der
 * Wissensbasis:" + Bullets) — ein leerer String, wenn es keine Fakten gibt
 * (kein Treffer, nicht konfiguriert, Timeout, jeder andere Fehler). Wirft nie.
 *
 * @param {string} query Such-String (vom Aufrufer PII-redigiert)
 * @param {object} [options] limit, timeoutMs, url, user, pass, groupIds,
 *   enabled, fetchImpl
 * @returns {Promise<object>} Kontext-Objekt (siehe oben), nie eine Exception.
 */
async function kbContext(query, options = {}) {
  const {
    limit = KB_DEFAULT_LIMIT,
    timeoutMs = KB_TIMEOUT_MS,
    enabled = true,
    url,
    user,
    pass,
    groupIds,
    fetchImpl = globalThis.fetch,
  } = options;

  const trimmedQuery = String(query ?? "").trim();
  if (enabled === false) {
    return emptyKbContext(trimmedQuery, "kb_disabled");
  }
  if (!trimmedQuery) {
    return emptyKbContext(trimmedQuery, "kb_query_empty");
  }
  const settings = resolveKbSettings({ url, user, pass, groupIds });
  if (!settings.url) {
    return emptyKbContext(trimmedQuery, "kb_url_missing");
  }
  if (!settings.user || !settings.pass) {
    // Keine Credentials konfiguriert → gar kein Call, kein Log-Rauschen.
    return emptyKbContext(trimmedQuery, "kb_auth_missing");
  }
  if (typeof fetchImpl !== "function") {
    return emptyKbContext(trimmedQuery, "kb_http_client_missing");
  }

  const maxFacts =
    Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.floor(Number(limit))
      : KB_DEFAULT_LIMIT;
  const budget =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : KB_TIMEOUT_MS;

  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let deadline;
  const clock = new Promise((resolve) => {
    deadline = setTimeout(() => {
      // Signal-bewusste fetch-Impls stoppen sofort; der Race unten schneidet
      // die Arbeit trotzdem hart ab, sollte eine Impl das Signal ignorieren.
      if (controller) {
        controller.abort();
      }
      resolve({ done: false });
    }, budget);
    if (typeof deadline?.unref === "function") {
      deadline.unref();
    }
  });

  try {
    const work = mcpSearchFacts({
      url: settings.url,
      auth: basicAuth(settings.user, settings.pass),
      query: trimmedQuery,
      groupIds: settings.groupIds,
      fetchImpl,
      signal: controller?.signal,
    }).then(
      (facts) => ({ done: true, facts }),
      (error) => ({ done: true, error }),
    );

    const outcome = await Promise.race([work, clock]);
    if (!outcome.done) {
      return emptyKbContext(trimmedQuery, "kb_timeout");
    }
    if (outcome.error) {
      return emptyKbContext(trimmedQuery, reasonFromError(outcome.error));
    }
    const facts = Array.isArray(outcome.facts)
      ? outcome.facts.slice(0, maxFacts)
      : [];
    const block = formatKbContextBlock(facts, { limit: maxFacts });
    return { query: trimmedQuery, facts, block, used: Boolean(block) };
  } catch (error) {
    // Belt & braces: kbContext wirft unter keinen Umständen.
    return emptyKbContext(trimmedQuery, reasonFromError(error));
  } finally {
    clearTimeout(deadline);
  }
}

module.exports = {
  DEFAULT_KB_MCP_URL,
  KB_TIMEOUT_MS,
  KB_DEFAULT_LIMIT,
  KB_PROMPT_HEADING,
  KB_QUERY_MAX_LENGTH,
  MCP_TOOL_NAME,
  KbError,
  parseList,
  resolveKbSettings,
  parseMcpBody,
  sessionFromResponse,
  factsFromToolResult,
  formatKbContextBlock,
  mcpSearchFacts,
  kbContext,
};
