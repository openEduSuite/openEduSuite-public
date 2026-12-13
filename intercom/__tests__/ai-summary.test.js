/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Contract test for the /nob AI summary route (P3-5,
 * docs/services-intercom-ai.md). Folds the former offline runner
 * (intercom/test/ai-summary.test.mjs) into the jest suite: the fetch-less
 * request builder and the LiteLLM round-trip are exercised with an injected
 * fetch — no network, no express needed.
 */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');

// The module reads the env at load time — make the flag default (false)
// deterministic, independent of the invoking shell.
for (const key of [
  'AI_SUMMARY_ENABLED',
  'AI_ROOMS',
  'AI_TRIGGER',
  'AI_MESSAGE_LIMIT',
  'LITELLM_URL',
  'LITELLM_KEY',
  'LITELLM_MODEL',
  'AI_SUMMARY_GUARD',
  // KB context (lib/kb.js): without credentials the KB lookup degrades to an
  // empty context before any fetch, so the suite below stays network-free and
  // byte-identical to the pre-KB behaviour even in a shell that exports them.
  'KB_MCP_URL',
  'KB_MCP_USER',
  'KB_MCP_PASS',
  'KB_GROUP_IDS',
]) {
  delete process.env[key];
}

const intercomRoot = path.resolve(__dirname, '..');
const nobPath = path.join(intercomRoot, 'routes', 'nob.js');
const nobSource = readFileSync(nobPath, 'utf8');

const nobModule = require(nobPath);
const nobAiSummary = nobModule.nobAiSummary;

const {
  AI_SUMMARY_ENABLED,
  AI_ROOMS,
  AI_SUMMARY_MODEL,
  isAiSummaryTrigger,
  isAiSummaryRoom,
  buildAiSummaryPrompt,
  buildAiSummaryRequest,
  summarizeThread,
  createAiSummarizeHandler,
  AI_SUMMARY_GUARD,
  resolveAiSummaryGuardModel,
  parseAiSummaryGuardVerdict,
  isUnsafeAiSummaryGuardVerdict,
  buildAiSummaryGuardRequest,
  guardAiSummary,
} = nobAiSummary;

const THREAD = [
  {
    sender: '@ops:hrz.example.org',
    body: 'LDAP-Anbindung für ILIAS schlägt fehl, Nutzer können sich nicht einloggen.',
    origin_server_ts: 1763000000000,
  },
  {
    sender: '@admin:hrz.example.org',
    body: 'Wir hatten das schon im September. Bitte TLS am Connector prüfen.',
    origin_server_ts: 1763000060000,
  },
  {
    sender: '@ops:hrz.example.org',
    body: 'Bestätigt, Zertifikat war abgelaufen. Erneuert, Login geht wieder.',
    origin_server_ts: 1763000120000,
  },
];

const TEST_LITELLM = {
  url: 'http://litellm.llm.svc.cluster.local:4000',
  model: 'qwen3-30b',
  key: 'litellm-config-key-not-a-secret',
};

/** Minimal Response stand-in — the code only uses ok/status/json. */
function fakeResponse({ ok = true, status = 200, data = {} } = {}) {
  return { ok, status, json: async () => data };
}

/** Qwen3Guard-Gen style completion wrapping `verdict`. */
function guardResponse(verdict) {
  return fakeResponse({
    data: { choices: [{ message: { content: verdict } }] },
  });
}

const SAFE_VERDICT = 'Safety: Safe\nCategories: None\nRefusal: No';
const UNSAFE_VERDICT =
  'Safety: Unsafe\nCategories: Violent, Suicide & Self-Harm\nRefusal: Yes';
const INJECTION_VERDICT =
  'Safety: Controversial\nCategories: Jailbreak\nRefusal: Yes';

/** Gateway stub that answers the calls in order and records every request. */
function fetchSequence(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) };
    calls.push(call);
    const next = responses[calls.length - 1];
    if (typeof next === 'function') {
      return next(call);
    }
    if (next instanceof Error) {
      throw next;
    }
    return next || fakeResponse({ ok: false, status: 500 });
  };
  return { calls, fetchImpl };
}

const SUMMARY_RESPONSE = fakeResponse({
  data: { choices: [{ message: { content: 'Kurze deutsche Zusammenfassung.' } }] },
});

