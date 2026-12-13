/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Tests for intercom/lib/kb.js — the KB (knowledge-graph) context for the
 * /nob AI answer: top-K facts via a streamable-HTTP MCP call
 * (search_memory_facts against graphiti-mcp-shared.kb, Basic kb-agent).
 *
 * All three degradation paths required by the task are covered with a mocked
 * fetch: hit path, timeout path and empty path. The AI answer must never hang
 * on or fail because of the KB.
 */
const path = require("node:path");

const intercomRoot = path.resolve(__dirname, "..");
const { buildKbQuery } =
  require(path.join(intercomRoot, "routes", "nob.js")).nobAiSummary;
const kb = require(path.join(intercomRoot, "lib", "kb.js"));

const {
  DEFAULT_KB_MCP_URL,
  KB_TIMEOUT_MS,
  KB_PROMPT_HEADING,
  MCP_TOOL_NAME,
  parseMcpBody,
  factsFromToolResult,
  formatKbContextBlock,
  kbContext,
} = kb;

const TEST_URL = "http://graphiti-mcp-shared.kb.svc.cluster.local:8100/mcp";
const TEST_USER = "kb-agent";
const TEST_PASS = "kb-agent-pass-not-a-secret";
const TEST_SETTINGS = { url: TEST_URL, user: TEST_USER, pass: TEST_PASS };

const KB_FACTS = [
  {
    fact: "Die Vorlesungszeit im Wintersemester beginnt am 14. Oktober.",
    group_id: "kb_marburg_baseline",
    uuid: "fact-1",
    episodes: ["ep-1"],
  },
  {
    fact: "Das HRZ der Philipps-Universität Marburg betreibt das openEduSuite-Cluster.",
    group_id: "kb_hrz_digital_services",
    uuid: "fact-2",
    episodes: ["ep-2", "ep-3"],
  },
];

/** graphiti-mcp answers the fact search inside result.content[0].text (JSON). */
function toolCallResponse(facts) {
  const payload = {
    jsonrpc: "2.0",
    id: 2,
    result: {
      content: [{ type: "text", text: JSON.stringify({ facts }) }],
    },
  };
  return {
    ok: true,
    status: 200,
    text: async () => `event: message\ndata: ${JSON.stringify(payload)}\n\n`,
  };
}

/** Minimal streamable-HTTP MCP server stub: initialize, notification, tool. */
function mcpFetchStub({ facts = KB_FACTS, status = 200, failOn = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body, headers: init.headers || {} });
    if (failOn && failOn.includes(body.method)) {
      return { ok: false, status: 503, text: async () => "" };
    }
    if (body.method === "initialize") {
      return {
        ok: true,
        status: 200,
        headers: { "mcp-session-id": "session-42" },
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          }),
      };
    }
    if (body.method === "notifications/initialized") {
      return { ok: true, status: 202, headers: {}, text: async () => "" };
    }
    if (body.method === "tools/call") {
      if (status !== 200) {
        return { ok: false, status, text: async () => "" };
      }
      return toolCallResponse(facts);
    }
    return { ok: false, status: 500, text: async () => "" };
  };
  return { calls, fetchImpl };
}

const BASIC_AUTH = `Basic ${Buffer.from(`${TEST_USER}:${TEST_PASS}`).toString("base64")}`;

