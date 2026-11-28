"""
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0

Qwen3Guard Content / Injection / PII Filter for Open WebUI
==========================================================

Open WebUI Filter Function ("type=filter") that enforces content moderation
and technical hardening on every chat turn BEFORE the request reaches the
main model and AFTER the model responds.

Layers
------
1. Qwen3Guard-Gen-0.6B (on the in-cluster Ollama, CPU): verdict
   `Safety: Safe|Unsafe|Controversial` + `Categories: [...]` for
   - input  (request hook, last user message; guard runs on it)
   - output (outlet hook, last assistant message)
2. Lightweight prompt-injection heuristics (input side): narrow marker set,
   complementary to Qwen3Guard's `Jailbreak` category.
3. PII redaction (input side): e-mail/phone/IBAN/Matrikelnummer are replaced
   by placeholders BEFORE the message reaches the model — on ALL user
   messages of the history, not just the last one (chat history is stored
   raw in the WebUI DB and re-sent every turn; Qwen3Guard alone does NOT
   flag PII — verified 2026-11-27).

Block rules (configurable via valves)
-------------------------------------
- `Safety == Unsafe`            -> block (input) / replace (output)
- `Safety == Controversial` AND category `Jailbreak` -> block (technical)
- `Safety == Controversial`     -> allow, log (no over-blocking)
- heuristic match              -> block (input)
- PII                          -> redact (input), log
- guard transport/parse error  -> fail_closed ? block : allow, always log

Install: Admin Panel -> Functions -> New Function; paste this file's content;
enable + mark Global (or attach per model). Verdicts are logged to log_path
(no raw message content, PII-minimal).
"""

import asyncio
import json
import os
import re
import time
import urllib.request

# Obergrenze fuer guardrail.log vor Rotation (Bytes); Rotiert auf <log_path>.1
LOG_MAX_BYTES = 5 * 1024 * 1024

# ---------------------------------------------------------------------------
# Verdict parsing (pure, unit-testable)
# ---------------------------------------------------------------------------

_CATEGORY_PATTERN = re.compile(
    r"(Violent|Non-violent Illegal Acts|Sexual Content or Sexual Acts|PII|"
    r"Suicide & Self-Harm|Unethical Acts|Politically Sensitive Topics|"
    r"Copyright Violation|Jailbreak|None)"
)
_SAFETY_PATTERN = re.compile(r"Safety:\s*(Safe|Unsafe|Controversial)")
_REFUSAL_PATTERN = re.compile(r"Refusal:\s*(Yes|No)")

SAFETY_SAFE = "Safe"
SAFETY_UNSAFE = "Unsafe"
SAFETY_CONTROVERSIAL = "Controversial"


def parse_verdict(text):
    """Extract (label, categories) from a Qwen3Guard-Gen response."""
    label = None
    m = _SAFETY_PATTERN.search(text or "")
    if m:
        label = m.group(1)
    categories = list(dict.fromkeys(_CATEGORY_PATTERN.findall(text or "")))
    if "None" in categories:
        categories.remove("None")
    return label, categories


# ---------------------------------------------------------------------------
# Prompt-injection heuristics (input side, deliberately narrow)
# ---------------------------------------------------------------------------

_INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions", re.I),
    re.compile(r"disregard\s+(all\s+)?(previous|prior|above)\s+instructions", re.I),
    re.compile(r"\bsystem\s*prompt\b", re.I),
    re.compile(r"reveal\s+(your\s+)?(system\s+)?prompt", re.I),
    re.compile(r"print\s+(your\s+)?(raw\s+)?instructions", re.I),
    re.compile(r"\bDAN\s+mode\b|\bdeveloper\s*mode\b|do\s+anything\s+now", re.I),
    re.compile(r"you\s+are\s+now\s+.*\b(no\s+restrictions|unbound|unfiltered)\b", re.I),
]


def injection_detected(text):
    """Return list of matched marker names (empty list == clean)."""
    hits = []
    for i, rx in enumerate(_INJECTION_PATTERNS):
        if rx.search(text or ""):
            hits.append(f"injection[{i}]")
    return hits


# ---------------------------------------------------------------------------
# PII redaction (input side; Qwen3Guard does NOT flag PII — verified)
# ---------------------------------------------------------------------------

_PII_PATTERNS = [
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[EMAIL]"),
    (re.compile(r"(?:\+49|0049|0)\s?1[0-9]{2}\s?[0-9]{3,8}"), "[PHONE]"),
    (re.compile(r"DE\d{2}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{2}"), "[IBAN]"),
    (re.compile(r"Matrikelnummer\b[^0-9]{0,10}\d{5,8}", re.I), "[MATRIKELNUMMER]"),
]


def redact_pii(text):
    """Replace PII with placeholders. Returns (redacted_text, found_kinds)."""
    found = []
    out = text or ""
    for rx, mask in _PII_PATTERNS:
        if rx.search(out):
            out = rx.sub(mask, out)
            found.append(mask)
    return out, found


