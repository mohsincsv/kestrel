"""`rlm.ask(prompt)`: one model call through the bridge, capped per execution and per minute."""

from __future__ import annotations

import json
import os
import time
from collections import deque


class RLMError(RuntimeError):
    pass


class RLMBudgetError(RLMError):
    pass


def _limit(name: str, default: int) -> int:
    try:
        return int((os.environ.get(name) or "").strip() or default)
    except ValueError:
        return default


MAX_PER_EXECUTION = _limit("KESTREL_RLM_MAX_PER_EXECUTION", 40)
MAX_PER_MINUTE = _limit("KESTREL_RLM_MAX_PER_MINUTE", 120)

_this_execution = 0
_last_minute: deque[float] = deque()


def begin_execution() -> None:
    global _this_execution
    _this_execution = 0


def _charge() -> None:
    global _this_execution
    if _this_execution >= MAX_PER_EXECUTION:
        raise RLMBudgetError(
            f"rlm.ask limit reached: {MAX_PER_EXECUTION} calls already made in this execution. "
            "Return what you have, or continue in a new execution."
        )
    now = time.monotonic()
    while _last_minute and now - _last_minute[0] >= 60:
        _last_minute.popleft()
    if len(_last_minute) >= MAX_PER_MINUTE:
        wait = 60 - (now - _last_minute[0])
        raise RLMBudgetError(f"rlm.ask rate limit reached: {MAX_PER_MINUTE} calls in the last minute. Retry in {wait:.0f} s.")
    _this_execution += 1
    _last_minute.append(now)


class _RLM:
    def __repr__(self) -> str:
        return f"<rlm ask(prompt) · up to {MAX_PER_EXECUTION} calls per execution, {MAX_PER_MINUTE} per minute>"

    def ask(self, prompt: str, *, timeout: float = 300.0) -> str:
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("rlm.ask(prompt): prompt must be a non-empty str")
        # urllib pulls in ssl and http.client; importing on first use keeps idle kernels small.
        import urllib.error
        import urllib.request

        url = (os.environ.get("KESTREL_BRIDGE_URL") or "").rstrip("/")
        if not url:
            raise RLMError("rlm.ask is unavailable: KESTREL_BRIDGE_URL is not set for this kernel.")
        _charge()
        request = urllib.request.Request(
            f"{url}/internal/rlm",
            data=json.dumps({"prompt": prompt}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Kernel-Token": os.environ.get("KESTREL_KERNEL_TOKEN", "")},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")
            try:
                detail = json.loads(detail).get("error", detail)
            except (ValueError, AttributeError):
                pass
            raise RLMError(f"rlm.ask failed: the bridge answered {error.code}: {detail}") from None
        except urllib.error.URLError as error:
            raise RLMError(f"rlm.ask failed: cannot reach the Kestrel bridge at {url}: {error.reason}") from None
        try:
            text = json.loads(body).get("text")
        except (ValueError, AttributeError):
            text = None
        if not isinstance(text, str):
            raise RLMError(f"rlm.ask failed: the bridge reply had no text: {body[:200]!r}")
        return text


rlm = _RLM()
