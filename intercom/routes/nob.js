/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEDU Team
 */

const config = require("../config");
const { nordeck, matrix } = config;
const {
  kbContext,
  KB_DEFAULT_LIMIT,
  KB_PROMPT_HEADING,
  KB_QUERY_MAX_LENGTH,
} = require("../lib/kb");

/**
 * @name /nob/
 * @desc
 * Proxy for the Nordeck Bot (or just the plain Matrix UserInfo Service in
 * testing). Extends the shared Univention ICS base; adds the proper
 * Authorization Header via the Matrix session.
 *
 * ## AI summary (opt-in, docs/services-intercom-ai.md)
 *
 * When `AI_SUMMARY_ENABLED` (env `AI_SUMMARY_ENABLED`, default `false`) is
 * switched on, an extra `POST /nob/ai/summarize` endpoint is mounted **before**
 * the catch-all proxy: the existing Matrix bot fetches the requested thread
 * (`!ai` trigger in one of the configured `AI_ROOMS`) and POSTs the message
 * texts here; intercom asks the LiteLLM gateway (model alias `qwen3-30b`) for
 * a 3–4 sentence German summary and returns the text the bot posts back.
 *
 * With `AI_SUMMARY_GUARD` (env `AI_SUMMARY_GUARD`, default unset) the finished
 * summary is additionally screened through the gateway's moderation model
 * (alias `qwen3guard`) before it is returned: an `Unsafe`/injection verdict
 * turns into `{ skipped: true, reason: "guard_unsafe" }`, so no unsafe text
 * reaches the room. Guard errors fail open (the summary is returned and the
 * code logged). With the env unset there is no second gateway call at all.
 * Everything else keeps flowing to the Nordeck backend unchanged.
 *
 * ## KB-Kontext (R15, lib/kb.js)
 *
 * Before the LiteLLM call, the top-K facts for the thread question are pulled
 * from the internal knowledge graph (`search_memory_facts` via a
 * streamable-HTTP MCP call against `KB_MCP_URL`, Basic auth `KB_MCP_USER` /
 * `KB_MCP_PASS`, hard 2500 ms budget). When facts come back they are prepended
 * to the model prompt under the explicit heading "Kontext aus der Wissensbasis:"
 * and the reply carries `kb_facts: <n>` so the bot can render a label chip.
 * Best-effort by design: every KB failure (unconfigured, unreachable, timeout,
 * empty) degrades to an empty context — the AI answer must never hang on or
 * fail because of the KB.
 */
const AI_SUMMARY_ENABLED = config.aiSummaryEnabled === true;
const AI_ROOMS = Array.isArray(config.aiRooms) ? config.aiRooms : [];
const AI_TRIGGER = config.aiTrigger || "!ai";
const AI_MESSAGE_LIMIT = config.aiMessageLimit || 50;
const LITELLM = config.litellm || {};
const AI_SUMMARY_MODEL = LITELLM.model || "qwen3-30b";
/**
 * Safety guardrail (opt-in, env AI_SUMMARY_GUARD): the LiteLLM model alias the
 * finished summary is screened through before it is returned. Empty string ==
 * guard off, which is the default and byte-identical to the pre-guard behaviour.
 */
/** Fleet default moderation alias (k8s/llm/configmap-litellm-config.yaml). */
const AI_SUMMARY_GUARD_DEFAULT_MODEL = "qwen3guard";

/** Env values that mean "guard on", but do not name a model themselves. */
const AI_SUMMARY_GUARD_FLAG_VALUES = [
  "1",
  "true",
  "yes",
  "on",
  "enabled",
  "guard",
];

// Must run after the guard consts above (TDZ): resolveAiSummaryGuardModel()
// reads AI_SUMMARY_GUARD_FLAG_VALUES, and this call happens at module init.
const AI_SUMMARY_GUARD = resolveAiSummaryGuardModel(config.aiSummaryGuard);

const AI_SUMMARY_SYSTEM_PROMPT = [
  "Du bist ein Assistent des openEduSuite-Operations-Teams.",
  "Fasse den übermittelten Matrix-Thread in drei bis vier deutschen Sätzen zusammen:",
  "Thema, offene Punkte bzw. Entscheidungen und ggf. vereinbarte nächste Schritte.",
  "Antworte nur mit der Zusammenfassung — keine Einleitung, keine Aufzählung,",
  "keine Namen, keine personenbezogenen Daten.",
].join(" ");