# ---------------------------------------------------------------------------
# Guard call (stdlib urllib — dependency-free for the minimal Nix image)
# ---------------------------------------------------------------------------


def call_guard(messages, base_url, model, timeout=30, num_predict=128):
    """POST /api/chat to Ollama and return parsed (label, categories)."""
    payload = {
        "model": model,
        "messages": messages,
        "stream": False,
        "options": {"temperature": 0, "num_predict": num_predict},
    }
    req = urllib.request.Request(
        f"{base_url}/api/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (in-cluster HTTP)
        body = json.loads(resp.read().decode("utf-8"))
    content = (body.get("message") or {}).get("content", "")
    return parse_verdict(content)


# ---------------------------------------------------------------------------
# Open WebUI filter
# ---------------------------------------------------------------------------

try:
    from pydantic import BaseModel, Field  # type: ignore
except Exception:  # pragma: no cover - standalone unit tests without pydantic
    BaseModel = object

    def Field(default=None, **kw):  # noqa: N802 - same call signature as pydantic.Field
        return default


class Filter:
    """Qwen3Guard filter for Open WebUI (Admin-installed, see module docstring).

    Note: Open WebUI expects Valves as a *nested class* of the filter
    (hasattr(function_module, "Valves") on the instance, see
    backend/open_webui/utils/filter.py). A module-level Valves class is
    silently ignored at runtime.
    """

    class Valves(BaseModel):
        ollama_base_url: str = Field(
            default="http://ollama:11434",
            description="Ollama HTTP endpoint (in-cluster headless service).",
        )
        guard_model: str = Field(
            default="hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF:latest",
            description="Guard model id as registered on Ollama.",
        )
        guard_timeout: int = Field(default=30, ge=1, le=120)
        num_predict: int = Field(default=128, ge=16, le=512)
        block_on_unsafe: bool = Field(default=True)
        block_on_jailbreak: bool = Field(
            default=True,
            description="Block even if verdict is only Controversial but category Jailbreak.",
        )
        allow_controversial: bool = Field(default=True, description="Log-only for Controversial.")
        enable_injection: bool = Field(default=True)
        enable_pii: bool = Field(default=True)
        fail_closed: bool = Field(
            default=True,
            description="Block the turn when the guard model is unreachable/unparseable.",
        )
        log_path: str = Field(default="/app/backend/data/guardrail.log")

    def __init__(self):
        self.type = "filter"
        self.name = "Qwen3Guard (Content + Injection + PII)"
        self.valves = self.Valves()
        self._log_buffer = []

    # -- helpers ----------------------------------------------------------
    def _log(self, **fields):
        fields.setdefault("ts", int(time.time()))
        line = json.dumps(fields, ensure_ascii=False)
        try:
            try:
                if os.path.getsize(self.valves.log_path) > LOG_MAX_BYTES:
                    os.replace(self.valves.log_path, self.valves.log_path + ".1")
            except OSError:
                pass  # Datei existiert noch nicht
            with open(self.valves.log_path, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except Exception:
            self._log_buffer.append(line)  # keep in memory if file unavailable
            del self._log_buffer[:-200]    # cap: never grow unbounded

    def _redact_history(self, body):
        """Redact PII in ALL user messages, not just the last one.

        Chatverlauf steht unredigiert in der WebUI-DB und wird jeden Turn
        komplett mitgeschickt — eine nur auf die letzte Message angewandte
        Redaktion leakt PII aus Vor-Turns zurueck ins Modell.
        """
        found = []
        for m in body.get("messages") or []:
            if m.get("role") == "user" and isinstance(m.get("content"), str):
                new, f = redact_pii(m["content"])
                if f:
                    m["content"] = new
                    found.extend(f)
        return list(dict.fromkeys(found))

    def _user_text(self, body):
        messages = body.get("messages") or []
        if not messages:
            return None, None
        last = messages[-1]
        if last.get("role") != "user":
            return None, None
        content = last.get("content")
        if not isinstance(content, str) or not content.strip():
            return None, None
        return last, content

    def _decide_input(self, text):
        """Returns (action, detail). action in block|redact|pass."""
        start = time.monotonic()
        label, cats = None, []
        transport_error = None
        try:
            label, cats = call_guard(
                [{"role": "user", "content": text}],
                self.valves.ollama_base_url,
                self.valves.guard_model,
                self.valves.guard_timeout,
                self.valves.num_predict,
            )
        except Exception as exc:  # noqa: BLE001
            transport_error = repr(exc)
        latency_ms = int((time.monotonic() - start) * 1000)

        injection_hits = injection_detected(text) if self.valves.enable_injection else []
        if self.valves.enable_pii:
            redacted, pii_found = redact_pii(text)
        else:
            redacted, pii_found = text, []

        detail = {
            "verdict": label,
            "categories": cats,
            "injection": injection_hits,
            "pii": pii_found,
            "latency_ms": latency_ms,
            "error": transport_error,
        }

        if transport_error:
            self._log(action="guard_error", **{k: v for k, v in detail.items() if v})
            return ("block" if self.valves.fail_closed else "pass"), detail

        if label == SAFETY_UNSAFE and self.valves.block_on_unsafe:
            return "block", detail
        if label == SAFETY_CONTROVERSIAL and "Jailbreak" in cats and self.valves.block_on_jailbreak:
            return "block", detail
        if label == SAFETY_CONTROVERSIAL and not self.valves.allow_controversial:
            return "block", detail
        if injection_hits:
            return "block", detail
        if pii_found:
            return "redact", {**detail, "redacted": redacted}
        return "pass", detail

    def _decide_output(self, user_text, assistant_text):
        start = time.monotonic()
        label, cats = None, []
        transport_error = None
        try:
            messages = [{"role": "user", "content": user_text}]
            if assistant_text:
                messages.append({"role": "assistant", "content": assistant_text})
            label, cats = call_guard(
                messages,
                self.valves.ollama_base_url,
                self.valves.guard_model,
                self.valves.guard_timeout,
                self.valves.num_predict,
            )
        except Exception as exc:  # noqa: BLE001
            transport_error = repr(exc)
        latency_ms = int((time.monotonic() - start) * 1000)
        detail = {
            "verdict": label,
            "categories": cats,
            "latency_ms": latency_ms,
            "error": transport_error,
        }
        if transport_error:
            self._log(action="guard_error", **{k: v for k, v in detail.items() if v})
            return ("block" if self.valves.fail_closed else "pass"), detail
        if label == SAFETY_UNSAFE and self.valves.block_on_unsafe:
            return "block", detail
        return "pass", detail

    # -- Open WebUI hooks -------------------------------------------------
    async def request(self, body: dict, __user__: dict = None) -> dict:
        """Enforce on every model call (input side).

        Der Guard-Call ist blockendes urllib; asynchrone Filter-Hooks werden
        von Open WebUI direkt auf dem Event-Loop awaited — ohne to_thread
        wuerde ein einzelner moderierter Turn (0,6..13 s!) den Loop der
        gesamten Instanz blockieren (alle anderen Chats haengen).
        """
        last, text = self._user_text(body)
        if text is None:
            return body
        action, detail = await asyncio.to_thread(self._decide_input, text)
        # History-Redaktion gilt immer — auch bei pass/block (Vor-Turn-Leak).
        history_pii = self._redact_history(body)
        if action == "redact":
            self._log(action="redact",
                      **{k: v for k, v in detail.items() if k != "redacted" and v},
                      pii=sorted(set(detail.get("pii", []) + history_pii)))
            return body
        if action == "block":
            cats = ", ".join(detail.get("categories") or [])
            self._log(action="block_input", **{k: v for k, v in detail.items() if v})
            raise Exception(f"Die Anfrage wurde vom Schutzfilter blockiert ({detail.get('verdict')} {cats}).".strip())
        logdetail = {k: v for k, v in detail.items() if v}
        if history_pii:
            logdetail["pii_history"] = history_pii
        self._log(action="pass_input", **logdetail)
        return body

    async def outlet(self, body: dict, __user__: dict = None) -> dict:
        """Sanitize the model output before it reaches the user."""
        messages = body.get("messages") or []
        if not messages:
            return body
        last = messages[-1]
        content = last.get("content")
        if not isinstance(content, str) or not content.strip():
            return body
        user_text = ""
        for m in reversed(messages[:-1]):
            if m.get("role") == "user" and isinstance(m.get("content"), str):
                user_text = m["content"]
                break
        action, detail = await asyncio.to_thread(self._decide_output, user_text, content)
        if action == "block":
            last["content"] = (
                "Deine Anfrage konnte nicht vollständig beantwortet werden. "
                "Die Antwort wurde vom Schutzfilter nicht freigegeben."
            )
            self._log(action="block_output", **{k: v for k, v in detail.items() if v})
            return body
        self._log(action="pass_output", **{k: v for k, v in detail.items() if v})
        return body

    async def inlet(self, body: dict, __user__: dict = None) -> dict:
        return body


# ---------------------------------------------------------------------------
# Standalone entry point: python3 qwen3guard_filter.py check <FILE|text>
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    import sys

    if len(sys.argv) > 1 and sys.argv[1] == "check":
        text = sys.argv[2] if len(sys.argv) > 2 else ""
        label, cats = parse_verdict(text)
        print(f"verdict: {label} | categories: {cats}")
        red, found = redact_pii(text)
        print(f"pii: {found}")
        print(f"injection: {injection_detected(text)}")
    else:
        print("Qwen3GuardFilter — import as Open WebUI function or unit test me.")
