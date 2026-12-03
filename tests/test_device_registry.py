"""Exercise the generated OpenWrt CGI and service configuration locally."""

from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import time
import unittest

from run_web_service import cgi_wrapper, console_files, procd_script
from test_info import RUNNER
from web_mock import make_server


DEVICES = [
    {"id": "amp", "label": "Rack amplifier", "transport": "tcp", "address": "192.0.2.10", "port": 9762},
    {"id": "mini", "label": "Mini \u2013 stage", "transport": "usb", "device": "/dev/dsp408/stage"},
]


class DeviceRegistryTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.binary = self.base / "dsp408-info"
        self.binary.write_text('''#!/bin/sh
if [ "$1" = --account-scope ]; then
    case "$HTTP_COOKIE" in
        fixture-amp) printf 'amp\\n' ;;
        fixture-manager) echo @manager ;;
        fixture-admin) printf '*\\n' ;;
        *) exit 1 ;;
    esac
    exit 0
fi
printf 'Status: 200 OK\\r\\n\\r\\n'
printf '%s\\n' "$PATH_INFO" "$@"
''')
        self.binary.chmod(0o700)

    def wrapper(self, devices=DEVICES):
        return cgi_wrapper(str(self.base), "192.0.2.8", 9761, "192.0.2.1", 8080, 8443, devices=devices)

    def request(self, path, *, https=False, method="GET", query="", origin=None, wrapper=None, body="",
                host=None, user="dsp", cookie=""):
        port = 8443 if https else 8080
        server_port = 443 if host in ("dsp.lan", "dsp.lan:443", "192.0.2.1") else port
        env = dict(os.environ, REQUEST_METHOD=method, HTTP_HOST=host or f"192.0.2.1:{port}", PATH_INFO=path,
                   QUERY_STRING=query, HTTPS="on" if https else "off", REMOTE_USER=user if https else "",
                   HTTP_X_HTTP_METHOD_OVERRIDE=method, HTTP_ORIGIN=origin or "",
                   HTTP_COOKIE=cookie, SERVER_PORT=str(server_port),
                   CONTENT_TYPE="application/x-www-form-urlencoded", CONTENT_LENGTH=str(len(body)))
        response = subprocess.check_output(["sh", "-c", wrapper or self.wrapper()], env=env, input=body.encode(), timeout=10)
        header, body = response.split(b"\r\n\r\n", 1)
        return int(header.split()[1]), body

    def test_registry_exposes_only_configured_ids_labels_and_transports(self):
        code, response = self.request("/v1/devices")
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(response), {"devices": [
            {"id": "default", "label": "DSP408", "transport": "tcp"},
            {"id": "amp", "label": "Rack amplifier", "transport": "tcp"},
            {"id": "mini", "label": "Mini \u2013 stage", "transport": "usb"},
        ]})

    def test_each_target_dispatches_to_its_own_transport_lock_and_meter_socket(self):
        _, legacy = self.request("/v1/live-meters")
        _, default = self.request("/v1/devices/default/live-meters")
        self.assertEqual(default, legacy)
        origin = "https://192.0.2.1:8443"
        code, amp = self.request("/v1/devices/amp/gain", https=True, method="POST", origin=origin)
        self.assertEqual(code, 200)
        self.assertEqual(amp.decode().splitlines(), ["/v1/gain", "--cgi", "192.0.2.10", "9762", origin,
                                                        str(self.base / "device-amp.lock"), str(self.base / "device-amp.sock")])
        code, mini = self.request("/v1/devices/mini/live-meters")
        self.assertEqual(code, 200)
        self.assertEqual(mini.decode().splitlines(), ["/v1/live-meters", "--cgi", "--usb-device",
                                                         "/dev/dsp408/stage", "", str(self.base / "device-mini.lock"),
                                                         str(self.base / "device-mini.sock")])

    def test_scoped_paths_reject_unknown_targets_router_operations_and_http_writes(self):
        self.assertEqual(self.request("/v1/devices/other/live-meters")[0], 404)
        self.assertEqual(self.request("/v1/devices/amp/wlan-status", https=True)[0], 404)
        self.assertEqual(self.request("/v1/devices/amp", query="op=status")[0], 400)
        self.assertEqual(self.request("/v1/devices/amp/gain", method="POST")[0], 405)

    def test_standalone_hostname_only_accepts_authenticated_https_when_enabled(self):
        path = "/v1/devices"
        self.assertEqual(self.request(path, https=True, host="dsp.lan")[0], 403)
        (self.base / "standalone-web").touch()
        for host in ("dsp.lan", "dsp.lan:443", "192.0.2.1"):
            self.assertEqual(self.request(path, https=True, host=host)[0], 200, host)
        self.assertEqual(self.request(path, https=True, host="dsp.lan", user="")[0], 403)
        self.assertEqual(self.request(path, https=True, host="outside.invalid")[0], 403)
        self.assertEqual(self.request(path, host="dsp.lan")[0], 403)

    def test_account_mode_requires_https_and_limits_the_registry_to_the_session_device(self):
        (self.base / "standalone-web").touch()
        (self.base / "accounts-enabled").touch()
        path = "/v1/devices"
        self.assertEqual(self.request(path)[0], 403)
        secure = dict(https=True, host="dsp.lan", user="")
        self.assertEqual(self.request(path, **secure)[0], 401)
        self.assertEqual(self.request(path, https=True, host="dsp.lan", user="dsp")[0], 401)
        self.assertEqual(self.request("/v1/account/session", **secure)[0], 200)
        member = dict(**secure, cookie="fixture-amp")
        code, result = self.request(path, **member)
        self.assertEqual(code, 200)
        self.assertEqual([device["id"] for device in json.loads(result)["devices"]], ["amp"])
        self.assertEqual(self.request(path + "/amp/status", **member)[0], 200)
        self.assertEqual(self.request(path + "/mini/status", **member)[0], 403)
        self.assertEqual(self.request("/v1/status", **member)[0], 403)
        self.assertEqual(self.request(path, **secure, cookie="fixture-admin")[0], 200)
        manager = dict(**secure, cookie="fixture-manager")
        status, listing = self.request(path, **manager)
        self.assertEqual(status, 200)
        self.assertEqual([device["id"] for device in json.loads(listing)["devices"]], ["default", "amp", "mini"])
        self.assertEqual(self.request("/v1/wlan-status", **manager)[0], 403)
        self.assertEqual(self.request("/v1/devices/mini/wlan-status", **manager)[0], 404)

        self.assertEqual(self.request(path, https=True, host="dsp.lan:8443")[0], 200)

    def test_duplicate_endpoints_and_ids_are_rejected_before_generating_the_service(self):
        for extra in ({**DEVICES[0], "id": "duplicate"}, {**DEVICES[1], "id": "amp"},
                      {**DEVICES[0], "id": "another", "address": "192.0.2.8", "port": 9761},
                      {**DEVICES[1], "device": "/dev/hidraw0"}):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                self.wrapper([DEVICES[0], extra])

    def test_service_launches_one_meter_instance_per_target(self):
        script = procd_script(str(self.base), "192.0.2.1", 8080, 8443, "192.0.2.8", 9761, devices=DEVICES)
        for name in ("httpd.auth", "server.crt", "server.key"):
            (self.base / name).write_text("fixture")
        credential = ":dsp:$6$fixture$digest"
        (self.base / "httpd.auth").write_text(f"/{credential}\n")
        subprocess.run(["sh", "-n"], input=script, text=True, check=True)
        start = '''
procd_open_instance() { printf '%s\\n' "$1"; }
procd_set_param() { [ "$1" != command ] || printf '%s\\n' "$*"; }
procd_close_instance() { :; }
start_service
'''
        commands = subprocess.check_output(["sh", "-c", script + start], text=True)
        self.assertIn(f"meterd-amp\ncommand {self.binary} --meterd 192.0.2.10 9762 "
                      f"{self.base}/device-amp.lock {self.base}/device-amp.sock --meters-only\n", commands)
        self.assertIn(f"meterd-mini\ncommand {self.binary} --meterd --usb-device /dev/dsp408/stage "
                      f"{self.base}/device-mini.lock {self.base}/device-mini.sock\n", commands)
        self.assertNotIn("standalone\n", commands)
        (self.base / "standalone-web").touch()
        commands = subprocess.check_output(["sh", "-c", script + start], text=True)
        listener = commands.split("standalone\n", 1)[1]
        self.assertIn("-p 192.0.2.1:80 -s 192.0.2.1:443", listener)
        auth = self.base / "standalone-httpd.auth"
        self.assertIn(f"-q -I devices.html -c {auth}", listener)
        self.assertEqual(auth.stat().st_mode & 0o777, 0o600)
        self.assertEqual(auth.read_text().splitlines(), [
            f"{path}{credential}" for path in ("/devices.html", "/index.html", "/live.html",
                                               "/wlan.html", "/initial-status.json", "/cgi-bin")
        ])
        (self.base / "accounts-enabled").touch()
        commands = subprocess.check_output(["sh", "-c", script + start], text=True)
        self.assertNotIn("\nhttp\n", commands)
        self.assertIn("\nhttps\n", commands)
        self.assertIn(f"-q -I login.html -c {auth}", commands)
        self.assertEqual(auth.read_text().splitlines(), [f"/initial-status.json{credential}"])

    def test_packaged_multi_device_page_uses_the_host_adapter(self):
        files = console_files(b"binary", 8443)
        self.assertIn(b'<body data-console-host="true"', files["www/devices.html"][0])
        self.assertRegex(files["www/devices.html"][0], rb'href="\./accounts\.css\?v=[0-9a-f]{12}"')
        self.assertIn("www/console-adapter.js", files)
        self.assertIn(b'<body data-live-console="true"', files["www/index.html"][0])

    def test_account_pages_and_their_dependencies_are_packaged(self):
        files = console_files(b"binary", 8443)
        for name in ("login.html", "accounts.html", "operator.html", "accounts.css", "accounts.js",
                     "account-session.js", "accounts-surfaces.js", "surface-operator.js", "i18n.js", "db-steps.js", "style.css"):
            with self.subTest(asset=name):
                self.assertEqual(files[f"www/{name}"][1], 0o644)

    def test_html_entry_points_always_serve_current_page_without_storage(self):
        files = console_files(b"binary", 8443)
        handler, mode = files["dsp408-page"]
        program = self.base / "dsp408-page"
        program.write_bytes(handler)
        self.assertEqual(mode, 0o755)
        program.chmod(mode)
        args = (str(self.base), "192.0.2.1", 8080, 8443, "192.0.2.8", 9761)
        option = ' -i ".html=$base/dsp408-page"'
        self.assertIn(option, procd_script(*args))
        self.assertNotIn(option, procd_script(*args, page_handler=False))

        root = self.base / "www"
        root.mkdir()
        page = root / "login.html"
        original = b'<!doctype html>\n$(exit 1)\n'
        page.write_bytes(original)

        def request(path, method="GET", path_info="", query=""):
            env = dict(os.environ, DOCUMENT_ROOT=str(root), REQUEST_METHOD=method,
                       PATH_INFO=path_info, QUERY_STRING=query,
                       HTTP_IF_MODIFIED_SINCE="Thu, 31 Dec 2037 23:59:59 GMT")
            data = subprocess.check_output([program, path], env=env)
            headers, body = data.split(b"\r\n\r\n", 1)
            self.assertIn(b"Cache-Control: no-store", headers.split(b"\r\n"))
            return headers, body

        headers, body = request(page)
        self.assertIn(b"Content-Type: text/html; charset=utf-8", headers)
        self.assertEqual(body, original)
        page.write_bytes(b"new")
        self.assertEqual(request(page)[1], b"new")
        self.assertEqual(request(page, "HEAD")[1], b"")
        self.assertIn(b"Status: 405", request(page, "POST")[0])
        alias = root / "private.html"
        alias.symlink_to(program)
        for path in (root / "app.js", root / "missing.html", program, alias):
            self.assertIn(b"Status: 404", request(path)[0])
        self.assertIn(b"Status: 404", request(page, path_info="/extra")[0])
        accounts = root / "accounts.html"
        accounts.write_bytes(files["www/accounts.html"][0])
        version = accounts.read_text().split('name="dsp408-ui-version" content="')[1].split('"')[0]
        page.write_bytes(files["www/login.html"][0])
        for query, target in (("view=menu", f"/accounts.html?v={version}"),
                              ("lang=de&view=menu", f"/accounts.html?lang=de&v={version}"),
                              ("view=menu&lang=en&next=elsewhere", f"/accounts.html?lang=en&v={version}")):
            for method in ("GET", "HEAD"):
                with self.subTest(query=query, method=method):
                    headers, body = request(page, method, query=query)
                    self.assertIn(b"Status: 302", headers)
                    self.assertIn(f"Location: {target}".encode(), headers.split(b"\r\n"))
                    self.assertEqual(body, b"")
        page.write_bytes(b"new")
        for query in ("view=accounts", "preview=menu", "view=menubar"):
            self.assertEqual(request(page, query=query)[1], b"new")
        accounts.write_bytes(b"users")
        self.assertEqual(request(accounts, query="view=menu")[1], b"users")
        self.assertIn(b"Location: /accounts.html\r\n", request(page, query="view=menu")[0])

    def test_real_cgi_writes_and_meter_content_remain_scoped_to_each_broker(self):
        self.binary.unlink()
        self.binary.symlink_to(Path(RUNNER[0]).resolve())
        servers = [make_server("127.0.0.1") for _ in range(2)]
        for server in servers:
            worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            worker.start()
            self.addCleanup(server.server_close)
            self.addCleanup(worker.join)
            self.addCleanup(server.shutdown)
        default, amp = [server.server_address[1] for server in servers]
        for lock, socket, port in (("dsp.lock", "meter.sock", default),
                                   ("device-amp.lock", "device-amp.sock", amp)):
            process = subprocess.Popen([*RUNNER, "--meterd", "127.0.0.1", str(port),
                                        str(self.base / lock), str(self.base / socket)],
                                       stderr=subprocess.PIPE)
            self.addCleanup(process.stderr.close)
            self.addCleanup(process.wait, 5)
            self.addCleanup(process.terminate)
        devices = [{"id": "amp", "label": "Rack amplifier", "transport": "tcp",
                    "address": "127.0.0.1", "port": amp, "broker": True}]
        wrapper = cgi_wrapper(str(self.base), "127.0.0.1", default, "192.0.2.1", 8080, 8443, devices=devices)

        def get(id, endpoint, **kwargs):
            code, response = self.request(f"/v1/devices/{id}/{endpoint}", wrapper=wrapper, **kwargs)
            return code, json.loads(response)

        code, response = self.request("/v1/devices/amp", wrapper=wrapper, https=True)
        self.assertEqual(code, 200)
        self.assertNotIn("wlan-status", json.loads(response)["read"])
        self.assertNotIn("wlan-connect", json.loads(response)["write"])

        deadline = time.monotonic() + 8
        for id in ("default", "amp"):
            while get(id, "cached-status")[1].get("state") != "ready":
                self.assertLess(time.monotonic(), deadline, f"Broker {id} did not synchronize")
                time.sleep(0.02)

        with (self.base / "dsp.lock.manual").open("wb") as busy:
            fcntl.flock(busy, fcntl.LOCK_EX)
            with ThreadPoolExecutor(max_workers=2) as executor:
                blocked = executor.submit(get, "default", "live-meters")
                available = executor.submit(get, "amp", "live-meters")
                self.assertEqual(blocked.result()[0], 503)
                code, sample = available.result()
                self.assertEqual(code, 200)
                self.assertEqual(sample["firmware"], "FIR408 V0113P")

        code, written = get("amp", "gain", https=True, method="POST", origin="https://192.0.2.1:8443",
                            body="channel=Out8&value=-14.1&readback=1")
        self.assertEqual(code, 200, written)
        self.assertEqual(written["readback"]["gain_db"], -14.1)
        original, changed = [get(id, "cached-status")[1]["status"]["channels"][-1]["gain_db"]
                             for id in ("default", "amp")]
        self.assertNotEqual(original, -14.1)
        self.assertEqual(changed, -14.1)


if __name__ == "__main__":
    unittest.main()