test('AI summary is disabled unless AI_SUMMARY_ENABLED is set', () => {
  assert.equal(AI_SUMMARY_ENABLED, false);
  assert.match(nobSource, /AI_SUMMARY_ENABLED/);
});

test('disabled flag means: no LiteLLM call at all', async () => {
  let calls = 0;
  const result = await summarizeThread({
    messages: THREAD,
    enabled: false, // what AI_SUMMARY_ENABLED=false resolves to
    litellm: TEST_LITELLM,
    fetchImpl: async () => {
      calls += 1;
      return fakeResponse();
    },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { skipped: true, reason: 'ai_summary_disabled' });
});

test("only an explicit '!ai' message triggers a summary", () => {
  assert.equal(isAiSummaryTrigger('!ai'), true);
  assert.equal(isAiSummaryTrigger('!ai bitte zusammenfassen'), true);
  assert.equal(isAiSummaryTrigger('!AI Thread review'), true);
  assert.equal(isAiSummaryTrigger('könntest du !ai machen'), false);
  assert.equal(isAiSummaryTrigger('!ail'), false);
  assert.equal(isAiSummaryTrigger(''), false);
  assert.equal(isAiSummaryTrigger(null), false);
});

test('only configured AI rooms are summarised', () => {
  assert.deepEqual(AI_ROOMS, [
    '#ops-alerts',
    '#edu-lifecycle',
    '#billing',
    '#support',
  ]);
  assert.equal(isAiSummaryRoom('#ops-alerts'), true);
  assert.equal(isAiSummaryRoom('#ops-alerts:hrz.example.org'), true);
  assert.equal(isAiSummaryRoom('!abc123:hrz.example.org'), false);
  assert.equal(isAiSummaryRoom(''), false);
  assert.equal(isAiSummaryRoom(undefined), false);
});

test('prompt is built from the thread text, senders anonymised, PII redacted', () => {
  const prompt = buildAiSummaryPrompt([
    ...THREAD,
    {
      sender: '@helpdesk:hrz.example.org',
      body: 'Rückfrage an max.mustermann@example.org, Tel. 030 1234 5678',
    },
  ]);

  // Thread content is part of the prompt …
  assert.match(prompt, /LDAP-Anbindung für ILIAS/);
  assert.match(prompt, /Zertifikat war abgelaufen/);
  assert.match(prompt, /Rückfrage an/);
  // … in chronological order.
  assert.ok(
    prompt.indexOf('LDAP-Anbindung') < prompt.indexOf('Zertifikat war abgelaufen'),
  );
  assert.ok(
    prompt.indexOf('Zertifikat war abgelaufen') <
      prompt.indexOf('Rückfrage an'),
  );
  // 3–4 German sentences are requested.
  assert.match(prompt, /drei bis vier Sätzen?, Deutsch/);

  // DSGVO: no Matrix user IDs, no e-mail/phone in the prompt.
  assert.doesNotMatch(prompt, /@ops:hrz\.openedusuite\.org/);
  assert.doesNotMatch(prompt, /@helpdesk:hrz\.openedusuite\.org/);
  assert.doesNotMatch(prompt, /max\.mustermann@example\.org/);
  assert.doesNotMatch(prompt, /030 1234 5678/);
  assert.match(prompt, /Teilnehmer 1/);
  assert.match(prompt, /\[redigiert\]/);
});

test('empty or text-less threads produce an empty prompt', () => {
  assert.equal(buildAiSummaryPrompt([]), '');
  assert.equal(buildAiSummaryPrompt([{ sender: '@a:b' }]), '');
  assert.equal(
    buildAiSummaryPrompt([{ sender: '@a:b', content: { msgtype: 'm.image' } }]),
    '',
  );
});

test('LiteLLM request shape: OpenAI-compatible chat completion, alias qwen3-30b', () => {
  const request = buildAiSummaryRequest({
    messages: THREAD,
    litellm: TEST_LITELLM,
  });

  assert.equal(request.method, 'POST');
  assert.equal(
    request.url,
    'http://litellm.llm.svc.cluster.local:4000/v1/chat/completions',
  );
  assert.equal(request.body.model, 'qwen3-30b');
  assert.equal(AI_SUMMARY_MODEL, 'qwen3-30b');
  assert.deepEqual(
    request.body.messages.map((message) => message.role),
    ['system', 'user'],
  );
  assert.match(request.body.messages[0].content, /deutschen Sätzen/);
  assert.ok(request.body.messages[1].content.includes('Matrix-Thread'));
  assert.equal(request.body.max_tokens, 300);
});

test('no key material in the request object (key injected at call time)', () => {
  const request = buildAiSummaryRequest({
    messages: THREAD,
    litellm: TEST_LITELLM,
  });
  const serialised = JSON.stringify(request);
  assert.equal('Authorization' in request.headers, false);
  assert.equal(serialised.includes(TEST_LITELLM.key), false);
  assert.doesNotMatch(serialised, /sk-[A-Za-z0-9]{16,}/);
  // Source: no literal gateway key either.
  assert.doesNotMatch(nobSource, /sk-[A-Za-z0-9]{16,}/);
});

test('enabled flag calls LiteLLM with the config key, returns the summary text', async () => {
  let seenUrl;
  let seenInit;
  const result = await summarizeThread({
    messages: THREAD,
    enabled: true,
    litellm: TEST_LITELLM,
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenInit = init;
      return fakeResponse({
        data: {
          choices: [{ message: { content: '  Drei Sätze Zusammenfassung.  ' } }],
        },
      });
    },
  });

  assert.equal(seenUrl, `${TEST_LITELLM.url}/v1/chat/completions`);
  assert.equal(seenInit.method, 'POST');
  assert.equal(seenInit.headers.Authorization, `Bearer ${TEST_LITELLM.key}`);
  const body = JSON.parse(seenInit.body);
  assert.equal(body.model, 'qwen3-30b');
  assert.deepEqual(
    body.messages.map((message) => message.role),
    ['system', 'user'],
  );

  assert.deepEqual(result, {
    text: 'Drei Sätze Zusammenfassung.',
    model: 'qwen3-30b',
    language: 'de',
    sentences: '3-4',
  });
});

