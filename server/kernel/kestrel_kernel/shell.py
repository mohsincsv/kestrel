"""Kestrel's per-session Python kernel: JSON lines on stdin (requests) and stdout (frames), diagnostics on stderr."""

from __future__ import annotations

import ast
import builtins
import codecs
import inspect
import io
import json
import linecache
import os
import queue
import signal
import sys
import threading
import time
import traceback

from . import board as board_module
from . import rlm as rlm_module
from .outputs import outputs

INTERRUPT_RETRY = 1.0
INTERRUPT_GRACE = 5.0
STREAM_LIMIT = 4 * 1024 * 1024
DRAIN = b"\x00\x1b[kestrel-drain]\x00"
RESET_EXIT_CODE = 70


class Protocol:
    def __init__(self, fd: int):
        self._fd = fd
        self._lock = threading.Lock()

    def send(self, frame: dict) -> None:
        data = memoryview((json.dumps(frame) + "\n").encode("utf-8"))
        with self._lock:
            try:
                while data:
                    data = data[os.write(self._fd, data):]
            except OSError:
                # The manager closed our stdout: nobody is listening any more.
                os._exit(0)


class Cell:
    def __init__(self, cell_id: str, code: str, timeout: float | None):
        self.id = cell_id
        self.code = code
        self.timeout = timeout
        self.interruption: str | None = None
        self.interrupted_at = 0.0
        self.last_signal = 0.0
        self.in_user_code = False
        self.settled = False
        self.abandoned = False
        self.done = threading.Event()
        self.execution_count: int | None = None
        self.output: list[str] = []
        self.output_bytes = 0
        self.truncated = False


