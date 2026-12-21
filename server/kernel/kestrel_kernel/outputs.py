"""`outputs`: a read-only mapping over the session's saved tool results (out_<20 hex>.json metadata + .txt payload)."""

from __future__ import annotations

import io
import json
import os
import re
from collections import deque
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any, TextIO

OUTPUT_ID = re.compile(r"out_[0-9a-f]{20}")
HELPERS = "use .head() .tail() .grep() .slice() .chunks() .json_lines() .text"


def _human(size: int) -> str:
    for unit, step in (("GB", 1 << 30), ("MB", 1 << 20), ("KB", 1 << 10)):
        if size >= step:
            return f"{size / step:.1f} {unit}"
    return f"{size} B"


class _Lines:
    """Line helpers shared by an in-memory Text and a file-backed Output; both stream through `_open()`."""

    def _open(self) -> TextIO:
        raise NotImplementedError

    @property
    def text(self) -> str:
        with self._open() as handle:
            return handle.read()

    def lines(self) -> list[str]:
        return self.text.splitlines()

    def head(self, n: int = 20) -> str:
        with self._open() as handle:
            return "".join(line for _, line in zip(range(max(0, n)), handle)).rstrip("\n")

    def tail(self, n: int = 20) -> str:
        if n <= 0:
            return ""
        with self._open() as handle:
            return "".join(deque(handle, maxlen=n)).rstrip("\n")

    def grep(self, pattern: str, *, count_only: bool = True, limit: int = 20) -> int | list[str]:
        """Count matching lines by default, so a broad pattern cannot flood the context; count_only=False lists them."""
        matcher = re.compile(pattern)
        count, matches = 0, []
        with self._open() as handle:
            for line in handle:
                if matcher.search(line):
                    count += 1
                    if not count_only and len(matches) < limit:
                        matches.append(line.rstrip("\n"))
        return count if count_only else matches

    def slice(self, start: int, end: int | None = None) -> Text:
        return Text(self.text[start:end], origin=f"{self._origin()}[{start}:{end}]")

    def chunks(self, size: int = 40_000) -> Iterator[Text]:
        if size < 1:
            raise ValueError("size must be positive")
        with self._open() as handle:
            index = 0
            while chunk := handle.read(size):
                yield Text(chunk, origin=f"{self._origin()}:chunk-{index}")
                index += 1

    def json_lines(self) -> list[Any]:
        rows = []
        with self._open() as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    continue
        return rows

    def _origin(self) -> str:
        raise NotImplementedError


class Text(_Lines):

    def __init__(self, text: str, origin: str = "text") -> None:
        self._text = text
        self.origin = origin

    def _open(self) -> TextIO:
        return io.StringIO(self._text)

    @property
    def text(self) -> str:
        return self._text

    def _origin(self) -> str:
        return self.origin

    def __len__(self) -> int:
        return len(self._text)

    def __str__(self) -> str:
        return self._text

    def __repr__(self) -> str:
        lines = self._text.count("\n") + (1 if self._text and not self._text.endswith("\n") else 0)
        return f"<Text {self.origin} · {lines:,} lines · {_human(len(self._text))} · {HELPERS}>"


class Output(_Lines):

    def __init__(self, path: Path, metadata: dict[str, Any]) -> None:
        self.path = path
        self.metadata = metadata

    def _open(self) -> TextIO:
        return self.path.open(encoding="utf-8", errors="replace")

    def _origin(self) -> str:
        return self.id

    @property
    def id(self) -> str:
        return str(self.metadata.get("id") or self.path.stem)

    @property
    def tool(self) -> str:
        return str(self.metadata.get("tool") or "tool")

    @property
    def input(self) -> Any:
        return self.metadata.get("input")

    @property
    def created_at(self) -> str:
        return str(self.metadata.get("created_at") or "")

    def json(self) -> Any:
        return json.loads(self.text)

    def __len__(self) -> int:
        return self.path.stat().st_size

    def __repr__(self) -> str:
        return f"<Output {self.id} · {self.tool} · {_human(len(self))} · {HELPERS}>"


class Outputs(Mapping[str, Output]):
    def __init__(self, directory: str | Path | None) -> None:
        self.directory = Path(directory) if directory else None

    def _ids(self) -> list[str]:
        if self.directory is None or not self.directory.is_dir():
            return []
        return sorted(p.stem for p in self.directory.glob("out_*.json") if OUTPUT_ID.fullmatch(p.stem))

    def __getitem__(self, key: str) -> Output:
        identifier = str(key)
        if self.directory is None or not OUTPUT_ID.fullmatch(identifier):
            raise KeyError(identifier)
        try:
            metadata = json.loads((self.directory / f"{identifier}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise KeyError(identifier) from error
        payload = self.directory / f"{identifier}.txt"
        if not isinstance(metadata, dict) or not payload.is_file():
            raise KeyError(identifier)
        return Output(payload, metadata)

    def __iter__(self) -> Iterator[str]:
        return iter(self._ids())

    def __len__(self) -> int:
        return len(self._ids())

    def _all(self) -> list[Output]:
        items = []
        for identifier in self._ids():
            try:
                items.append(self[identifier])
            except KeyError:
                continue
        items.sort(key=lambda item: item.created_at, reverse=True)
        return items

    def recent(self, n: int = 20) -> list[Output]:
        return self._all()[: max(0, n)]

    def find(self, *, tool: str | None = None, input_contains: str | None = None) -> list[Output]:
        matches = self._all()
        if tool is not None:
            matches = [item for item in matches if item.tool == tool]
        if input_contains is not None:
            needle = input_contains.casefold()
            matches = [item for item in matches if needle in json.dumps(item.input).casefold()]
        return matches

    def __repr__(self) -> str:
        items = self._all()
        if not items:
            return "<Outputs empty · large tool results are saved here as outputs['out_…']>"
        summary = " | ".join(f"{item.id}: {item.tool} {_human(len(item))}" for item in items[:8])
        more = f" · +{len(items) - 8} older" if len(items) > 8 else ""
        return f"<Outputs {len(items)} entries · {summary}{more}>"


outputs = Outputs((os.environ.get("KESTREL_OUTPUTS_DIR") or "").strip() or None)