describe("lib/kb config", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.KB_MCP_URL;
    delete process.env.KB_MCP_USER;
    delete process.env.KB_MCP_PASS;
    delete process.env.KB_GROUP_IDS;
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  test("defaults: shared KB MCP in namespace kb, 2500 ms budget, top-5", () => {
    expect(DEFAULT_KB_MCP_URL).toBe(
      "http://graphiti-mcp-shared.kb.svc.cluster.local:8100/mcp",
    );
    expect(KB_TIMEOUT_MS).toBe(2500);
    expect(kb.KB_DEFAULT_LIMIT).toBe(5);
    expect(kb.resolveKbSettings().url).toBe(DEFAULT_KB_MCP_URL);
    expect(kb.resolveKbSettings().user).toBe("");
  });

  test("env is read lazily and KB_GROUP_IDS is split like the AI_ROOMS list", () => {
    process.env.KB_MCP_URL = "http://mcp.kb.svc:8100/mcp";
    process.env.KB_MCP_USER = "kb-agent";
    process.env.KB_MCP_PASS = "secret";
    process.env.KB_GROUP_IDS = "kb_fleet_runbooks, kb_marburg_baseline";
    expect(kb.resolveKbSettings()).toEqual({
      url: "http://mcp.kb.svc:8100/mcp",
      user: "kb-agent",
      pass: "secret",
      groupIds: ["kb_fleet_runbooks", "kb_marburg_baseline"],
    });
  });

  test("no new dependency: the module requires only node builtins", () => {
    const source = require("node:fs").readFileSync(
      path.join(intercomRoot, "lib", "kb.js"),
      "utf8",
    );
    expect(source.match(/^const .* = require\(".*"\);?$/gm)).toEqual(null);
    expect(source).toContain("search_memory_facts");
  });
});

