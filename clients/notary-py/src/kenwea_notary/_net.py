"""One bounded HTTP request, standard library only."""

from __future__ import annotations

import http.client
import json
import socket
import threading
import time
import urllib.error
import urllib.request
from contextlib import suppress
from importlib.metadata import PackageNotFoundError, version
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

try:
    VERSION = version("kenwea-notary")
except PackageNotFoundError:  # run from a source checkout
    VERSION = "0+source"

_LOOPBACK = {"127.0.0.1", "::1", "localhost"}


class NetError(Exception):
    """No readable answer: refused, unreachable, too slow, too large, redirected away."""


class TooLarge(NetError):
    """The answer is larger than this tool reads."""


class _SameHost(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        old, new = urlsplit(req.full_url), urlsplit(newurl)
        if req.get_method() != "GET" or new.scheme != "https" or new.netloc != old.netloc:
            raise NetError(f"{old.netloc} redirected to another address, which is not followed")
        following = super().redirect_request(req, fp, code, msg, headers, newurl)
        if following:
            following.call = req.call  # type: ignore[attr-defined]
        return following


class _Call:
    """One request in a thread of its own, so that all of it has one deadline.

    A socket timeout starts again with every byte. A server that sends its
    headers, a chunk size or trailers one byte at a time, or "100 Continue"
    without end, is never silent and never done.
    """

    def __init__(self) -> None:
        self.result: Optional[Tuple[int, bytes]] = None
        self.error: Optional[BaseException] = None
        self.done = threading.Event()
        self.over = False
        self.sockets: List[socket.socket] = []

    def track(self, connection: Any) -> Any:
        connect = connection.connect

        def connect_and_keep() -> None:
            connect()
            self.sockets.append(connection.sock)
            if self.over:
                self.stop()

        connection.connect = connect_and_keep
        return connection

    def run(self, *args: Any) -> None:
        try:
            self.result = _fetch(self, *args)
        except BaseException as e:  # raised again where the caller waits
            self.error = e
        self.done.set()

    def stop(self) -> None:
        """End the thread's reads; it has nobody to answer to any more."""
        self.over = True
        for s in self.sockets:
            with suppress(OSError, ValueError):
                s.shutdown(socket.SHUT_RDWR)


class _Http(urllib.request.HTTPHandler):
    def do_open(self, http_class, req, **more):  # type: ignore[no-untyped-def]
        return super().do_open(lambda *a, **k: req.call.track(http_class(*a, **k)), req, **more)


class _Https(urllib.request.HTTPSHandler):
    def do_open(self, http_class, req, **more):  # type: ignore[no-untyped-def]
        return super().do_open(lambda *a, **k: req.call.track(http_class(*a, **k)), req, **more)


_OPENER = urllib.request.build_opener(_SameHost, _Http, _Https)


def request(url: str, body: Optional[Any] = None, timeout: float = 30, limit: int = 32 * 1024 * 1024, headers: Optional[Dict[str, str]] = None) -> Tuple[int, bytes]:
    """The status and bytes at this address; a POST of JSON when there is a body.

    timeout is for all of it: the name lookup, the connection and the whole answer.
    """
    call = _Call()
    threading.Thread(target=call.run, args=(url, body, timeout, limit, headers), daemon=True).start()
    end = time.monotonic() + timeout
    # In short waits, because a long one cannot be interrupted on Windows.
    while not call.done.wait(min(0.2, max(0.0, end - time.monotonic()))):
        if time.monotonic() >= end:
            call.stop()
            raise NetError(f"{urlsplit(url).netloc} did not finish its answer in {timeout:.0f} seconds")
    if call.error is not None:
        raise call.error
    assert call.result is not None
    return call.result


def _fetch(call: _Call, url: str, body: Optional[Any], timeout: float, limit: int, headers: Optional[Dict[str, str]]) -> Tuple[int, bytes]:
    try:
        parts = urlsplit(url)
        allowed = parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in _LOOPBACK)
        if not allowed or not parts.hostname:
            raise NetError(f"{url} is not an https address")
        sent = {"Accept": "application/json", "User-Agent": f"kenwea-notary-py/{VERSION}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            sent["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=sent)
        req.call = call  # type: ignore[attr-defined]
        try:
            response = _OPENER.open(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            response = e
        with response:
            chunks, size = [], 0
            while True:
                chunk = response.read1(65536) if hasattr(response, "read1") else response.read(65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > limit:
                    raise TooLarge(f"{parts.netloc} sent more than {limit} bytes")
                chunks.append(chunk)
            # read1 does not complain about a body cut short, so compare the length.
            announced = response.headers.get("Content-Length")
            if announced and announced.isdigit() and int(announced) != size:
                raise NetError(f"{parts.netloc} sent {size} of {announced} bytes")
            return response.status, b"".join(chunks)
    except urllib.error.URLError as e:
        raise NetError(f"{urlsplit(url).netloc}: {e.reason}") from None
    except (OSError, http.client.HTTPException, ValueError) as e:
        raise NetError(f"{type(e).__name__}: {e}") from None


def read_json(data: bytes) -> Any:
    """The JSON value in these bytes, or None."""
    try:
        return json.loads(data)
    except (ValueError, RecursionError):
        return None