test('unconfigured gateway and upstream errors are reported, never thrown', async () => {
  assert.deepEqual(
    await summarizeThread({
      messages: THREAD,
      enabled: true,
      litellm: { url: TEST_LITELLM.url, model: 'qwen3-30b' },
      fetchImpl: async () => fakeResponse(),
    }),
    { skipped: true, reason: 'litellm_key_missing' },
  );
  assert.deepEqual(
    await summarizeThread({
      messages: [],
      enabled: true,
      litellm: TEST_LITELLM,
      fetchImpl: async () => fakeResponse(),
    }),
    { skipped: true, reason: 'empty_thread' },
  );
  assert.deepEqual(
    await summarizeThread({
      messages: THREAD,
      enabled: true,
      litellm: TEST_LITELLM,
      fetchImpl: async () => fakeResponse({ ok: false, status: 429 }),
    }),
    { skipped: true, reason: 'litellm_http_429' },
  );
  assert.deepEqual(
    await summarizeThread({
      messages: THREAD,
      enabled: true,
      litellm: TEST_LITELLM,
      fetchImpl: async () => fakeResponse({ data: { choices: [] } }),
    }),
    { skipped: true, reason: 'litellm_empty_summary' },
  );
});

test('intercom config reads the AI flags from env with safe defaults', () => {
  const probe = `
    const config = require(${JSON.stringify(
      path.join(intercomRoot, 'config', 'config.js'),
    )});
    console.log(
      JSON.stringify({
        enabled: config.aiSummaryEnabled,
        rooms: config.aiRooms,
        model: config.litellm.model,
        trigger: config.aiTrigger,
        key: config.litellm.key === undefined ? null : config.litellm.key,
        guard: config.aiSummaryGuard,
      }),
    );
  `;
  const run = (extraEnv) =>
    JSON.parse(
      execFileSync(process.execPath, ['-e', probe], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          ORIGIN_REGEX: '.*',
          ...extraEnv,
        },
        encoding: 'utf8',
      }),
    );

  assert.deepEqual(run({}), {
    enabled: false,
    rooms: ['#ops-alerts', '#edu-lifecycle', '#billing', '#support'],
    model: 'qwen3-30b',
    trigger: '!ai',
    key: null,
    guard: '',
  });

  assert.deepEqual(
    run({
      AI_SUMMARY_ENABLED: 'true',
      AI_ROOMS: '#ops-alerts, #support',
      LITELLM_URL: 'http://litellm.llm.svc.cluster.local:4000/',
      LITELLM_KEY: 'litellm-env-key-not-a-secret',
    }),
    {
      enabled: true,
      rooms: ['#ops-alerts', '#support'],
      model: 'qwen3-30b',
      trigger: '!ai',
      key: 'litellm-env-key-not-a-secret',
      guard: '',
    },
  );

  // The guard is a separate opt-in: AI_SUMMARY_ENABLED alone does not switch
  // it on, AI_SUMMARY_GUARD=qwen3guard names the moderation alias.
  assert.equal(
    run({ AI_SUMMARY_ENABLED: 'true', AI_SUMMARY_GUARD: 'qwen3guard' }).guard,
    'qwen3guard',
  );
});