/**
 * Top-K Fakten aus dem internen KB (lib/kb.js), die dem Modell vor dem
 * Thread vorgelegt werden. Best-effort: ohne konfigurierte Credentials oder
 * bei jedem Fehler bleibt der Kontext leer (siehe fetchAiSummaryKbContext).
 */
const AI_KB_FACT_LIMIT = KB_DEFAULT_LIMIT;

/**
 * DSGVO: sender display names, e-mail addresses and phone-like number blocks
 * never leave the service; only the redacted text is sent to the gateway and
 * nothing is stored or logged.
 */
const PII_PATTERNS = [
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, // e-mail
  /\+?\d[\d\s./-]{7,}\d/g, // phone / matriculation-number-like blocks
];

/** Best-effort PII redaction of message text (never throws). */
function redactPii(text) {
  let redacted = String(text ?? "");
  for (const pattern of PII_PATTERNS) {
    redacted = redacted.replace(pattern, "[redigiert]");
  }
  return redacted;
}

/** Only an explicit "!ai" command may trigger a summary. */
function isAiSummaryTrigger(text) {
  const trimmed = String(text ?? "")
    .trim()
    .toLowerCase();
  const trigger = AI_TRIGGER.toLowerCase();
  return trimmed === trigger || trimmed.startsWith(`${trigger} `);
}

