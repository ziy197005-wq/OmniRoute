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
Pictures = str | list[str]  # "" or one data URL for legacy calls, list for multiple
MAX_IMAGES = 6
Generate = Callable[[dict, str, Pictures, Usage, Emit | None, str], Awaitable[str]]
Discover = Callable[[dict, str], Awaitable[Discovery]]


@dataclass(frozen=True)
class Adapter:
    label: str
    kinds: tuple[str, ...]
    generate: Generate
    discover: Discover | None = None
    streaming: bool = False
    endpoints: tuple[str, ...] = ()
    max_images: int = 1  # New vision adapters must opt into multiple inputs.


def protocol_for(agent):
    """Only infer for pre-protocol records. Explicit values always win."""
    if "protocol" in agent:
        return agent["protocol"]
    if agent["kind"] in ("codex", "claude"):
        return "cli"
    return "ollama" if ollama.native(agent) else "openai"