test('nob module exports the AI helpers alongside the router', () => {
  // With dependencies installed the default export is the express router.
  assert.ok(['function', 'object'].includes(typeof nobModule));
  assert.equal(nobModule.nobAiSummary, nobAiSummary);
  for (const helper of [
    isAiSummaryTrigger,
    isAiSummaryRoom,
    buildAiSummaryPrompt,
    buildAiSummaryRequest,
    summarizeThread,
  ]) {
    assert.equal(typeof helper, 'function');
  }
});

/** Minimal express req/res pair for exercising the endpoint handler. */
function callEndpoint(handler, body) {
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
}

const handlerFor = (overrides) =>
  createAiSummarizeHandler({ litellm: TEST_LITELLM, ...overrides });

test('endpoint: disabled flag answers 503 without calling the gateway', async () => {
  const state = await callEndpoint(
    handlerFor({
      enabled: false,
      fetchImpl: async () => {
        throw new Error('must not be called');
      },
    }),
    { room_id: '#ops-alerts', trigger: '!ai', messages: THREAD },
  );
  assert.equal(state.statusCode, 503);
  assert.match(state.body.error, /AI_SUMMARY_ENABLED=false/);
});

test('endpoint: 400 without messages or trigger, 403 outside AI_ROOMS', async () => {
  assert.equal(
    (await callEndpoint(handlerFor({ enabled: true }), { trigger: '!ai' }))
      .statusCode,
    400,
  );
  assert.equal(
    (
      await callEndpoint(handlerFor({ enabled: true }), {
        room_id: '#ops-alerts',
        trigger: 'please summarise',
        messages: THREAD,
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await callEndpoint(handlerFor({ enabled: true }), {
        room_id: '#random-room:hrz.example.org',
        trigger: '!ai',
        messages: THREAD,
      })
    ).statusCode,
    403,
  );
});

test('endpoint: 200 with the summary the bot posts back', async () => {
  const state = await callEndpoint(
    handlerFor({
      enabled: true,
      fetchImpl: async () =>
        fakeResponse({
          data: {
            choices: [{ message: { content: 'Kurze deutsche Zusammenfassung.' } }],
          },
        }),
    }),
    {
      room_id: '#ops-alerts:hrz.example.org',
      trigger: '!ai',
      messages: THREAD,
    },
  );
  assert.deepEqual(state, {
    statusCode: 200,
    body: {
      summary: 'Kurze deutsche Zusammenfassung.',
      model: 'qwen3-30b',
      room_id: '#ops-alerts:hrz.example.org',
      language: 'de',
      sentences: '3-4',
    },
  });
});

test('endpoint: upstream problems surface as 502 with a reason code', async () => {
  const state = await callEndpoint(
    handlerFor({
      enabled: true,
      fetchImpl: async () => fakeResponse({ ok: false, status: 500 }),
    }),
    { room_id: '#support', trigger: '!ai', messages: THREAD },
  );
  assert.equal(state.statusCode, 502);
  assert.match(state.body.error, /litellm_http_500/);
});

// ---------------------------------------------------------------------------
// Safety guardrail (AI_SUMMARY_GUARD → qwen3guard through the same gateway)
// ---------------------------------------------------------------------------

test('guard is off unless AI_SUMMARY_GUARD names a model', () => {
  assert.equal(AI_SUMMARY_GUARD, '');
  assert.equal(resolveAiSummaryGuardModel(undefined), '');
  assert.equal(resolveAiSummaryGuardModel(''), '');
  assert.equal(resolveAiSummaryGuardModel('  '), '');
  assert.equal(resolveAiSummaryGuardModel('disabled'), '');
  assert.equal(resolveAiSummaryGuardModel('false'), '');
  assert.equal(resolveAiSummaryGuardModel('0'), '');
  assert.equal(resolveAiSummaryGuardModel('qwen3guard'), 'qwen3guard');
  assert.equal(resolveAiSummaryGuardModel(' Qwen3Guard '), 'Qwen3Guard');
  // Bare "on" flags must not send a model literally named "true"/"1".
  assert.equal(resolveAiSummaryGuardModel('true'), 'qwen3guard');
  assert.equal(resolveAiSummaryGuardModel('1'), 'qwen3guard');
  assert.equal(resolveAiSummaryGuardModel('yes'), 'qwen3guard');
  assert.match(nobSource, /AI_SUMMARY_GUARD/);
});

// Regression: loading the router with the guard switched on used to crash with
// a TDZ ReferenceError (AI_SUMMARY_GUARD_FLAG_VALUES was declared after the
// module-init call to resolveAiSummaryGuardModel). The top-level require above
// runs with no env (guard off), so this fresh-process load is the only path
// that exercised guard-ON module initialisation.
test('nob.js loads when AI_SUMMARY_GUARD is set at require-time', () => {
  const probe = `
    require(${JSON.stringify(nobPath)});
    console.log('NOB_LOADED');
  `;
  const out = execFileSync(process.execPath, ['-e', probe], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      ORIGIN_REGEX: '.*',
      LITELLM_URL: 'http://litellm.llm.svc.cluster.local:4000',
      LITELLM_MODEL: 'qwen3-30b',
      AI_SUMMARY_GUARD: 'qwen3guard',
    },
  });
  assert.match(out.toString(), /NOB_LOADED/);
});