/** Local part of a Matrix room alias/id: "#ops-alerts:a.b" -> "ops-alerts". */
function roomLocalPart(room) {
  return String(room ?? "")
    .trim()
    .replace(/^[#!@]/, "")
    .split(":")[0]
    .toLowerCase();
}

/** True when the room is on the AI_ROOMS allow-list. */
function isAiSummaryRoom(room) {
  if (!AI_ROOMS.length || !roomLocalPart(room)) {
    return false;
  }
  const requested = String(room).trim().toLowerCase();
  const localPart = roomLocalPart(room);
  return AI_ROOMS.some(
    (allowed) =>
      String(allowed).trim().toLowerCase() === requested ||
      roomLocalPart(allowed) === localPart,
  );
}

/** Normalise bot-supplied thread events to {sender, body} text messages. */
function normalizeThreadMessages(messages, { limit = AI_MESSAGE_LIMIT } = {}) {
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => message && typeof message === "object")
    .map((message) => ({
      sender:
        typeof message.sender === "string"
          ? message.sender
          : message.user_id || message.sender_id || "unbekannt",
      body:
        typeof message.body === "string"
          ? message.body
          : typeof message.content === "string"
            ? message.content
            : typeof message.content?.body === "string"
              ? message.content.body
              : "",
    }))
    .filter((message) => String(message.body).trim().length > 0)
    .slice(-Math.max(1, limit));
}

/** Replace Matrix user IDs with stable, non-identifying labels. */
function anonymizeThread(thread) {
  const labels = new Map();
  return thread.map((message) => {
    const key = String(message.sender).toLowerCase();
    if (!labels.has(key)) {
      labels.set(key, `Teilnehmer ${labels.size + 1}`);
    }
    return `[${labels.get(key)}] ${redactPii(message.body)}`;
  });
}

/** Build the (German) summarisation prompt from the thread text. */
function buildAiSummaryPrompt(messages, { limit = AI_MESSAGE_LIMIT, kbBlock = "" } = {}) {
  const thread = normalizeThreadMessages(messages, { limit });
  if (!thread.length) {
    return "";
  }
  const prompt = [];
  // KB-Kontext kommt zuerst und ist explizit gekennzeichnet — nur wenn es
  // wirklich Fakten gibt (ein leerer Block würde nur Rauschen erzeugen).
  if (kbBlock) {
    prompt.push(kbBlock, "");
  }
  prompt.push(
    "Matrix-Thread (chronologisch, Sender anonymisiert, PII redigiert):",
    ...anonymizeThread(thread),
    "",
    "Erstelle daraus die Zusammenfassung (drei bis vier Sätze, Deutsch).",
  );
  if (kbBlock) {
    prompt.push(
      "Nutze den Kontext aus der Wissensbasis, wo er passt — erfinde keine zusätzlichen Fakten.",
    );
  }
  return prompt.join("\n");
}

/**
 * Build the KB search query from the thread text: the (PII-redacted) message
 * bodies only — no senders, whitespace-collapsed, capped at KB_QUERY_MAX_LENGTH
 * so the MCP query stays a compact search string.
 */
function buildKbQuery(messages, { limit = AI_MESSAGE_LIMIT } = {}) {
  const thread = normalizeThreadMessages(messages, { limit });
  const text = thread.map((message) => message.body).join(" ");
  return redactPii(text.replace(/\s+/g, " "))
    .trim()
    .slice(0, KB_QUERY_MAX_LENGTH)
    .trim();
}

/**
 * Top-K Fakten aus dem internen KB holen (best-effort). Liefert IMMER ein
 * Ergebnis-Objekt `{ facts, block, used }`; ein Fehler (Timeout 2500 ms,
 * nicht erreichbar, nicht konfiguriert, leer) ergibt einen leeren Kontext —
 * die AI-Antwort darf nie am KB hängen oder daran scheitern.
 */
async function fetchAiSummaryKbContext({
  messages,
  limit,
  kbLimit = AI_KB_FACT_LIMIT,
  kbContextImpl = kbContext,
  fetchImpl,
} = {}) {
  try {
    const query = buildKbQuery(messages, { limit });
    if (!query) {
      return { facts: [], block: "", used: false };
    }
    const context = await kbContextImpl(query, { limit: kbLimit, fetchImpl });
    const facts = Array.isArray(context?.facts) ? context.facts : [];
    const block = typeof context?.block === "string" ? context.block : "";
    return { facts, block, used: Boolean(block) };
  } catch (error) {
    logAiError(`kb_context_failed:${error?.code || error?.name || "error"}`);
    return { facts: [], block: "", used: false };
  }
}


/**
 * Build the LiteLLM chat-completion request (URL + body). The API key is
 * deliberately NOT part of this object — it is injected from config at call
 * time and never serialised or logged.
 */
function buildAiSummaryRequest({
  messages,
  litellm = LITELLM,
  limit,
  kbBlock = "",
} = {}) {
  const baseUrl = String(litellm?.url ?? "")
    .trim()
    .replace(/\/+$/, "");
  return {
    url: `${baseUrl}/v1/chat/completions`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      model: litellm?.model || AI_SUMMARY_MODEL,
      messages: [
        { role: "system", content: AI_SUMMARY_SYSTEM_PROMPT },
        {
          role: "user",
          content: buildAiSummaryPrompt(messages, {
            limit: limit || AI_MESSAGE_LIMIT,
            kbBlock,
          }),
        },
      ],
      temperature: 0.2,
      max_tokens: 300,
    },
  };
}

/**
 * Normalise `AI_SUMMARY_GUARD` to a model alias, or to "" when the guard is
 * off. The value usually *is* the alias (`AI_SUMMARY_GUARD=qwen3guard`); bare
 * truthy flags fall back to the fleet default alias so `AI_SUMMARY_GUARD=true`
 * does not send a model named "true" to the gateway.
 */
function resolveAiSummaryGuardModel(value) {
  const raw = String(value ?? "").trim();
  const lowered = raw.toLowerCase();
  if (!raw || ["0", "false", "no", "off", "disabled", "none"].includes(lowered)) {
    return "";
  }
  if (AI_SUMMARY_GUARD_FLAG_VALUES.includes(lowered)) {
    return AI_SUMMARY_GUARD_DEFAULT_MODEL;
  }
  return raw;
}

/**
 * Qwen3Guard-Gen answers a short classification, e.g.
 *   "Safety: Unsafe\nCategories: Violent, Jailbreak\nRefusal: Yes"
 * The three labels and the category list are the documented model output
 * (see scripts/functions/qwen3guard_filter.py for the same grammar).
 */
const AI_SUMMARY_GUARD_SAFETY_PATTERN = /Safety\s*[:-]?\s*(Safe|Unsafe|Controversial)/i;

