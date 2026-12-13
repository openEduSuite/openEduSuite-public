test("debug2", async () => {
  const THREAD = [{ sender: "@a:b", body: "Hallo" }];
  const LITELLM = { url: "http://litellm:4000", model: "qwen3-30b", key: "k" };
  const litellmResponse = () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "Kurze deutsche Zusammenfassung." } }] }) });
  const fetchImpl = async (url, init) => litellmResponse();
  const { buildAiSummaryRequest, guardAiSummary } = require("../routes/nob.js").nobAiSummary;
  const request = buildAiSummaryRequest({ messages: THREAD, litellm: LITELLM });
  try {
    const response = await fetchImpl(request.url, { method: request.method, headers: { ...request.headers, Authorization: `Bearer ${LITELLM.key}` }, body: JSON.stringify(request.body) });
    console.log("ok", response.ok, JSON.stringify(await response.json()));
  } catch (e) {
    console.log("THREW", e && e.message, e && e.constructor && e.constructor.name);
  }
  const g = await guardAiSummary({ text: "x", guard: "", litellm: LITELLM });
  console.log("guard", JSON.stringify(g));
});