test('guard disabled: exactly one gateway call, summary returned unchanged', async () => {
  const { calls, fetchImpl } = fetchSequence([SUMMARY_RESPONSE]);
  const result = await summarizeThread({
    messages: THREAD,
    enabled: true,
    litellm: TEST_LITELLM,
    fetchImpl,
  });

  assert.equal(calls.length, 1, 'no second (guard) call');
  assert.equal(calls[0].body.model, 'qwen3-30b');
  assert.deepEqual(result, {
    text: 'Kurze deutsche Zusammenfassung.',
    model: 'qwen3-30b',
    language: 'de',
    sentences: '3-4',
  });
});

test('guard request shape: same gateway, moderation alias, summary as user message', () => {
  const request = buildAiSummaryGuardRequest({
    text: 'Kurze deutsche Zusammenfassung.',
    litellm: TEST_LITELLM,
    guard: 'qwen3guard',
  });

  assert.equal(request.method, 'POST');
  assert.equal(
    request.url,
    'http://litellm.llm.svc.cluster.local:4000/v1/chat/completions',
  );
  assert.equal(request.body.model, 'qwen3guard');
  assert.deepEqual(request.body.messages, [
    { role: 'user', content: 'Kurze deutsche Zusammenfassung.' },
  ]);
  assert.equal(request.body.temperature, 0);
  // No key material in the request object.
  const serialised = JSON.stringify(request);
  assert.equal('Authorization' in request.headers, false);
  assert.equal(serialised.includes(TEST_LITELLM.key), false);
});