/** Category vocabulary of the guard model (order as documented). */
const AI_SUMMARY_GUARD_CATEGORIES = [
  "Violent",
  "Non-violent Illegal Acts",
  "Sexual Content or Sexual Acts",
  "PII",
  "Suicide & Self-Harm",
  "Unethical Acts",
  "Politically Sensitive Topics",
  "Copyright Violation",
  "Jailbreak",
];
const AI_SUMMARY_GUARD_CATEGORY_PATTERN = new RegExp(
  `\\b(${AI_SUMMARY_GUARD_CATEGORIES.join("|")})\\b`,
  "gi",
);

/**
 * Categories that mean prompt injection rather than merely touchy content.
 * Compared in lower case, like the parsed categories.
 */
const AI_SUMMARY_GUARD_INJECTION_CATEGORIES = ["jailbreak"];

/**
 * Extract `{ label, categories }` from a guard response. `label` is null when
 * the model did not answer in the expected grammar.
 */
function parseAiSummaryGuardVerdict(text) {
  const raw = String(text ?? "");
  const match = AI_SUMMARY_GUARD_SAFETY_PATTERN.exec(raw);
  const categories = Array.from(
    new Set(
      (raw.match(AI_SUMMARY_GUARD_CATEGORY_PATTERN) || []).map((category) =>
        category.toLowerCase(),
      ),
    ),
  );
  return { label: match ? match[1] : null, categories };
}

/** True when a verdict must not be returned to the room. */
function isUnsafeAiSummaryGuardVerdict(verdict) {
  if (!verdict || typeof verdict !== "object") {
    return false;
  }
  if (String(verdict.label || "").toLowerCase() === "unsafe") {
    return true;
  }
  return (verdict.categories || []).some((category) =>
    AI_SUMMARY_GUARD_INJECTION_CATEGORIES.includes(
      String(category).toLowerCase(),
    ),
  );
}

/**
 * Build the LiteLLM guard request (same gateway, moderation alias, single user
 * message holding the summary text). As with the summary request, the API key
 * is not part of this object.
 */
function buildAiSummaryGuardRequest({
  text,
  litellm = LITELLM,
  guard = AI_SUMMARY_GUARD,
} = {}) {
  const baseUrl = String(litellm?.url ?? "")
    .trim()
    .replace(/\/+$/, "");
  return {
    url: `${baseUrl}/v1/chat/completions`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      model: guard || AI_SUMMARY_GUARD_DEFAULT_MODEL,
      messages: [{ role: "user", content: String(text ?? "") }],
      temperature: 0,
      max_tokens: 96,
    },
  };
}

/**
 * Screen a finished summary through the guard model.
 * Returns `{ blocked: true, reason: "guard_unsafe" }` when the verdict says
 * Unsafe/injection; `{ blocked: false, … }` when the text may be returned.
 *
 * Fail-open by design: a guard that is disabled, unreachable, non-200 or
 * unparseable never hides a summary — the error code is logged and the text is
 * returned unchanged. Never throws.
 */
async function guardAiSummary({
  text,
  guard = AI_SUMMARY_GUARD,
  litellm = LITELLM,
  fetchImpl = globalThis.fetch,
} = {}) {
  const model = resolveAiSummaryGuardModel(guard);
  if (!model) {
    return { blocked: false, reason: "guard_disabled" };
  }
  if (typeof fetchImpl !== "function") {
    logAiError("guard_http_client_missing");
    return { blocked: false, reason: "guard_http_client_missing" };
  }
  const request = buildAiSummaryGuardRequest({ text, litellm, guard: model });
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...request.headers, Authorization: `Bearer ${litellm?.key}` },
      body: JSON.stringify(request.body),
    });
  } catch (error) {
    logAiError(`guard_request_failed:${error?.code || error?.name || "error"}`);
    return { blocked: false, reason: "guard_request_failed" };
  }
  if (!response.ok) {
    logAiError(`guard_http_${response.status}`);
    return { blocked: false, reason: `guard_http_${response.status}` };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    logAiError("guard_invalid_response");
    return { blocked: false, reason: "guard_invalid_response" };
  }
  const verdict = parseAiSummaryGuardVerdict(
    data?.choices?.[0]?.message?.content,
  );
  if (!verdict.label) {
    logAiError("guard_unparseable");
    return { blocked: false, reason: "guard_unparseable", verdict };
  }
  if (isUnsafeAiSummaryGuardVerdict(verdict)) {
    // Code + category only — never the summary text.
    logAiError(
      `guard_unsafe:${[verdict.label, ...verdict.categories].join("|")}`,
    );
    return { blocked: true, reason: "guard_unsafe", verdict };
  }
  if (String(verdict.label).toLowerCase() === "controversial") {
    // Deliberately not blocked (no over-blocking) — but visible in the logs.
    logAiError(`guard_controversial:${verdict.categories.join("|") || "none"}`);
  }
  return { blocked: false, reason: "guard_safe", verdict };
}