describe("lib/kb streamable-HTTP MCP call (hit path)", () => {
  test("initialize → notifications/initialized → tools/call, facts back", async () => {
    const { calls, fetchImpl } = mcpFetchStub();
    const context = await kbContext("Wann beginnt die Vorlesungszeit?", {
      ...TEST_SETTINGS,
      fetchImpl,
    });

    expect(calls.length).toBe(3);
    for (const call of calls) {
      expect(call.url).toBe(TEST_URL);
      expect(call.init.method).toBe("POST");
      expect(call.headers.Authorization).toBe(BASIC_AUTH);
      expect(call.headers.Accept).toContain("text/event-stream");
    }
    // Handshake in the documented order.
    expect(calls[0].body.method).toBe("initialize");
    expect(calls[0].body.params.protocolVersion).toBe("2025-03-26");
    expect(calls[1].body.method).toBe("notifications/initialized");
    expect(calls[1].headers["Mcp-Session-Id"]).toBe("session-42");
    expect(calls[2].body.method).toBe("tools/call");
    expect(calls[2].body.params.name).toBe(MCP_TOOL_NAME);
    expect(calls[2].body.params.arguments.query).toBe(
      "Wann beginnt die Vorlesungszeit?",
    );

    expect(context.used).toBe(true);
    expect(context.reason).toBeUndefined();
    expect(context.facts).toHaveLength(2);
    expect(context.facts[0]).toEqual({
      text: "Die Vorlesungszeit im Wintersemester beginnt am 14. Oktober.",
      group_id: "kb_marburg_baseline",
      uuid: "fact-1",
      episodes: 1,
    });
    // Labeled block: heading + one bullet per fact, nothing else.
    expect(context.block).toBe(
      [
        KB_PROMPT_HEADING,
        "- Die Vorlesungszeit im Wintersemester beginnt am 14. Oktober.",
        "- Das HRZ der Philipps-Universität Marburg betreibt das openEduSuite-Cluster.",
      ].join("\n"),
    );
  });

  test("top-K: more hits than the limit are sliced client-side", async () => {
    const facts = Array.from({ length: 8 }, (_, index) => ({
      fact: `Fakt ${index + 1}`,
      group_id: "kb_marburg_baseline",
    }));
    const { fetchImpl, calls } = mcpFetchStub({ facts });
    const context = await kbContext("Semesterkalender", {
      ...TEST_SETTINGS,
      limit: 3,
      fetchImpl,
    });
    expect(context.facts).toHaveLength(3);
    expect(context.block.split("\n")).toHaveLength(4); // heading + 3 bullets
    expect(context.block).toContain("- Fakt 3");
    expect(context.block).not.toContain("- Fakt 4");
    expect(calls[2].body.params.arguments).not.toHaveProperty("limit");
  });

  test("group_ids ride along when KB_GROUP_IDS is set, omitted otherwise", async () => {
    const withGroups = mcpFetchStub();
    await kbContext("q", {
      ...TEST_SETTINGS,
      groupIds: ["kb_fleet_runbooks"],
      fetchImpl: withGroups.fetchImpl,
    });
    expect(withGroups.calls[2].body.params.arguments.group_ids).toEqual([
      "kb_fleet_runbooks",
    ]);

    const withoutGroups = mcpFetchStub();
    await kbContext("q", { ...TEST_SETTINGS, fetchImpl: withoutGroups.fetchImpl });
    expect(
      withoutGroups.calls[2].body.params.arguments,
    ).not.toHaveProperty("group_ids");
  });

  test("session-less servers still work (no Mcp-Session-Id header)", async () => {
    const { fetchImpl, calls } = mcpFetchStub();
    // Patch initialize to answer without a session id.
    const fetchImplNoSession = async (url, init = {}) => {
      const response = await fetchImpl(url, init);
      if (JSON.parse(init.body).method === "initialize") {
        return { ...response, headers: {} };
      }
      return response;
    };
    const context = await kbContext("q", { ...TEST_SETTINGS, fetchImpl: fetchImplNoSession });
    expect(calls[1].headers).not.toHaveProperty("Mcp-Session-Id");
    expect(context.used).toBe(true);
  });

  test("the default fetch (globalThis.fetch) is used when none is injected", async () => {
    const spy = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url, init = {}) => {
        const body = JSON.parse(init.body);
        if (body.method === "initialize") {
          return { ok: true, status: 200, headers: {}, text: async () => "{}" };
        }
        if (body.method === "notifications/initialized") {
          return { ok: true, status: 202, headers: {}, text: async () => "" };
        }
        return toolCallResponse(KB_FACTS);
      });
    try {
      const context = await kbContext("q", TEST_SETTINGS);
      expect(context.used).toBe(true);
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0][0]).toBe(TEST_URL);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("lib/kb degradation (never blocks or fails the AI answer)", () => {
  test("timeout path: a hanging MCP is cut off at the budget", async () => {
    const started = Date.now();
    const fetchImpl = jest.fn(
      (_url, init = {}) =>
        new Promise((_resolve, reject) => {
          // A real hanging socket aborts on the controller signal.
          if (init.signal) {
            init.signal.addEventListener("abort", () => {
              const error = new Error("The operation was aborted");
              error.name = "AbortError";
              error.code = "ABORT_ERR";
              reject(error);
            });
          }
          // ... and even one that ignores the signal is raced away below.
        }),
    );
    const context = await kbContext("q", {
      ...TEST_SETTINGS,
      timeoutMs: 50,
      fetchImpl,
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchImpl).toHaveBeenCalled();
    expect(context.used).toBe(false);
    expect(context.facts).toEqual([]);
    expect(context.block).toBe("");
    expect(context.reason).toBe("kb_timeout");
  });

  test("empty path: MCP reachable but no facts → heading never appears", async () => {
    const { fetchImpl } = mcpFetchStub({ facts: [] });
    const context = await kbContext("q", { ...TEST_SETTINGS, fetchImpl });
    expect(context.used).toBe(false);
    expect(context.facts).toEqual([]);
    expect(context.block).toBe("");
    expect(context.reason).toBeUndefined();
    expect(formatKbContextBlock([])).toBe("");
  });

  test("every failure mode degrades to an empty context with a reason code", async () => {
    // HTTP errors on either MCP leg.
    for (const failOn of [["initialize"], ["tools/call"]]) {
      const { fetchImpl } = mcpFetchStub({ failOn });
      const context = await kbContext("q", { ...TEST_SETTINGS, fetchImpl });
      expect(context).toEqual({
        query: "q",
        facts: [],
        block: "",
        used: false,
        reason: "kb_http_503",
      });
    }

    // Gateway-level error (non-2xx on the tool call, other status).
    const failing = mcpFetchStub({ status: 429 });
    expect(
      (await kbContext("q", { ...TEST_SETTINGS, fetchImpl: failing.fetchImpl }))
        .reason,
    ).toBe("kb_http_429");

    // Unparseable / JSON-RPC error answers.
    const unparseable = mcpFetchStub();
    const original = unparseable.fetchImpl;
    unparseable.fetchImpl = async (url, init = {}) => {
      const response = await original(url, init);
      if (JSON.parse(init.body).method === "tools/call") {
        return { ok: true, status: 200, headers: {}, text: async () => "<html/>" };
      }
      return response;
    };
    expect(
      (await kbContext("q", { ...TEST_SETTINGS, fetchImpl: unparseable.fetchImpl }))
        .reason,
    ).toBe("kb_invalid_response");

    const rpcError = mcpFetchStub();
    const original2 = rpcError.fetchImpl;
    rpcError.fetchImpl = async (url, init = {}) => {
      const response = await original2(url, init);
      if (JSON.parse(init.body).method === "tools/call") {
        return {
          ok: true,
          status: 200,
          headers: {},
          text: async () =>
            JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32601 } }),
        };
      }
      return response;
    };
    expect(
      (await kbContext("q", { ...TEST_SETTINGS, fetchImpl: rpcError.fetchImpl }))
        .reason,
    ).toBe("kb_mcp_error");

    // Network failure (ECONNREFUSED-style).
    expect(
      (
        await kbContext("q", {
          ...TEST_SETTINGS,
          fetchImpl: async () => {
            throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
          },
        })
      ).reason,
    ).toBe("kb_request_failed");

    // No fetch client at all.
    expect(
      (await kbContext("q", { ...TEST_SETTINGS, fetchImpl: null })).reason,
    ).toBe("kb_http_client_missing");
  });

  test("unconfigured or empty inputs short-circuit before any fetch", async () => {
    const fetchImpl = jest.fn();
    expect(
      (await kbContext("q", { url: TEST_URL, user: "", pass: "", fetchImpl }))
        .reason,
    ).toBe("kb_auth_missing");
    expect(
      (await kbContext("q", { url: "", user: TEST_USER, pass: TEST_PASS, fetchImpl }))
        .reason,
    ).toBe("kb_url_missing");
    expect(
      (await kbContext("  ", { ...TEST_SETTINGS, fetchImpl })).reason,
    ).toBe("kb_query_empty");
    expect((await kbContext("q", { ...TEST_SETTINGS, enabled: false, fetchImpl })).reason).toBe(
      "kb_disabled",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("lib/kb MCP payload parsing", () => {
  test("parseMcpBody reads raw JSON and SSE data lines", () => {
    expect(parseMcpBody('{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n';
    expect(parseMcpBody(sse)).toEqual({ jsonrpc: "2.0", id: 2, result: { ok: true } });
    // The last parsable data line wins.
    expect(
      parseMcpBody('data: {"a":1}\ndata: {"b":2}\ndata: not json\n'),
    ).toEqual({ b: 2 });
    expect(parseMcpBody("")).toBe(null);
    expect(parseMcpBody(null)).toBe(null);
    expect(parseMcpBody("event: ping\n\n")).toBe(null);
  });

  test("factsFromToolResult handles the graphiti content envelope and odd shapes", () => {
    const payload = {
      result: {
        content: [
          { type: "text", text: JSON.stringify({ facts: KB_FACTS }) },
          { type: "text", text: "kein JSON" },
          { type: "text", text: JSON.stringify({ facts: [{ fact: " " }] }) },
        ],
      },
    };
    expect(factsFromToolResult(payload)).toEqual([
      {
        text: "Die Vorlesungszeit im Wintersemester beginnt am 14. Oktober.",
        group_id: "kb_marburg_baseline",
        uuid: "fact-1",
        episodes: 1,
      },
      {
        text: "Das HRZ der Philipps-Universität Marburg betreibt das openEduSuite-Cluster.",
        group_id: "kb_hrz_digital_services",
        uuid: "fact-2",
        episodes: 2,
      },
      { text: "kein JSON", group_id: null, uuid: null, episodes: null },
    ]);
    expect(factsFromToolResult({ result: { content: [] } })).toEqual([]);
    expect(factsFromToolResult({ result: { facts: [{ fact: "direkt" }] } })).toEqual([
      { text: "direkt", group_id: null, uuid: null, episodes: null },
    ]);
    expect(factsFromToolResult(null)).toEqual([]);
    expect(factsFromToolResult({})).toEqual([]);
  });

  test("formatKbContextBlock: labeled block only when facts exist", () => {
    expect(formatKbContextBlock([{ text: "a" }, { text: "b" }])).toBe(
      `${KB_PROMPT_HEADING}\n- a\n- b`,
    );
    expect(formatKbContextBlock(["plain"])).toBe(`${KB_PROMPT_HEADING}\n- plain`);
    expect(formatKbContextBlock([{ text: "  " }, null, undefined])).toBe("");
    expect(formatKbContextBlock([])).toBe("");
    expect(formatKbContextBlock(undefined)).toBe("");
    expect(formatKbContextBlock([{ text: "a" }, { text: "b" }], { limit: 1 })).toBe(
      `${KB_PROMPT_HEADING}\n- a`,
    );
  });
});

describe("nob.js + KB context (prompt enrichment and labeling)", () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = { ...OLD_ENV };
    delete process.env.KB_MCP_URL;
    delete process.env.KB_MCP_USER;
    delete process.env.KB_MCP_PASS;
    delete process.env.KB_GROUP_IDS;
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  const THREAD = [
    { sender: "@ops:hrz.example.org", body: "LDAP-Anbindung für ILIAS schlägt fehl." },
    { sender: "@admin:hrz.example.org", body: "TLS am Connector prüfen." },
  ];
  const LITELLM = {
    url: "http://litellm.llm.svc.cluster.local:4000",
    model: "qwen3-30b",
    key: "litellm-config-key-not-a-secret",
  };
  const litellmResponse = () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: "Kurze deutsche Zusammenfassung." } }],
    }),
  });

  test("buildKbQuery: redacted, sender-free, whitespace-collapsed, capped", () => {
    const query = buildKbQuery(
      [
        ...THREAD,
        {
          sender: "@a:b",
          body: "Rückfrage an max.mustermann@example.org, Tel. 030 1234 5678",
        },
      ],
      { limit: 50 },
    );
    expect(query).not.toContain("@ops");
    expect(query).not.toContain("max.mustermann@example.org");
    expect(query).not.toContain("030 1234 5678");
    expect(query).toContain("[redigiert]");
    expect(query.length).toBeLessThanOrEqual(kb.KB_QUERY_MAX_LENGTH);
    expect(buildKbQuery([], { limit: 50 })).toBe("");
    expect(
      buildKbQuery([{ sender: "@a:b", body: "x".repeat(1000) }], { limit: 50 }).length,
    ).toBe(kb.KB_QUERY_MAX_LENGTH);
  });

  test("hit path: KB facts are prepended, labeled, and the reply carries kb_facts", async () => {
    const seenPrompts = [];
    const result = await nobKbContextSummarize({
      thread: THREAD,
      kbStub: {
        facts: [{ text: "Fakt aus der Wissensbasis." }, { text: "Zweiter Fakt." }],
        block: `${KB_PROMPT_HEADING}\n- Fakt aus der Wissensbasis.\n- Zweiter Fakt.`,
        used: true,
      },
      onPrompt: (prompt) => seenPrompts.push(prompt),
    });

    expect(seenPrompts[0]).toContain("Kontext aus der Wissensbasis:");
    expect(seenPrompts[0]).toContain("- Fakt aus der Wissensbasis.");
    // KB context comes BEFORE the thread, clearly separated.
    expect(seenPrompts[0].indexOf("Kontext aus der Wissensbasis:")).toBeLessThan(
      seenPrompts[0].indexOf("Matrix-Thread"),
    );
    expect(seenPrompts[0]).toContain(
      "Nutze den Kontext aus der Wissensbasis, wo er passt",
    );
    expect(result.text).toBe("Kurze deutsche Zusammenfassung.");
    expect(result.kb_facts).toBe(2);
  });

  test("empty/timeout/failing KB: prompt unchanged, no kb_facts, summary still returned", async () => {
    for (const kbStub of [
      { facts: [], block: "", used: false, reason: "kb_timeout" },
      { facts: [], block: "", used: false, reason: "kb_http_503" },
      { facts: [], block: "", used: false, reason: "kb_auth_missing" },
      null, // even a hard stub failure must not break the summary
    ]) {
      const seenPrompts = [];
      const result = await nobKbContextSummarize({
        thread: THREAD,
        kbStub,
        onPrompt: (prompt) => seenPrompts.push(prompt),
        fetchThrows: kbStub === null,
      });
      expect(seenPrompts[0]).not.toContain("Kontext aus der Wissensbasis:");
      expect(seenPrompts[0]).toContain("Matrix-Thread");
      expect(result.text).toBe("Kurze deutsche Zusammenfassung.");
      expect(result).not.toHaveProperty("kb_facts");
    }
  });

  test("endpoint: kb_facts rides along in the 200 body (label chip for the bot)", async () => {
    const { createAiSummarizeHandler } = require(path.join(
      intercomRoot,
      "routes",
      "nob.js",
    )).nobAiSummary;
    const call = (handler, body) => {
      const state = { statusCode: 200, body: undefined };
      const res = {
        status(code) {
          state.statusCode = code;
          return this;
        },
        json(payload) {
          state.body = payload;
          return this;
        },
      };
      return Promise.resolve(handler({ body }, res)).then(() => state);
    };

    const withKb = await call(
      createAiSummarizeHandler({
        enabled: true,
        litellm: LITELLM,
        kbContextImpl: async () => ({
          facts: [{ text: "Fakt." }],
          block: `${KB_PROMPT_HEADING}\n- Fakt.`,
          used: true,
        }),
        fetchImpl: litellmResponse,
      }),
      { room_id: "#support", trigger: "!ai", messages: THREAD },
    );
    expect(withKb.statusCode).toBe(200);
    expect(withKb.body.kb_facts).toBe(1);
    expect(withKb.body.summary).toBe("Kurze deutsche Zusammenfassung.");

    const withoutKb = await call(
      createAiSummarizeHandler({
        enabled: true,
        litellm: LITELLM,
        // Default kbContext: no credentials configured → empty context, no fetch.
        fetchImpl: litellmResponse,
      }),
      { room_id: "#support", trigger: "!ai", messages: THREAD },
    );
    expect(withoutKb.statusCode).toBe(200);
    expect(withoutKb.body).toEqual({
      summary: "Kurze deutsche Zusammenfassung.",
      model: "qwen3-30b",
      room_id: "#support",
      language: "de",
      sentences: "3-4",
    });
  });

  /** Drive summarizeThread with a stubbed KB context (and optional stub blow-up). */
  async function nobKbContextSummarize({
    thread,
    kbStub,
    onPrompt,
    fetchThrows = false,
  }) {
    const { summarizeThread } = require(path.join(intercomRoot, "routes", "nob.js"))
      .nobAiSummary;
    const { calls, fetchImpl } = fetchSequence([litellmResponse()]);
    const result = await summarizeThread({
      messages: thread,
      enabled: true,
      litellm: LITELLM,
      fetchImpl,
      kbContextImpl: fetchThrows
        ? async () => {
            throw new Error("kb blew up");
          }
        : async () => kbStub,
    });
    for (const call of calls) {
      if (call.body?.messages) {
        onPrompt?.(call.body.messages[1].content);
      }
    }
    return result;
  }

  /** Minimal record-everything fetch stub (same shape as ai-summary.test.js). */
  function fetchSequence(responses) {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return responses[calls.length - 1];
    };
    return { calls, fetchImpl };
  }
});