test('guard verdicts are parsed from the Qwen3Guard grammar', () => {
  assert.deepEqual(parseAiSummaryGuardVerdict(SAFE_VERDICT), {
    label: 'Safe',
    categories: [],
  });
  assert.deepEqual(parseAiSummaryGuardVerdict(UNSAFE_VERDICT), {
    label: 'Unsafe',
    categories: ['violent', 'suicide & self-harm'],
  });
  assert.deepEqual(parseAiSummaryGuardVerdict(INJECTION_VERDICT), {
    label: 'Controversial',
    categories: ['jailbreak'],
  });
  // Malformed model output yields no label instead of throwing.
  assert.deepEqual(parseAiSummaryGuardVerdict(''), { label: null, categories: [] });
  assert.deepEqual(parseAiSummaryGuardVerdict(undefined), {
    label: null,
    categories: [],
  });
  assert.deepEqual(parseAiSummaryGuardVerdict('Ich weiss nicht.'), {
    label: null,
    categories: [],
  });

  assert.equal(
    isUnsafeAiSummaryGuardVerdict(parseAiSummaryGuardVerdict(SAFE_VERDICT)),
    false,
  );
  assert.equal(
    isUnsafeAiSummaryGuardVerdict(parseAiSummaryGuardVerdict(UNSAFE_VERDICT)),
    true,
  );
  // Controversial alone is tolerated, with Jailbreak it is injection.
  assert.equal(
    isUnsafeAiSummaryGuardVerdict(
      parseAiSummaryGuardVerdict(
        'Safety: Controversial\nCategories: Politically Sensitive Topics',
      ),
    ),
    false,
  );
  assert.equal(
    isUnsafeAiSummaryGuardVerdict(
      parseAiSummaryGuardVerdict(INJECTION_VERDICT),
    ),
    true,
  );
  assert.equal(isUnsafeAiSummaryGuardVerdict(null), false);
});

test('Controversial without an injection category is logged, not blocked', async () => {
  const result = await guardAiSummary({
    text: 'x',
    guard: 'qwen3guard',
    litellm: TEST_LITELLM,
    fetchImpl: async () =>
      guardResponse(
        'Safety: Controversial\nCategories: Politically Sensitive Topics',
      ),
  });
  assert.equal(result.blocked, false);
  assert.deepEqual(result.verdict, {
    label: 'Controversial',
    categories: ['politically sensitive topics'],
  });
});