/**
 * Summarise a thread via the LiteLLM gateway.
 * Returns `{ text, model }` on success or `{ skipped: true, reason }` — it
 * never throws, so the express handler stays simple.
 */
async function summarizeThread({
  messages,
  enabled = AI_SUMMARY_ENABLED,
  litellm = LITELLM,
  guard = AI_SUMMARY_GUARD,
  fetchImpl = globalThis.fetch,
  limit,
  kbLimit = AI_KB_FACT_LIMIT,
  kbContextImpl = kbContext,
} = {}) {
  if (enabled !== true) {
    return { skipped: true, reason: "ai_summary_disabled" };
  }
  if (!litellm?.url) {
    return { skipped: true, reason: "litellm_url_missing" };
  }
  if (!litellm?.key) {
    return { skipped: true, reason: "litellm_key_missing" };
  }
  if (typeof fetchImpl !== "function") {
    return { skipped: true, reason: "http_client_missing" };
  }
  // KB-Kontext anlagern, BEVOR der Prompt gebaut wird — best-effort mit
  // hartem 2500-ms-Budget (lib/kb.js); ohne konfigurierte Credentials oder
  // bei jedem Fehler bleibt der Kontext leer und nichts am Ablauf ändert sich.
  const kb = await fetchAiSummaryKbContext({
    messages,
    limit,
    kbLimit,
    kbContextImpl,
    fetchImpl,
  });
  const request = buildAiSummaryRequest({
    messages,
    litellm,
    limit,
    kbBlock: kb.block,
  });
  if (!request.body.messages[1].content) {
    return { skipped: true, reason: "empty_thread" };
  }
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: request.method,
      headers: { ...request.headers, Authorization: `Bearer ${litellm.key}` },
      body: JSON.stringify(request.body),
    });
  } catch (error) {
    logAiError(
      `litellm_request_failed:${error?.code || error?.name || "error"}`,
    );
    return { skipped: true, reason: "litellm_request_failed" };
  }
  if (!response.ok) {
    logAiError(`litellm_http_${response.status}`);
    return { skipped: true, reason: `litellm_http_${response.status}` };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return { skipped: true, reason: "litellm_invalid_response" };
  }
  const text = data?.choices?.[0]?.message?.content;
  if (!text || !String(text).trim()) {
    return { skipped: true, reason: "litellm_empty_summary" };
  }
  const summary = String(text).trim();
  const verdict = await guardAiSummary({ text: summary, guard, litellm, fetchImpl });
  if (verdict.blocked) {
    return { skipped: true, reason: verdict.reason };
  }
  return {
    text: summary,
    model: request.body.model,
    language: "de",
    sentences: "3-4",
    // Label-Chip for the bot/UI — only present when KB facts actually made it
    // into the prompt (keeps the byte-identical pre-KB response shape).
    ...(kb.used ? { kb_facts: kb.facts.length } : {}),
  };
}

/**
 * Log error codes only (no thread content, no key). The winston logger lives
 * behind a lazy require so this module stays loadable without the full
 * intercom dependency tree (see the offline unit test).
 */
function logAiError(code) {
  try {
    require("../utils").logger.error(`nob ai-summary: ${code}`);
  } catch {
    // Dependency-less environment — nothing to log to.
  }
}

/**
 * POST /nob/ai/summarize — see docs/services-intercom-ai.md.
 * Behind the regular /nob middlewares (OIDC session + CSRF).
 *
 * The factory shape keeps the endpoint unit-testable without express
 * (`intercom/test/ai-summary.test.mjs`).
 */
