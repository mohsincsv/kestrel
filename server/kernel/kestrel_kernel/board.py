"""`board`: a dict shared by every kernel of a workspace and kept across kernel restarts, in board.json in the kernel state dir.

Several kernels write the same file (the lead's chat, its specialists, its tasks). Each sync is a three-way merge
under a file lock against the file as this kernel last saw it: a key changed here (set, edited in place, deleted)
wins, a key another kernel changed comes in, and a key nobody else touched keeps its object, so references a cell
holds stay live.
"""

from __future__ import annotations

import fcntl
import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any


def _encode(value: Any) -> str | None:
    try:
        return json.dumps(value, sort_keys=True, ensure_ascii=False)
    except (TypeError, ValueError):
        return None


class Board(dict):
    def __init__(self, path: Path | None) -> None:
        super().__init__()
        self._path = path
        # Each key's encoded value as of the last sync with the file; what "changed here" and "changed there" are measured against.
        self._baseline: dict[str, str] = {}
        self.skipped: tuple[str, ...] = ()
        if path is not None:
            items = self._read()
            dict.update(self, items)
            self._baseline = {key: encoded for key, value in items.items() if (encoded := _encode(value)) is not None}

    def _read(self) -> dict[str, Any]:
        try:
            items = json.loads(self._path.read_text(encoding="utf-8")).get("items", {})
        except (OSError, ValueError, AttributeError):
            return {}
        return items if isinstance(items, dict) else {}

    @contextmanager
    def _locked(self) -> Iterator[None]:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with open(self._path.with_name(f".{self._path.name}.lock"), "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def sync(self) -> tuple[str, ...]:
        """Merge with board.json and write it; return the keys skipped because their values are not JSON-serializable."""
        if self._path is None:
            return ()
        with self._locked():
            disk = self._read()
            theirs_all = {key: encoded for key, value in disk.items() if (encoded := _encode(value)) is not None}
            names = {str(key): key for key in dict.keys(self)}
            mine_all: dict[str, str] = {}
            skipped: list[str] = []
            for name, key in names.items():
                encoded = _encode(dict.__getitem__(self, key))
                if encoded is None:
                    skipped.append(name)
                else:
                    mine_all[name] = encoded
            result: dict[str, Any] = {}
            for name in set(self._baseline) | set(mine_all) | set(theirs_all):
                if name in skipped:
                    if name in disk:
                        result[name] = disk[name]
                    continue
                base, mine, theirs = self._baseline.get(name), mine_all.get(name), theirs_all.get(name)
                if mine != base:
                    if mine is not None:
                        result[name] = dict.__getitem__(self, names[name])
                elif theirs != base:
                    if theirs is not None:
                        result[name] = disk[name]
                        dict.__setitem__(self, names.get(name, name), disk[name])
                    elif name in names:
                        dict.__delitem__(self, names[name])
                elif mine is not None:
                    result[name] = dict.__getitem__(self, names[name])
            temporary = self._path.with_name(f".{self._path.name}.{os.getpid()}.tmp")
            temporary.write_text(json.dumps({"version": 1, "items": result}, ensure_ascii=False), encoding="utf-8")
            os.replace(temporary, self._path)
            self._baseline = {name: encoded for name, value in result.items() if (encoded := _encode(value)) is not None}
        self.skipped = tuple(skipped)
        return self.skipped

    def __setitem__(self, key: Any, value: Any) -> None:
        super().__setitem__(key, value)
        self.sync()

    def __delitem__(self, key: Any) -> None:
        super().__delitem__(key)
        self.sync()

    def clear(self) -> None:
        super().clear()
        self.sync()

    def pop(self, key: Any, *default: Any) -> Any:
        value = super().pop(key, *default)
        self.sync()
        return value

    def popitem(self) -> tuple[Any, Any]:
        item = super().popitem()
        self.sync()
        return item

    def setdefault(self, key: Any, default: Any = None) -> Any:
        if key not in self:
            self[key] = default
        return self[key]

    def update(self, *args: Any, **kwargs: Any) -> None:
        super().update(*args, **kwargs)
        self.sync()

    def __repr__(self) -> str:
        if not self:
            return "<Board empty · board['key'] = value keeps it across turns and kernel restarts>"
        entries = " | ".join(f"{key}: {type(value).__name__}" for key, value in list(self.items())[:12])
        more = f" · +{len(self) - 12} more" if len(self) > 12 else ""
        return f"<Board {len(self)} entries · {entries}{more}>"


_state_dir = (os.environ.get("KESTREL_KERNEL_STATE_DIR") or "").strip()
board = Board(Path(_state_dir) / "board.json" if _state_dir else None)