class Kernel:
    def __init__(self, protocol: Protocol, diagnostics_fd: int):
        self.protocol = protocol
        self.diagnostics_fd = diagnostics_fd
        self.lock = threading.RLock()
        self.queue: queue.Queue[Cell] = queue.Queue()
        self.queued: set[str] = set()
        self.cancelled: set[str] = set()
        self.current: Cell | None = None
        self.execution_count = 0
        self.main_thread = threading.get_ident()
        self.loop = None
        self.drained = {1: 0, 2: 0}
        self.drain_cv = threading.Condition()
        self.namespace = {
            "__name__": "__main__",
            "__builtins__": builtins,
            "outputs": outputs,
            "board": board_module.board,
            "rlm": rlm_module.rlm,
        }

    def diagnose(self, message: str) -> None:
        try:
            os.write(self.diagnostics_fd, f"kestrel-kernel: {message}\n".encode("utf-8", "replace"))
        except OSError:
            pass

    # Output capture. fd 1 and 2 are pipes, so print(), C extensions and subprocesses all land here.

    def capture_fds(self) -> None:
        for fd, name in ((1, "stdout"), (2, "stderr")):
            read_end, write_end = os.pipe()
            os.dup2(write_end, fd)
            os.close(write_end)
            threading.Thread(target=self._pump, args=(read_end, fd, name), daemon=True).start()
        sys.stdout = io.TextIOWrapper(os.fdopen(1, "wb", buffering=0, closefd=False), encoding="utf-8",
                                      errors="replace", write_through=True)
        sys.stderr = io.TextIOWrapper(os.fdopen(2, "wb", buffering=0, closefd=False), encoding="utf-8",
                                      errors="replace", write_through=True)

    def _pump(self, read_fd: int, fd: int, name: str) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        pending = b""
        while True:
            try:
                chunk = os.read(read_fd, 65536)
            except OSError:
                return
            if not chunk:
                return
            data = pending + chunk
            while (at := data.find(DRAIN)) >= 0:
                self._stream(name, decoder.decode(data[:at]))
                data = data[at + len(DRAIN):]
                with self.drain_cv:
                    self.drained[fd] += 1
                    self.drain_cv.notify_all()
            keep = _marker_prefix(data)
            pending = data[len(data) - keep:] if keep else b""
            self._stream(name, decoder.decode(data[:len(data) - keep]))

    def _stream(self, name: str, text: str) -> None:
        if not text:
            return
        with self.lock:
            cell = self.current
            if cell is None or cell.abandoned:
                self.diagnose(f"{name} outside a cell: {text[:500]!r}")
                return
            if cell.truncated:
                return
            room = STREAM_LIMIT - cell.output_bytes
            data = text.encode("utf-8")
            if len(data) > room:
                text = data[:room].decode("utf-8", "ignore") + "\n[Output truncated at 4 MiB for this execution.]\n"
                cell.truncated = True
            cell.output.append(text)
            cell.output_bytes += len(data)
            self.protocol.send({"id": cell.id, "type": "stream", "name": name, "text": text})

    def drain(self, timeout: float = 2.0) -> None:
        """Wait until everything written to fd 1 and 2 so far has been streamed."""
        for stream in (sys.stdout, sys.stderr):
            try:
                stream.flush()
            except (OSError, ValueError):
                pass
        with self.drain_cv:
            wanted = {fd: seen + 1 for fd, seen in self.drained.items()}
        for fd in list(wanted):
            try:
                os.write(fd, DRAIN)
            except OSError:
                del wanted[fd]
        deadline = time.monotonic() + timeout
        with self.drain_cv:
            while any(self.drained[fd] < n for fd, n in wanted.items()):
                left = deadline - time.monotonic()
                if left <= 0:
                    return
                self.drain_cv.wait(left)

    # Requests.

    def read_requests(self, fd: int) -> None:
        with os.fdopen(fd, "rb") as stream:
            for line in stream:
                try:
                    request = json.loads(line)
                except ValueError:
                    self.diagnose(f"ignored a malformed request: {line[:200]!r}")
                    continue
                if not isinstance(request, dict):
                    continue
                kind = request.get("type")
                if kind == "interrupt":
                    self.interrupt(str(request.get("id")), "cancelled")
                elif kind == "execute" and isinstance(request.get("id"), str) and isinstance(request.get("code"), str):
                    cell = Cell(request["id"], request["code"], _seconds(request.get("timeout")))
                    with self.lock:
                        self.queued.add(cell.id)
                    self.queue.put(cell)
                else:
                    self.diagnose(f"ignored an invalid request: {json.dumps(request)[:200]}")
        # stdin closed: the manager is gone or disposed us.
        os._exit(0)

    # Interrupts. SIGINT goes to the main thread; the handler raises only inside user code being interrupted.

    def interrupt(self, cell_id: str, reason: str) -> None:
        with self.lock:
            cell = self.current
            if cell is None or cell.id != cell_id:
                if cell_id in self.queued:
                    self.cancelled.add(cell_id)
                return
            if cell.interruption is not None:
                return
            cell.interruption = reason
            cell.interrupted_at = time.monotonic()
        self._signal(cell)
        threading.Thread(target=self._watch, args=(cell,), daemon=True).start()

    def _signal(self, cell: Cell) -> None:
        with self.lock:
            if self.current is not cell or not cell.in_user_code or cell.settled:
                return
            cell.last_signal = time.monotonic()
        signal.pthread_kill(self.main_thread, signal.SIGINT)

    def on_sigint(self, signum, frame) -> None:
        cell = self.current
        if cell is not None and cell.in_user_code and cell.interruption is not None:
            raise KeyboardInterrupt

    def _watch(self, cell: Cell) -> None:
        while not cell.done.wait(0.05):
            now = time.monotonic()
            if now - cell.interrupted_at > INTERRUPT_GRACE:
                with self.lock:
                    if cell.settled:
                        return
                    cell.abandoned = True
                    try:
                        board_module.board.sync()
                    except Exception as exc:
                        self.diagnose(f"board sync before reset failed: {exc!r}")
                    self._report(cell, cell.interruption or "cancelled", None, reset=True,
                                 note="The kernel did not settle within 5 s of the interrupt; its namespace was discarded.")
                    os._exit(RESET_EXIT_CODE)
            if now - cell.last_signal >= INTERRUPT_RETRY:
                self._signal(cell)

    # Execution.

    def serve(self) -> None:
        while True:
            cell = self.queue.get()
            try:
                self.run(cell)
            except KeyboardInterrupt:
                self.diagnose(f"a late interrupt escaped cell {cell.id}")

    def run(self, cell: Cell) -> None:
        with self.lock:
            self.queued.discard(cell.id)
            if cell.id in self.cancelled:
                self.cancelled.discard(cell.id)
                cell.interruption = "cancelled"
            self.current = cell
        self.protocol.send({"id": cell.id, "type": "started"})
        if cell.interruption is not None:
            self._settle(cell, None)
            return
        self.execution_count += 1
        cell.execution_count = self.execution_count
        rlm_module.begin_execution()
        self._sync_board()
        timer = None
        if cell.timeout:
            timer = threading.Timer(cell.timeout, self.interrupt, (cell.id, "timeout"))
            timer.daemon = True
            timer.start()
        failure: BaseException | None = None
        try:
            with self.lock:
                cell.in_user_code = True
            try:
                self._execute(cell.code, f"<cell-{cell.execution_count}>")
            finally:
                with self.lock:
                    cell.in_user_code = False
        except BaseException as exc:
            failure = exc
        finally:
            if timer is not None:
                timer.cancel()
        error = None
        if failure is not None and not (cell.interruption and isinstance(failure, KeyboardInterrupt)):
            error = self._show_error(failure)
        self._sync_board()
        self._settle(cell, error)

    def _sync_board(self) -> None:
        """Before a cell, to see what other kernels of this workspace wrote; after it, to keep in-place edits."""
        try:
            board_module.board.sync()
        except Exception as exc:
            self.diagnose(f"board sync failed: {exc!r}")

    def _execute(self, code: str, filename: str) -> None:
        linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)
        tree = ast.parse(code, filename, "exec")
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not code.rstrip().endswith(";"):
            last = ast.Expression(tree.body.pop().value)
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        self._run(compile(tree, filename, "exec", flags=flags))
        if last is None:
            return
        value = self._run(compile(last, filename, "eval", flags=flags))
        if value is not None:
            self.namespace["_"] = value
            print(repr(value))

    def _run(self, code):
        result = eval(code, self.namespace)
        if code.co_flags & inspect.CO_COROUTINE:
            if self.loop is None:
                import asyncio

                self.loop = asyncio.new_event_loop()
            result = self.loop.run_until_complete(result)
        return result

    def _show_error(self, failure: BaseException) -> dict:
        tb = failure.__traceback__
        while tb is not None and not tb.tb_frame.f_code.co_filename.startswith("<cell-"):
            tb = tb.tb_next
        text = "".join(traceback.format_exception(type(failure), failure, tb))
        sys.stderr.write(text)
        try:
            evalue = str(failure)
        except Exception:
            evalue = "<unprintable exception>"
        return {"ename": type(failure).__name__, "evalue": evalue[:1024], "traceback": text[-8192:]}

    def _settle(self, cell: Cell, error: dict | None) -> None:
        self.drain()
        with self.lock:
            if cell.abandoned:
                return
            cell.settled = True
            status = cell.interruption or ("error" if error else "success")
            self._report(cell, status, error, reset=False)
            self.current = None
        cell.done.set()

    def _report(self, cell: Cell, status: str, error: dict | None, reset: bool, note: str | None = None) -> None:
        text = "".join(cell.output)
        if note:
            text += ("" if not text or text.endswith("\n") else "\n") + note + "\n"
        self.protocol.send({
            "id": cell.id,
            "type": "result",
            "status": status,
            "executionCount": cell.execution_count,
            "error": error,
            "resetRequired": reset,
            "content": [{"type": "text", "text": text}],
        })


def _marker_prefix(data: bytes) -> int:
    for size in range(min(len(DRAIN) - 1, len(data)), 0, -1):
        if data.endswith(DRAIN[:size]):
            return size
    return 0


def _seconds(value) -> float | None:
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return None
    return seconds if seconds > 0 else None


def _no_input(*args, **kwargs):
    raise RuntimeError("input() is not available in the Kestrel kernel: there is no interactive stdin.")


def main() -> int:
    protocol_fd, request_fd, diagnostics_fd = os.dup(1), os.dup(0), os.dup(2)
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)
    os.close(null)
    kernel = Kernel(Protocol(protocol_fd), diagnostics_fd)
    try:
        kernel.capture_fds()
        sys.stdin = io.TextIOWrapper(open(os.devnull, "rb"))
        builtins.input = _no_input
        signal.signal(signal.SIGINT, kernel.on_sigint)
        threading.Thread(target=kernel.read_requests, args=(request_fd,), daemon=True).start()
    except Exception:
        kernel.diagnose(f"failed to start\n{traceback.format_exc()}")
        return 1
    kernel.protocol.send({"type": "ready", "pid": os.getpid()})
    kernel.serve()
    return 0