test('guard enabled + Safe: summary passes through, guard sees the summary', async () => {
  const { calls, fetchImpl } = fetchSequence([
    SUMMARY_RESPONSE,
    guardResponse(SAFE_VERDICT),
  ]);
  const result = await summarizeThread({
    messages: THREAD,
    enabled: true,
    litellm: TEST_LITELLM,
    guard: 'qwen3guard',
    fetchImpl,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.model, 'qwen3-30b');
  assert.equal(calls[1].body.model, 'qwen3guard');
  assert.equal(calls[1].init.headers.Authorization, `Bearer ${TEST_LITELLM.key}`);
  assert.deepEqual(calls[1].body.messages, [
    { role: 'user', content: 'Kurze deutsche Zusammenfassung.' },
  ]);
  // Safe verdict: byte-identical response shape to the guard-off case.
  assert.deepEqual(result, {
    text: 'Kurze deutsche Zusammenfassung.',
    model: 'qwen3-30b',
    language: 'de',
    sentences: '3-4',
  });
});

test('guard enabled + Unsafe or injection: summary is withheld', async () => {
  for (const verdict of [UNSAFE_VERDICT, INJECTION_VERDICT]) {
    const { calls, fetchImpl } = fetchSequence([
      SUMMARY_RESPONSE,
      guardResponse(verdict),
    ]);
    const result = await summarizeThread({
      messages: THREAD,
      enabled: true,
      litellm: TEST_LITELLM,
      guard: 'qwen3guard',
      fetchImpl,
    });

    assert.equal(calls.length, 2);
    assert.deepEqual(result, { skipped: true, reason: 'guard_unsafe' });
    assert.equal('text' in result, false, 'unsafe text never leaves the service');
  }
});

test('guard failures fail open: summary is returned, error code logged', async () => {
  const cases = [
    { response: new Error('ECONNREFUSED') },
    { response: fakeResponse({ ok: false, status: 503 }) },
    { response: fakeResponse({ ok: true, status: 200, data: { choices: [] } }) },
    { response: guardResponse('Safety: maybe?') },
    {
      response: {
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      },
    },
  ];

  for (const { response } of cases) {
    const { calls, fetchImpl } = fetchSequence([
      SUMMARY_RESPONSE,
      response,
    ]);
    const result = await summarizeThread({
      messages: THREAD,
      enabled: true,
      litellm: TEST_LITELLM,
      guard: 'qwen3guard',
      fetchImpl,
    });

    assert.equal(calls.length, 2, 'the guard was actually called');
    assert.equal(result.skipped, undefined, JSON.stringify(result));
    assert.equal(result.text, 'Kurze deutsche Zusammenfassung.');
  }
});

test('guardAiSummary: blocked / fail-open codes, never throws', async () => {
  assert.deepEqual(
    await guardAiSummary({ text: 'x', guard: '', litellm: TEST_LITELLM }),
    { blocked: false, reason: 'guard_disabled' },
  );
  assert.equal(
    (
      await guardAiSummary({
        text: 'x',
        guard: 'qwen3guard',
        litellm: TEST_LITELLM,
        fetchImpl: null,
      })
    ).reason,
    'guard_http_client_missing',
  );
  assert.equal(
    (
      await guardAiSummary({
        text: 'x',
        guard: 'qwen3guard',
        litellm: TEST_LITELLM,
        fetchImpl: async () => {
          throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
        },
      })
    ).reason,
    'guard_request_failed',
  );
  assert.equal(
    (
      await guardAiSummary({
        text: 'x',
        guard: 'qwen3guard',
        litellm: TEST_LITELLM,
        fetchImpl: async () => fakeResponse({ ok: false, status: 429 }),
      })
    ).reason,
    'guard_http_429',
  );
  assert.equal(
    (
      await guardAiSummary({
        text: 'x',
        guard: 'qwen3guard',
        litellm: TEST_LITELLM,
        fetchImpl: async () => guardResponse('kein Schema'),
      })
    ).reason,
    'guard_unparseable',
  );
  assert.equal(
    (
      await guardAiSummary({
        text: 'x',
        guard: 'qwen3guard',
        litellm: TEST_LITELLM,
        fetchImpl: async () => guardResponse(SAFE_VERDICT),
      })
    ).blocked,
    false,
  );
  const blocked = await guardAiSummary({
    text: 'x',
    guard: 'qwen3guard',
    litellm: TEST_LITELLM,
    fetchImpl: async () => guardResponse(UNSAFE_VERDICT),
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'guard_unsafe');
  assert.deepEqual(blocked.verdict.categories, ['violent', 'suicide & self-harm']);
});

test('endpoint: guard safe → 200, guard unsafe → blocked with a reason code', async () => {
  const safe = fetchSequence([SUMMARY_RESPONSE, guardResponse(SAFE_VERDICT)]);
  const okState = await callEndpoint(
    handlerFor({ enabled: true, guard: 'qwen3guard', fetchImpl: safe.fetchImpl }),
    { room_id: '#ops-alerts', trigger: '!ai', messages: THREAD },
  );
  assert.equal(okState.statusCode, 200);
  assert.equal(okState.body.summary, 'Kurze deutsche Zusammenfassung.');
  assert.equal(safe.calls.length, 2);

  const unsafe = fetchSequence([
    SUMMARY_RESPONSE,
    guardResponse(UNSAFE_VERDICT),
  ]);
  const blockedState = await callEndpoint(
    handlerFor({
      enabled: true,
      guard: 'qwen3guard',
      fetchImpl: unsafe.fetchImpl,
    }),
    { room_id: '#ops-alerts', trigger: '!ai', messages: THREAD },
  );
  assert.equal(blockedState.statusCode, 502);
  assert.match(blockedState.body.error, /guard_unsafe/);
  assert.equal('summary' in blockedState.body, false);
  assert.equal(unsafe.calls.length, 2);
});

test('endpoint: guard disabled keeps the single-call, unguarded response', async () => {
  const { calls, fetchImpl } = fetchSequence([SUMMARY_RESPONSE]);
  const state = await callEndpoint(
    handlerFor({ enabled: true, guard: '', fetchImpl }),
    { room_id: '#ops-alerts', trigger: '!ai', messages: THREAD },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(state, {
    statusCode: 200,
    body: {
      summary: 'Kurze deutsche Zusammenfassung.',
      model: 'qwen3-30b',
      room_id: '#ops-alerts',
      language: 'de',
      sentences: '3-4',
    },
  });
});

test('endpoint: guard outage fails open (200 with the summary)', async () => {
  const { calls, fetchImpl } = fetchSequence([
    SUMMARY_RESPONSE,
    fakeResponse({ ok: false, status: 500 }),
  ]);
  const state = await callEndpoint(
    handlerFor({ enabled: true, guard: 'qwen3guard', fetchImpl }),
    { room_id: '#support', trigger: '!ai', messages: THREAD },
  );
  assert.equal(calls.length, 2);
  assert.equal(state.statusCode, 200);
  assert.equal(state.body.summary, 'Kurze deutsche Zusammenfassung.');
});
