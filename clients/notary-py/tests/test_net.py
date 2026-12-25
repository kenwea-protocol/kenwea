"""The real request function against a local server."""

import contextlib
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from kenwea_notary import _net


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/away":
            self.send_response(302)
            self.send_header("Location", "https://example.com/")
            self.end_headers()
        elif self.path == "/slow":
            self.send_response(200)
            self.end_headers()
            try:
                for _ in range(20):
                    self.wfile.write(b"x")
                    self.wfile.flush()
                    time.sleep(0.1)
            except ConnectionError:
                pass  # the client gave up, as it should
        else:
            self.send_response(404 if self.path == "/404" else 200)
            self.send_header("Content-Length", "50" if self.path == "/cut" else "5")
            self.end_headers()
            self.wfile.write(b"hello")

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(307)
        self.send_header("Location", "/")
        self.end_headers()

    def log_message(self, *_):
        pass


def raw(first, again):
    """An address whose server sends this, and then this again and again."""
    listener = socket.create_server(("127.0.0.1", 0))

    def serve():
        with listener:
            connection, _ = listener.accept()
        with contextlib.suppress(OSError), connection:
            connection.recv(65536)
            connection.sendall(first)
            while True:
                connection.sendall(again)
                time.sleep(0.02)

    threading.Thread(target=serve, daemon=True).start()
    return f"http://127.0.0.1:{listener.getsockname()[1]}/"


class Request(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.server.daemon_threads = True
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_answers(self):
        self.assertEqual(_net.request(self.base + "/"), (200, b"hello"))
        self.assertEqual(_net.request(self.base + "/404"), (404, b"hello"))

    def test_one_deadline_for_the_whole_answer(self):
        ok = b"HTTP/1.1 200 OK\r\n"
        chunked = ok + b"Transfer-Encoding: chunked\r\n\r\n"
        for name, first, again in (
            ("body", ok + b"\r\n", b"x"),
            ("header", ok + b"X: ", b"a"),
            ("100 Continue", b"", b"HTTP/1.1 100 Continue\r\n\r\n"),
            ("chunk size", chunked, b"0"),
            ("trailers", chunked + b"0\r\n", b"X: y\r\n"),
        ):
            before = threading.active_count()
            start = time.monotonic()
            with self.assertRaisesRegex(_net.NetError, "did not finish its answer in 1 seconds", msg=name):
                _net.request(raw(first, again), timeout=1)
            self.assertLess(time.monotonic() - start, 3, name)
            # The thread that was reading ends too: only the server's may be left.
            time.sleep(0.3)
            self.assertLessEqual(threading.active_count(), before + 1, name)

    def test_what_is_not_an_answer(self):
        with self.assertRaises(_net.TooLarge):
            _net.request(self.base + "/", limit=4)
        for path, options in (("/away", {}), ("/", {"body": {}}), ("/cut", {}), ("/slow", {"timeout": 0.5})):
            with self.assertRaises(_net.NetError, msg=path):
                _net.request(self.base + path, **options)
        for url in ("http://example.com/", "file:///etc/passwd", "ftp://example.com/", "https://", "x", "http://127.0.0.1:1/", "https://[bad/"):
            with self.assertRaises(_net.NetError, msg=url):
                _net.request(url, timeout=5)


if __name__ == "__main__":
    unittest.main()
