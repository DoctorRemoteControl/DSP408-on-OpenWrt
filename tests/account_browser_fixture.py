"""Loopback HTTPS fixture serving the release files, native CGI and a simulated FIR408."""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import mimetypes
import os
from pathlib import Path
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
from urllib.parse import urlsplit

from run_web_service import PROJECT, cgi_wrapper, console_files
from web_mock import make_server


class Handler(BaseHTTPRequestHandler):
    def cgi_response(self, reply):
        headers, body = reply.split(b"\r\n\r\n", 1)
        fields = dict(line.split(": ", 1) for line in headers.decode().splitlines())
        self.send_response(int(fields.pop("Status", "200 OK").split()[0]))
        for name, value in fields.items():
            self.send_header(name, value)
        return body

    def respond(self):
        path = urlsplit(self.path)
        if path.path.startswith("/cgi-bin/dsp/"):
            size = int(self.headers.get("Content-Length", 0))
            # uhttpd exports selected headers only. Custom X-DSP408-* fields
            # never reach the native CGI on the Archer C50.
            env = {"HTTP_" + key.upper().replace("-", "_"): value for key, value in self.headers.items()
                   if key.lower() in {"host", "origin", "cookie", "x-http-method-override"}}
            env.update(REQUEST_METHOD=self.command, PATH_INFO=path.path.removeprefix("/cgi-bin/dsp"),
                       HTTPS="on", SERVER_PORT=str(self.server.server_port), REMOTE_ADDR=self.client_address[0],
                       QUERY_STRING=path.query, CONTENT_TYPE=self.headers.get("Content-Type", ""),
                       CONTENT_LENGTH=str(size))
            reply = subprocess.run(["sh", self.server.cgi], input=self.rfile.read(size), env=env,
                                   stdout=subprocess.PIPE, timeout=15, check=True).stdout
            body = self.cgi_response(reply)
        else:
            name = "www" + ("/login.html" if path.path == "/" else path.path)
            if self.command != "GET" or name not in self.server.assets:
                return self.send_error(404)
            if self.server.prime_old_panel and self.path == "/devices.html?account=1&lang=en":
                self.server.prime_old_panel = False
                body = b"<!doctype html><title>Previous control panel</title>"
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Cache-Control", "private, max-age=3600")
            elif name.endswith(".html"):
                page = self.server.docroot / Path(name).name
                env = {"DOCUMENT_ROOT": str(self.server.docroot), "REQUEST_METHOD": self.command,
                       "QUERY_STRING": path.query}
                body = self.cgi_response(subprocess.check_output([PROJECT / "dsp408-page", page], env=env))
            else:
                body = self.server.assets[name][0]
                self.send_response(200)
                self.send_header("Content-Type", mimetypes.guess_type(name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = respond
    do_POST = respond

    def log_message(self, *_):
        pass


def serve(*, prime_old_panel=False):
    host = "127.0.0.1"
    with ExitStack() as stack:
        base = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="dsp408-browser-")))
        binary = Path(os.environ.get("DSP408_BROWSER_BINARY", PROJECT / "build/dsp408-info")).resolve(strict=True)
        (base / "dsp408-info").symlink_to(binary)
        for marker in ("standalone-web", "accounts-enabled"):
            (base / marker).touch()
        password_hash = subprocess.check_output(["openssl", "passwd", "-6", "-stdin"],
                                                input="browser-fixture-password", text=True).strip()
        (base / "httpd.auth").write_text(f"/:dsp:{password_hash}\n")
        (base / "httpd.auth").chmod(0o600)
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=localhost", "-keyout", base / "key", "-out", base / "cert"],
                       stderr=subprocess.DEVNULL, check=True)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.load_cert_chain(base / "cert", base / "key")

        dsp = stack.enter_context(make_server(host))
        Thread(target=dsp.serve_forever, daemon=True).start()
        stack.callback(dsp.shutdown)
        dsp_port = dsp.server_address[1]
        broker = stack.enter_context(subprocess.Popen(
            [binary, "--meterd", host, str(dsp_port), base / "dsp.lock", base / "meter.sock"]))
        stack.callback(broker.terminate)

        server = stack.enter_context(ThreadingHTTPServer((host, 0), Handler))
        server.prime_old_panel = prime_old_panel
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.assets = console_files(b"browser fixture", server.server_port)
        server.docroot = base / "www"
        server.docroot.mkdir()
        for name, (body, _) in server.assets.items():
            if name.endswith(".html"):
                (server.docroot / Path(name).name).write_bytes(body)
        server.cgi = base / "cgi"
        server.cgi.write_text(cgi_wrapper(str(base), host, dsp_port, host, 8080, server.server_port))
        Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        print(f"https://{host}:{server.server_port}", flush=True)
        sys.stdin.buffer.read()


if __name__ == "__main__":
    serve(prime_old_panel="--prime-old-panel" in sys.argv[1:])
