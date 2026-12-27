"""Shared contract for model transports. Adapters never own credentials or logs."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import NotRequired, TypedDict

from . import ollama


class Failure(Exception):
    """Only pass display-safe messages here, never upstream response bodies."""

    def __init__(self, message, code="service"):
        super().__init__(message)
        self.code = code


class Usage(TypedDict, total=False):
    prompt_tokens: int | None
    completion_tokens: int | None


class Discovery(TypedDict):
    models: list[str]
    details: NotRequired[list[dict]]


Emit = Callable[[str], None]
# agent, prompt, single data URL (or ""), usage, delta callback, decrypted key
Generate = Callable[[dict, str, str, Usage, Emit | None, str], Awaitable[str]]
Discover = Callable[[dict, str], Awaitable[Discovery]]


@dataclass(frozen=True)
class Adapter:
    label: str
    kinds: tuple[str, ...]
    generate: Generate
    discover: Discover | None = None
    streaming: bool = False
    endpoints: tuple[str, ...] = ()


def protocol_for(agent):
    """Only infer for pre-protocol records. Explicit values always win."""
    if "protocol" in agent:
        return agent["protocol"]
    if agent["kind"] in ("codex", "claude"):
        return "cli"
    return "ollama" if ollama.native(agent) else "openai"