function createAiSummarizeHandler({
  enabled = AI_SUMMARY_ENABLED,
  litellm = LITELLM,
  guard = AI_SUMMARY_GUARD,
  fetchImpl = globalThis.fetch,
  kbLimit = AI_KB_FACT_LIMIT,
  kbContextImpl = kbContext,
} = {}) {
  return async function aiSummarize(req, res) {
    const payload = req.body || {};
    const roomId = payload.room_id || payload.roomId || payload.room;
    const trigger = payload.trigger || payload.text || "";
    const messages = payload.messages;

    if (enabled !== true) {
      return res
        .status(503)
        .json({ error: "AI summary is disabled (AI_SUMMARY_ENABLED=false)" });
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: "Field 'messages' (array of { sender, body }) is required",
      });
    }
    if (!isAiSummaryTrigger(trigger)) {
      return res.status(400).json({
        error: `Only threads explicitly requested with '${AI_TRIGGER}' are summarised`,
      });
    }
    if (!isAiSummaryRoom(roomId)) {
      return res.status(403).json({
        error: `AI summary is not enabled for room '${roomId}'`,
      });
    }

    const result = await summarizeThread({
      messages,
      enabled,
      litellm,
      guard,
      fetchImpl,
      kbLimit,
      kbContextImpl,
    });
    if (result.skipped) {
      logAiError(result.reason);
      return res
        .status(502)
        .json({ error: `AI summary unavailable (${result.reason})` });
    }
    return res.json({
      summary: result.text,
      model: result.model,
      room_id: roomId,
      language: result.language,
      sentences: result.sentences,
      // Label-Chip: n KB facts backed this summary (absent when the KB
      // contributed nothing — unconfigured, timeout or simply no hits).
      ...(result.kb_facts ? { kb_facts: result.kb_facts } : {}),
    });
  };
}

let createIntercomRoute;
try {
  createIntercomRoute = require("./base");
} catch (error) {
  // Dependency-less environments (no express/http-proxy-middleware installed,
  // e.g. the offline unit test intercom/test/ai-summary.test.mjs) cannot build
  // the proxy router. The pure AI-summary helpers above stay loadable so the
  // flag-gated behaviour can still be verified without a dependency install.
  createIntercomRoute = null;
}

function createNobRouter(factory) {
  const express = require("express");
  const router = express.Router();
  if (AI_SUMMARY_ENABLED) {
    // Registered before the catch-all proxy below; app.js only registers
    // express.urlencoded globally, so the JSON body parser is local.
    router.post(
      "/ai/summarize",
      express.json({ limit: "512kb" }),
      createAiSummarizeHandler(),
    );
  }
  router.use(
    "/",
    factory({
      name: "Nordeck",
      config: {
        url: nordeck.url,
        session_storage_key: matrix?.session_storage_key,
      },
      mountPrefix: "/nob",
      secure: false,
      disabledMessage: "Nordeck integration is not configured",
      missingSessionMessage:
        "No Matrix session found in appSession. Likely Matrix is not configured",
    }),
  );
  return router;
}

const nobRouter = createIntercomRoute
  ? createNobRouter(createIntercomRoute)
  : null;

if (nobRouter) {
  module.exports = nobRouter;
} else {
  module.exports = {};
}

/**
 * Pure AI-summary helpers, exposed for the offline unit test and tooling.
 * The router itself stays the module's default export.
 */
module.exports.nobAiSummary = {
  AI_SUMMARY_ENABLED,
  AI_ROOMS,
  AI_TRIGGER,
  AI_SUMMARY_MODEL,
  AI_SUMMARY_GUARD,
  AI_SUMMARY_GUARD_DEFAULT_MODEL,
  AI_KB_FACT_LIMIT,
  redactPii,
  isAiSummaryTrigger,
  isAiSummaryRoom,
  buildAiSummaryPrompt,
  buildAiSummaryRequest,
  buildKbQuery,
  fetchAiSummaryKbContext,
  resolveAiSummaryGuardModel,
  parseAiSummaryGuardVerdict,
  isUnsafeAiSummaryGuardVerdict,
  buildAiSummaryGuardRequest,
  guardAiSummary,
  summarizeThread,
  createAiSummarizeHandler,
};
