"""Check cache behavior across independent CGI requests and one DSP session."""

from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
from pathlib import Path
import select
import shlex
import socket
import socketserver
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import urlencode

from api_contract import validate_response
from run_web_service import cgi_wrapper
from test_info import (ACK, BLOCKS, GAIN_REQUEST, METER_REQUEST, METER_RESPONSE, OUT6_LIMITER_REQUEST,
                       RESPONSES, RUNNER, preset_details_ack, fir_meter_response, fir_window_response, preset_flags_response,
                       preset_response, with_checksum)
from web_mock import BLOCK_PREFIX, LIMITER_LOCATIONS, PRESET_NAME, PreviewConnection, PreviewDSP, address


HOST = "127.0.0.1"
ORIGIN = "https://dsp408.lan:8443"
CONFIG_REQUESTS = [bytes([0x27, index]) for index in range(32)]
PRESET_REQUESTS = [bytes([0x29, slot]) for slot in range(19)]
ACTIVE_PRESET_CHECK = [b"\x14", b"\x27\x00", b"\x14"]
DIRECTORY_READ = [b"\x14", b"\x27\x00", *PRESET_REQUESTS, b"\x22", b"\x27\x00", b"\x14"]
STARTUP_REQUESTS = [b"\x10", b"\x13", b"\x2c", b"\x22", b"\x14",
                    *PRESET_REQUESTS,
                    *(b"\x56\x00" + offset.to_bytes(2, "little") for offset in
                      (0, 157, 315, 472, 630, 708, 787, 866, 945, 1024, 1102, 1181))]
STARTUP_COMPLETE = [*STARTUP_REQUESTS, *CONFIG_REQUESTS, b"\x12"]
ADDRESS_ANNOUNCEMENT = bytes.fromhex("10 02 01 00 05 B8 C0 A8 00 A6 10 03 73")
READY_ANNOUNCEMENT = bytes.fromhex("10 02 01 00 01 BE 10 03 BF")


class CacheConnection(PreviewConnection):
    timeout = 15

    def upload_fir(self, body):
        self.server.sessions[-1].append(body)
        return super().upload_fir(body)


class AnnouncingConnection(CacheConnection):
    def handle(self):
        if self.server.connections == 1:
            self.server.sent_before_ready = bool(select.select([self.connection], [], [], 0.12)[0])
            self.wfile.write(ADDRESS_ANNOUNCEMENT + READY_ANNOUNCEMENT)
        super().handle()


class FragmentedAnnouncementConnection(CacheConnection):
    def handle(self):
        if self.server.connections == 1:
            self.wfile.write(ADDRESS_ANNOUNCEMENT + READY_ANNOUNCEMENT[:5])
            if not self.rfile.peek(1):
                return
            self.wfile.write(READY_ANNOUNCEMENT[5:])
        super().handle()


class TracedDSP(PreviewDSP):
    def __init__(self):
        super().__init__((HOST, 0))
        self.RequestHandlerClass = CacheConnection
        self.connections = 0
        self.sessions = []
        self.disconnect_after_request = None
        self.drop_replies = {}
        self.first_connection_replies = {}
        self.preceding_replies = {}
        self.held_request = None
        self.held_reply = None
        self.reply_waiting = threading.Event()

    @property
    def commands(self):
        return [body for session in self.sessions for body in session]

    def get_request(self):
        request = super().get_request()
        self.connection = request[0]
        self.connections += 1
        self.sessions.append([])
        return request

    def release_held_reply(self):
        if self.held_reply is not None:
            connection, response = self.held_reply
            self.held_reply = None
            try:
                connection.sendall(response)
            except OSError:
                pass

    def reply(self, frame):
        body = frame[5:-3]
        self.sessions[-1].append(body)
        remaining = self.drop_replies.get(body, 0)
        if remaining:
            self.drop_replies[body] = remaining - 1
            return b""
        if self.connections == 1 and body in self.first_connection_replies:
            return self.first_connection_replies[body]
        reply = super().reply(frame)
        if body == self.disconnect_after_request:
            # The simulator has already processed the request. Only the reply is lost.
            self.disconnect_after_request = None
            return None
        if reply is None:
            return None
        reply = self.preceding_replies.get(body, b"") + reply
        if body == self.held_request:
            # Keep tracing requests while the test holds this response.
            self.held_request = None
            self.held_reply = (self.connection, reply)
            self.reply_waiting.set()
            return b""
        return reply


FIR_OUTPUT_LINK_READS = [bytes([0x27, (674 + 108 * index) // 50]) for index in range(8)]


class DspCacheTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.lock = str(Path(temp.name) / "dsp.lock")
        self.socket = str(Path(temp.name) / "meter.sock")
        self.dsp = TracedDSP()
        self.addCleanup(self.dsp.server_close)
        self.port = str(self.dsp.server_address[1])
        thread = threading.Thread(target=self.dsp.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(self.dsp.shutdown)
        self.addCleanup(self.dsp.release_held_reply)

    def start_worker(self):
        worker = subprocess.Popen([*RUNNER, "--meterd", HOST, self.port, self.lock, self.socket],
                                  stderr=subprocess.PIPE)

        def stop_worker():
            if worker.poll() is None:
                worker.terminate()
            try:
                worker.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.communicate()

        self.addCleanup(stop_worker)
        return worker

    def call(self, operation, method="GET", *, query="", form=None, text=None, expected=200):
        body = text if text is not None else urlencode(form or {})
        content_type = "text/plain" if text is not None else "application/x-www-form-urlencoded"
        env = dict(os.environ, PATH_INFO=f"/v1/{operation}", REQUEST_METHOD=method, QUERY_STRING=query,
                   HTTP_ORIGIN=ORIGIN,
                   CONTENT_TYPE=content_type, CONTENT_LENGTH=str(len(body)))
        result = subprocess.run([*RUNNER, "--cgi", HOST, self.port, ORIGIN, self.lock, self.socket],
                                input=body, text=True, env=env, capture_output=True, timeout=10, check=True)
        headers, _, output = result.stdout.partition("\n\n")
        self.assertIn(f"Status: {expected} ", headers, result.stdout + result.stderr)
        data = json.loads(output)
        validate_response(method.lower(), operation, expected, data)
        return data

    def ready(self, after="", *, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            snapshot = self.call("cached-status")
            if snapshot["state"] == "ready" and snapshot["recorded_at"] > after:
                return snapshot
            time.sleep(0.05)
        self.fail(f"No fresh DSP snapshot: {snapshot}")

    def test_channel_status_uses_the_verified_snapshot_without_device_reads(self):
        self.start_worker()
        snapshot = self.ready()
        self.assertEqual(self.call("channel-status"), snapshot["status"])
        self.assertEqual(self.dsp.commands[len(STARTUP_COMPLETE):], [])

    def test_account_volume_limits_and_channel_membership_are_enforced_at_the_broker(self):
        runner = self.directory / "dsp408-info"
        runner.write_text("#!/bin/sh\nexec " + shlex.join(RUNNER) + ' "$@"\n')
        runner.chmod(0o700)
        for marker in ("standalone-web", "accounts-enabled"):
            (self.directory / marker).touch()
        password = "synthetic-password-for-broker-test"
        password_hash = subprocess.check_output(["openssl", "passwd", "-6", "-stdin"],
                                                input=password, text=True).strip()
        credentials = self.directory / "httpd.auth"
        credentials.touch(mode=0o600)
        credentials.write_text(f"/:dsp:{password_hash}\n")
        self.start_worker()
        snapshot = self.ready()
        wrapper = cgi_wrapper(str(self.directory), HOST, int(self.port), "192.0.2.1", 8080, 8443)

        def request(path, fields=None, cookie="", *, expect_cookie=False, expected=200):
            body = urlencode(fields or {})
            method = "GET" if fields is None else "POST"
            path, _, query = path.partition("?")
            env = dict(os.environ, PATH_INFO=f"/v1/{path}", REQUEST_METHOD=method, QUERY_STRING=query,
                       HTTPS="on", HTTP_HOST="dsp.lan", HTTP_ORIGIN="https://dsp.lan", REMOTE_USER="",
                       HTTP_X_HTTP_METHOD_OVERRIDE=method, HTTP_COOKIE=cookie,
                       CONTENT_TYPE="application/x-www-form-urlencoded", CONTENT_LENGTH=str(len(body)))
            result = subprocess.run(["sh", "-c", wrapper], input=body, text=True, env=env,
                                    capture_output=True, timeout=10, check=True)
            headers, _, output = result.stdout.partition("\n\n")
            self.assertIn(f"Status: {expected} ", headers, result.stdout + result.stderr)
            if expect_cookie:
                return next(line.removeprefix("Set-Cookie: ").split(";", 1)[0] for line in headers.splitlines()
                            if line.startswith("Set-Cookie: "))
            return json.loads(output)

        def login(user):
            return request("account/login", {"username": user, "password": password}, expect_cookie=True)

        admin = login("admin")
        request("account/areas", dict(action="save", id="stage", name="Stage", device="default",
                                      channels="Out8", min_gain="-30", max_gain="-4.13"), admin)
        for name, role in (("operator", "volume"), ("observer", "read")):
            request("account/users", dict(action="save", username=name, password=password, role=role,
                                          area="stage", enabled="1"), admin)
        reader, operator = login("observer"), login("operator")
        start = "devices/default/"
        for path, key in (("status", None), ("cached-status", "status"), ("live-meters", None)):
            sample = request(start + path, cookie=reader)
            self.assertEqual([channel["id"] for channel in (sample[key] if key else sample)["channels"]], ["Out8"])

        gain = dict(channel="Out8", value="-14.1", settings_version=snapshot["settings_version"], readback="1")
        request(start + "gain", gain, reader, expected=403)
        request(start + "gain", gain | {"channel": "Out1"}, operator, expected=403)
        request(start + "gain", gain | {"value": "0"}, operator, expected=403)
        request(start + "gain", gain | {"value": "-4.14"}, operator, expected=403)
        request(start + "mute", {"channel": "Out8", "value": "on"}, operator, expected=403)
        request(start + "presets-json", cookie=operator, expected=403)
        request("status", cookie=operator, expected=403)
        before = len(self.dsp.commands)
        changed = request(start + "gain", gain, operator)
        self.assertEqual(changed["readback"]["gain_db"], -14.1)
        self.assertEqual(self.dsp.commands[before:], [*FIR_OUTPUT_LINK_READS, GAIN_REQUEST[5:-3], b"\x27\x1c"])

        # A link added at the hardware after the snapshot must block the next write.
        self.dsp.write_record(674 + 108, (0x82).to_bytes(2, "little"))
        self.dsp.write_record(674 + 108 * 7, b"\0\0")
        current = request(start + "cached-status", cookie=operator)
        before = len(self.dsp.commands)
        request(start + "gain", gain | {"value": "-15.1", "settings_version": current["settings_version"]},
                operator, expected=409)
        self.assertEqual(self.dsp.commands[before:], FIR_OUTPUT_LINK_READS)

    def test_surface_account_writes_only_granted_widget_targets_through_live_broker(self):
        runner = self.directory / "dsp408-info"
        runner.write_text("#!/bin/sh\nexec " + shlex.join(RUNNER) + ' "$@"\n')
        runner.chmod(0o700)
        for marker in ("standalone-web", "accounts-enabled"):
            (self.directory / marker).touch()
        password = "synthetic-surface-test-password"
        password_hash = subprocess.check_output(["openssl", "passwd", "-6", "-stdin"],
                                                input=password, text=True).strip()
        credentials = self.directory / "httpd.auth"
        credentials.touch(mode=0o600)
        credentials.write_text(f"/:dsp:{password_hash}\n")
        self.start_worker()
        version = self.ready()["settings_version"]
        wrapper = cgi_wrapper(str(self.directory), HOST, int(self.port), "192.0.2.1", 8080, 8443)

        def request(path, fields=None, cookie="", *, scope=None, widget=None, status=200, login=False):
            payload = urlencode(fields or {})
            method = "GET" if fields is None else "POST"
            path, _, query = path.partition("?")
            env = dict(os.environ, PATH_INFO=f"/v1/{path}", REQUEST_METHOD=method, QUERY_STRING=query,
                       HTTPS="on", HTTP_HOST="dsp.lan", HTTP_ORIGIN="https://dsp.lan", REMOTE_USER="",
                       HTTP_X_HTTP_METHOD_OVERRIDE=method, HTTP_COOKIE=cookie,
                       CONTENT_TYPE="application/x-www-form-urlencoded", CONTENT_LENGTH=str(len(payload)))
            if scope:
                env.update(HTTP_X_DSP408_SURFACE=scope["id"], HTTP_X_DSP408_SURFACE_REVISION=scope["revision"])
            if widget:
                env["HTTP_X_DSP408_SURFACE_WIDGET"] = widget
            result = subprocess.run(["sh", "-c", wrapper], env=env, input=payload, text=True,
                                    capture_output=True, timeout=10, check=True)
            headers, _, body = result.stdout.partition("\n\n")
            self.assertIn(f"Status: {status} ", headers, result.stdout + result.stderr)
            if login:
                return next(line.removeprefix("Set-Cookie: ").split(";", 1)[0] for line in headers.splitlines()
                            if line.startswith("Set-Cookie: "))
            return json.loads(body)

        admin = request("account/login", {"username": "dsp", "password": password}, login=True)
        request("account/users", dict(action="save", username="staff", password=password, role="surface",
                                      area="", enabled="1"), admin)
        for id, channel, rules in (("stage", "Out8", "main,gain,Out8,-25,-7\nother,gain,Out8,-25,-7\nmain,delay,Out8,10,20\nmain,peq-gain-2,Out8,-3,3"),
                                   ("limit", "Out6", "main,limiter,Out6,-40,-10.51")):
            request("account/areas", dict(action="save", id=id, name=id, device="default", channels=channel,
                                          min_gain="-30", max_gain="-5"), admin)
            data = {"version": 1, "id": id, "name": id, "scenes": [],
                    "profile": {"version": 1, "name": id, "nodes": [{"id": "level", "type": "fader", "min": -12,
                                                                     "max": 0, "initial": 0}],
                                "bindings": [{"source": "level", "deviceId": "@selected", "channel": channel,
                                              "parameter": "gain" if id == "stage" else "limiter-threshold"}]},
                    "widgets": [{"id": widget, "type": "fader", "label": widget, "control": "level"}
                                for widget in ("main", "other")]}
            request("account/surfaces", dict(action="save", id=id, area=id, json=json.dumps(data), policy=rules), admin)
            request("account/surface-grants", dict(action="save", username="staff", id=id, widgets="main"), admin)
        staff = request("account/login", {"username": "staff", "password": password}, login=True)
        panels = {item["id"]: item for item in request("account/surfaces", cookie=staff)["surfaces"]}
        self.assertEqual(set(panels), {"stage", "limit"})
        self.assertEqual(panels["stage"]["widgets"], ["main"])
        base = "devices/default/"
        stage, limit = panels["stage"], panels["limit"]
        route = base + "surfaces/stage/" + stage["revision"] + "/"
        request(route + "cached-status", cookie=admin, status=403)
        request(route + "cached-status", cookie=staff, scope=limit, status=403)
        request(base + "surfaces/stage/" + "0" * 64 + "/cached-status", cookie=staff, status=403)
        request(route + "main/cached-status", cookie=staff, status=404)
        request(route + "cached-status", status=401)
        path_read = request(route + "cached-status", cookie=staff)
        self.assertEqual([row["id"] for row in path_read["status"]["channels"]], ["Out8"])
        request(base + "cached-status", cookie=staff, status=403)
        cached = request(base + "cached-status", cookie=staff, scope=stage)
        self.assertEqual([row["id"] for row in cached["status"]["channels"]], ["Out8"])
        linked = request(base + "links-json", cookie=staff, scope=stage)
        self.assertEqual((linked["settings_version"], [row["channel"] for row in linked["outputs"]]), (version, ["Out8"]))
        request(base + "peq-json", cookie=staff, scope=stage, status=403)
        request(base + "cached-status", cookie=staff, scope=stage | {"revision": "obsolete"}, status=403)
        gain = dict(channel="Out8", value="-14.1", settings_version=version, fader_guard="1")
        before = len(self.dsp.commands)
        request(route + "gain", gain, staff, status=404)
        request(route + "other/gain", gain, staff, status=403)
        request(route + "main/gain", gain | {"channel": "Out7"}, staff, status=403)
        request(route + "main/gain", gain | {"value": "-6"}, staff, status=403)
        request(base + "gain", gain, staff, scope=stage, widget="other", status=403)
        request(base + "gain", gain | {"value": "-6"}, staff, scope=stage, widget="main", status=403)
        request(base + "gain", gain, staff, scope=limit, widget="main", status=403)
        request(base + "gain", gain | {"fader_guard": "0"}, staff, scope=stage, widget="main", status=403)
        self.assertEqual(self.dsp.commands[before:], [])
        verified = request(route + "main/gain", gain, staff)
        self.assertEqual(verified["readback"]["gain_db"], -14.1)

        limits = request(base + "limiters-json", cookie=staff, scope=limit)
        self.assertEqual([row["channel"] for row in limits["outputs"]], ["Out6"])
        row = limits["outputs"][0]
        limiter = dict(channel="Out6", value="-10.51", settings_version=limits["settings_version"], fader_guard="1",
                       arg1=row["ratio"], arg2=row["attack_ms"], arg3=row["release_ms"], arg4=row["knee_db"])
        request(base + "limiter", limiter, staff, scope=limit, widget="main", status=403)
        request(base + "limiter", limiter | {"value": "-11"}, staff, scope=limit, widget="main")
        state = request(base + "limiters-json", cookie=staff, scope=limit)
        self.assertEqual(state["outputs"][0]["threshold_db"], -11)
        version = state["settings_version"]
        delay = dict(channel="Out8", value="12", settings_version=version, fader_guard="1", fader_target="delay")
        request(base + "delay", delay | {"value": "9.999"}, staff, scope=stage, widget="main", status=403)
        request(base + "delay", delay | {"channel": "Out7"}, staff, scope=stage, widget="main", status=403)
        self.assertEqual(request(base + "delay", delay, staff, scope=stage, widget="main")["readback"]["delay_ms"], 12)
        request(base + "peq-json?channel=Out7", cookie=staff, scope=stage, status=403)
        peq = request(base + "peq-json?channel=Out8", cookie=staff, scope=stage)
        band = peq["bands"][1]
        form = dict(channel="Out8", value="2", arg1=band["frequency_hz"], arg2=band["q"], arg3="-2",
                    arg4=band["type"], arg5="on" if band["bypass"] else "off", fader_guard="1",
                    fader_target="peq-gain-2", settings_version=peq["settings_version"])
        request(base + "peq", form | {"arg3": "-3.1"}, staff, scope=stage, widget="main", status=403)
        request(base + "peq", form | {"value": "1"}, staff, scope=stage, widget="main", status=403)
        request(base + "peq", form | {"fader_target": "peq-type-2"}, staff, scope=stage, widget="main", status=403)
        request(base + "peq", form | {"arg5": "off" if band["bypass"] else "on"}, staff, scope=stage,
                widget="main", status=409)
        peq = request(base + "peq-json?channel=Out8", cookie=staff, scope=stage)
        request(base + "peq", form | {"settings_version": peq["settings_version"]}, staff, scope=stage, widget="main")
        self.assertEqual(request(base + "peq-json?channel=Out8", cookie=staff, scope=stage)["bands"][1],
                         band | {"gain_db": -2})
        request("account/surface-grants", dict(action="delete", username="staff", id="stage"), admin)
        request(base + "cached-status", cookie=staff, scope=stage, status=403)
        self.assertEqual([item["id"] for item in request("account/surfaces", cookie=staff)["surfaces"]], ["limit"])

        direct = dict(action="save", username="staff", role="surface",
                      functions="default|gain|Out8|-20|-5\ndefault|matrix-gain-InA|Out6|-40|0\n"
                                "default|mute|InA,InB,InC,InD,Out1,Out2,Out3,Out4,Out5,Out6,Out7,Out8|0|1")
        revision = request("account/users", direct, admin)["recipient_revision"]
        request("account/session", cookie=staff, status=401)
        staff = request("account/login", {"username": "staff", "password": password}, login=True)
        scope = {"id": "@function-0", "revision": revision}
        matrix_scope = scope | {"id": "@function-1"}
        mapped = request(base + "cached-status", cookie=staff, scope=matrix_scope)
        self.assertEqual([row["id"] for row in mapped["status"]["channels"]], ["InA", "Out6"])
        snapshot = request(base + "cached-status", cookie=staff, scope=scope)
        self.assertEqual([row["id"] for row in snapshot["status"]["channels"]], ["Out8"])
        for op in ("peq-json?channel=Out8", "limiters-json", "matrix-json", "gates-json", "input-compressors-json"):
            request(base + op, cookie=staff, scope=scope, status=403)
        self.assertEqual([row["channel"] for row in request(base + "links-json", cookie=staff, scope=scope)["outputs"]],
                         ["Out8"])
        self.assertEqual([row["channel"] for row in request(base + "matrix-json", cookie=staff, scope=matrix_scope)["outputs"]],
                         ["Out6"])
        request(base + "peq-json?channel=InA", cookie=staff, scope=matrix_scope, status=403)
        all_channels = request(base + "cached-status", cookie=staff, scope=scope | {"id": "@function-2"})["status"]
        self.assertEqual(len(all_channels["channels"]), 12)
        self.assertEqual(set(all_channels), {"firmware", "channels"})
        allowed = gain | {"settings_version": snapshot["settings_version"], "value": "-12"}
        before = len(self.dsp.commands)
        for id in ("@function-3", "@function-00", "@function-x"):
            request(base + "cached-status", cookie=staff, scope=scope | {"id": id}, status=403)
        request(base + "gain", allowed, staff, scope=scope, widget="out7", status=403)
        request(base + "gain", allowed | {"value": "-4.9"}, staff, scope=scope, widget="out8", status=403)
        request(base + "gain", allowed | {"channel": "InA"}, staff, scope=matrix_scope, widget="ina", status=403)
        request(base + "mute", allowed | {"value": "on"}, staff, scope=scope, widget="out8", status=403)
        self.assertEqual(self.dsp.commands[before:], [])
        self.assertEqual(request(base + "gain", allowed, staff, scope=scope, widget="out8")["readback"]["gain_db"], -12)
        request("account/users", direct | {"functions": "", "recipient_revision": revision}, admin)
        request(base + "cached-status", cookie=staff, scope=scope, status=401)
        staff = request("account/login", {"username": "staff", "password": password}, login=True)
        request(base + "cached-status", cookie=staff, scope=scope, status=403)

    def dspctl(self, *args, input=None):
        launcher = Path(__file__).resolve().parents[1] / "dspctl"
        # Run the installed shell entry point with the same binary and paths as CGI.
        command = self.directory / "dspctl"
        if not command.exists():
            command.write_bytes(launcher.read_bytes())
            command.chmod(0o700)
            runner = self.directory / "dsp408-info"
            runner.write_text("#!/bin/sh\nexec " + shlex.join(RUNNER) + ' "$@"\n')
            runner.chmod(0o700)
        env = dict(os.environ, DSP408_LOCK_FILE=self.lock, DSP408_METER_SOCKET=self.socket)
        return subprocess.run([str(command), *args], text=True, input=input,
                              env=env, capture_output=True, timeout=10)

    def test_dspctl_uses_the_broker_and_publishes_verified_ssh_writes(self):
        self.start_worker()
        initial = self.ready()
        result = self.dspctl("status")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), initial["status"])
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE])

        result = self.dspctl("gain", "Out8", "-14.12")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["readback"]["gain_db"], -14.1)
        self.assertEqual(self.call("channel-status")["channels"][-1]["gain_db"], -14.1)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, GAIN_REQUEST[5:-3], b"\x27\x1c"]])

    def test_dspctl_reports_failure_when_broker_is_unavailable(self):
        result = self.dspctl("mute", "Out8", "on")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(result.stdout)
        self.assertIn("DSP service", result.stderr)
        self.assertEqual(self.dsp.connections, 0)

    def test_dspctl_status_requires_a_snapshot_even_with_an_open_dsp_session(self):
        self.start_worker()
        self.ready()
        Path(self.socket + ".state").unlink()

        result = self.dspctl("status")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertFalse(result.stdout)
        self.assertIn("DSP status is unavailable", result.stderr)
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE])

    def test_dspctl_keeps_names_and_fir_files_intact(self):
        self.start_worker()
        self.ready()

        name = "SUB A+B"
        result = self.dspctl("name", "Out3", name)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["readback"]["name"], name)

        before = self.dsp.commands
        result = self.dspctl("fir-upload", "InA", "Test FIR", "-", input="0.25\n")
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertEqual(self.dsp.commands, before)

        result = self.dspctl("fir-upload", "InA", "Test FIR", "-", input="0.25\n" + "0\n" * 511)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"ok": True})
        self.assertEqual(self.call("fir-file-name", query="channel=InA")["name"], "Test FIR")
        self.assertEqual(self.dsp.fir_coefficients[0], bytes.fromhex("00 00 80 3E") + bytes(511 * 4))
        self.assertEqual(self.dsp.connections, 1)

    def test_status_uses_confirmed_settings_and_queries_only_meters(self):
        self.start_worker()
        self.ready()
        self.call("gain", "POST", form={"channel": "Out8", "value": -14.1, "readback": "1"})
        snapshot = self.call("cached-status")["status"]
        before = len(self.dsp.commands)

        status = self.call("status")
        self.assertEqual(self.dsp.commands[before:], [b"\x40"])
        self.assertEqual(status["firmware"], snapshot["firmware"])
        self.assertEqual(status["preset_name"], snapshot["preset_name"])
        self.assertEqual(status["channels"][-1]["gain_db"], -14.1)
        for actual, expected in zip(status["channels"], snapshot["channels"], strict=True):
            self.assertEqual({key: actual[key] for key in expected}, expected)
            self.assertIn("level_db", actual)
            self.assertIn("limiter_active", actual)

    def test_fir408_live_meters_hide_sticky_limiter_bits_when_controls_disable_them(self):
        # The camera saw only Out4 LIMIT. Meter byte 41 also retained the Out3 bit
        # after Out3's threshold returned to +20 dB.
        meters = fir_meter_response("00 00 00 " * 8, 0x0E)
        self.dsp.first_connection_replies[b"\x40"] = meters
        for index, ratio, threshold in ((1, 0, 40), (2, 15, 220), (3, 15, 40)):
            start = address(LIMITER_LOCATIONS[index])
            self.dsp.write_record(start, ratio.to_bytes(2, "little"))
            self.dsp.write_record(start + 8, threshold.to_bytes(2, "little"))
        self.start_worker()
        self.ready()

        for operation in ("live-meters", "status"):
            readings = self.call(operation)["channels"]
            self.assertEqual([row["id"] for row in readings if row["limiter_active"] is True], ["Out4"])
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x40"]])

        result = self.dspctl("limiter", "Out4", "20", "15", "50", "500", "0")
        self.assertEqual(result.returncode, 0, result.stderr)
        reply = self.dspctl("meters")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertFalse(any(row["limiter_active"] is True for row in json.loads(reply.stdout)["channels"]))

    def test_status_and_live_meters_share_one_level_sample(self):
        self.dsp.first_connection_replies[b"\x40"] = fir_meter_response("00 00 00 " * 7 + "BC 3F 92", 0x01)
        self.start_worker()
        self.ready()
        meters = self.call("live-meters")
        status = self.call("status")
        self.assertIs(meters["channels"][4]["clip"], False)
        self.assertIs(meters["channels"][4]["limiter_active"], True)
        self.assertIs(meters["channels"][11]["clip"], True)
        self.assertIs(meters["channels"][11]["limiter_active"], False)
        for reading, channel in zip(meters["channels"], status["channels"], strict=True):
            self.assertEqual({key: channel[key] for key in reading}, reading)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x40"]])

        result = self.dspctl("meters")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), meters)

    def test_legacy_cache_versions_keep_channel_settings_and_refresh_missing_preset_metadata(self):
        self.dsp.active_slot = 7
        self.dsp.first_connection_replies[b"\x22"] = preset_flags_response(bytes(18) + b"\xff")
        self.start_worker()
        initial = self.ready()
        cache = Path(self.socket + ".state")
        config = b"".join(self.dsp.blocks[index][BLOCK_PREFIX:-2] for index in range(32))
        old_version = initial["settings_version"]
        timestamp = int(old_version).to_bytes(8, "little")
        # Version 1 stored only the configuration. Version 2 added the known-name mask and 19 names.
        old_directory = ((1 << 19) - 1).to_bytes(4, "little") + b"Old slot name " * 19
        for version, directory_bytes in ((1, b""), (2, old_directory)):
            with self.subTest(version=version):
                data = b"FIR408" + bytes([version, 0, 1]) + timestamp + config + directory_bytes
                checksum = 2166136261
                for byte in data:
                    checksum = ((checksum ^ byte) * 16777619) & 0xffffffff
                cache.write_bytes(data + checksum.to_bytes(4, "little"))
                before = self.dsp.commands
                self.assertEqual(self.call("cached-status"), initial)
                self.assertEqual(self.dsp.commands, before)

                directory = self.call("presets-json")
                self.assertEqual(directory["active_slot"], "U07")
                self.assertEqual([row["slot"] for row in directory["slots"] if row["available"]], ["U19"])
                self.assertEqual(directory["slots"][-1]["name"], "Test Preset 19")
                self.assertEqual(self.call("presets-json"), directory)
                self.call("preset-recall", "POST", expected=409, form={
                    "value": "U19", "settings_version": old_version,
                })
                self.assertEqual(self.dsp.commands[len(before):], DIRECTORY_READ)

    def check_external_recall_before_directory_read(self, same_name):
        # A missing name or active slot makes the first directory request read from the DSP.
        missed = b"\x29\x07" if same_name else b"\x14"
        self.dsp.drop_replies[missed] = 2
        self.start_worker()
        initial = self.ready()
        before = self.dsp.commands
        preset = self.dsp.presets[2]
        if same_name:
            preset[0][PRESET_NAME] = self.dsp.blocks[0][PRESET_NAME]
        preset[0x1c][BLOCK_PREFIX + 24:BLOCK_PREFIX + 26] = bytes.fromhex("8b 00")
        self.dsp.blocks = {index: frame.copy() for index, frame in preset.items()}
        self.dsp.active_slot = 2

        self.call("presets-json", expected=502)
        recovered = self.ready(after=initial["recorded_at"])
        self.assertEqual(self.call("presets-json")["active_slot"], "U02")
        self.assertEqual(recovered["status"]["channels"][-1]["gain_db"], -14.1)
        self.assertEqual(self.dsp.sessions, [[*before, *DIRECTORY_READ], STARTUP_COMPLETE])

    def test_directory_read_refuses_an_external_recall_with_the_same_name_and_a_different_slot(self):
        self.check_external_recall_before_directory_read(same_name=True)

    def test_directory_read_refuses_a_changed_active_name_when_the_old_slot_is_unknown(self):
        self.check_external_recall_before_directory_read(same_name=False)

    def test_start_write_recall_and_refresh_reuse_one_connection(self):
        self.assertEqual(self.call("cached-status"), {"state": "syncing", "recorded_at": None, "status": None})
        self.assertEqual(self.dsp.connections, 0)
        self.start_worker()
        initial = self.ready()
        self.assertEqual(len(initial["status"]["channels"]), 12)
        self.assertNotIn("level_db", initial["status"]["channels"][0])
        self.assertEqual(self.call("cached-status"), initial)
        self.call("matrix-json")
        self.call("gates-json")
        self.call("input-compressors-json")
        self.call("limiters-json")
        self.call("crossovers-json")
        self.call("peq-json", query="channel=Out8")
        self.call("fir-mode-json", query="channel=Out8")
        self.call("fir-file-name", query="channel=Out8")
        self.call("channels")
        self.call("names")
        self.call("fir")
        directory = self.call("presets-json")
        self.assertEqual(directory["active_name"], initial["status"]["preset_name"])
        self.assertEqual(directory["active_slot"], "F00")
        self.assertEqual(directory["slots"], [
            {"slot": f"U{slot:02d}", "name": f"Test Preset {slot:02d}", "available": True} for slot in range(1, 20)
        ])
        self.assertEqual(self.call("presets")["text"].splitlines(), [
            "DSP: FIR408 V0113P", f"Active preset name: {directory['active_name']}",
            *(f"U{slot:02d} Test Preset {slot:02d}" for slot in range(1, 20)),
        ])
        self.assertEqual(self.call("presets-json"), directory)
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)

        result = self.call("gain", "POST", form={"channel": "Out8", "value": -14.12, "readback": "1"})
        changed = self.call("cached-status")
        self.assertGreater(changed["recorded_at"], initial["recorded_at"])
        self.assertEqual(result["readback"]["gain_db"], -14.1)
        self.assertEqual(changed["status"]["channels"][-1]["gain_db"], -14.1)
        after_startup = len(STARTUP_COMPLETE)
        self.assertEqual(self.dsp.commands[after_startup:], [GAIN_REQUEST[5:-3], b"\x27\x1c"])

        self.call("preset-recall", "POST", form={"value": "U02"})
        preset = self.call("cached-status")
        self.assertGreater(preset["recorded_at"], changed["recorded_at"])
        self.assertEqual(preset["status"]["preset_name"], "Test Preset 02")
        recall_commands = [b"\x29\x01", b"\x22", b"\x20\x02", b"\x14", *CONFIG_REQUESTS, b"\x27\x00", b"\x14"]
        self.assertEqual(self.dsp.commands[after_startup + 2:], recall_commands)

        self.dsp.presets[19][0][PRESET_NAME] = b"Updated preset"
        self.call("refresh-status", expected=202)
        refreshed = self.ready(after=preset["recorded_at"])
        self.assertEqual(refreshed["status"], preset["status"])
        self.assertEqual(self.dsp.commands[-32:], CONFIG_REQUESTS)
        self.assertEqual(len(self.dsp.commands), after_startup + 2 + len(recall_commands) + len(CONFIG_REQUESTS))
        config_refresh = self.dsp.commands
        updated_directory = self.call("presets-json")
        self.assertEqual(updated_directory["active_name"], "Test Preset 02")
        self.assertEqual(updated_directory["active_slot"], "U02")
        self.assertEqual(updated_directory["slots"], [*directory["slots"][:-1],
                                                     {"slot": "U19", "name": "Updated preset", "available": True}])
        self.assertEqual(self.call("presets-json"), updated_directory)
        self.assertEqual(self.dsp.sessions, [[*config_refresh, *DIRECTORY_READ]])

    def test_dynamics_writes_with_a_settings_version_reject_a_stale_preset(self):
        preset = self.dsp.presets[2]
        preset[0x17][BLOCK_PREFIX + 48:BLOCK_PREFIX + 50] = bytes.fromhex("07 00")
        preset[0x18][BLOCK_PREFIX + 4:BLOCK_PREFIX + 6] = bytes.fromhex("03 00")
        self.start_worker()
        self.ready()
        before = self.call("limiters-json")
        old_version = before["settings_version"]
        self.assertEqual(before["outputs"][5]["ratio"], 15)

        self.call("preset-recall", "POST", form={"value": "U02"})
        after_recall = self.dsp.commands
        current = self.call("limiters-json")
        self.assertEqual(current["outputs"][5]["ratio"], 7)
        self.assertEqual(current["outputs"][5]["knee_db"], 3)
        self.assertNotEqual(current["settings_version"], old_version)
        stale = {"channel": "Out6", "value": -5, "arg1": 15, "arg2": 1, "arg3": 1000, "arg4": 0,
                 "settings_version": old_version}
        self.call("limiter", "POST", form=stale, expected=409)
        self.assertEqual(self.dsp.commands, after_recall)

        current_values = {**stale, "arg1": 7, "arg4": 3, "settings_version": current["settings_version"]}
        self.call("limiter", "POST", form=current_values)
        self.assertEqual(self.dsp.commands[len(after_recall):],
                         [bytes.fromhex("3F 09 07 00 00 00 E7 03 03 00 AA 00"), b"\x27\x17", b"\x27\x18"])

    def test_versioned_peq_write_rejects_a_draft_from_before_preset_recall(self):
        preset_band = self.dsp.presets[2][0x01]
        preset_band[BLOCK_PREFIX + 30:BLOCK_PREFIX + 32] = bytes.fromhex("8C 00")
        preset_band[BLOCK_PREFIX + 34] = 21
        self.start_worker()
        self.ready()

        before = self.call("peq-json", query="channel=InA")
        self.assertRegex(before.get("settings_version", ""), r"^[1-9][0-9]*$")
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)
        band = before["bands"][0]
        draft = {"channel": "InA", "value": 1, "arg1": band["frequency_hz"], "arg2": band["q"],
                 "arg3": -2, "arg4": band["type"], "arg5": "on" if band["bypass"] else "off",
                 "settings_version": before["settings_version"]}

        self.call("preset-recall", "POST", form={"value": "U02"})
        after_recall = self.dsp.commands
        current = self.call("peq-json", query="channel=InA")
        self.assertNotEqual(current["settings_version"], before["settings_version"])
        self.assertEqual(current["bands"][0]["gain_db"], 2)
        self.assertEqual(current["bands"][0]["q"], 1.3)
        self.call("peq", "POST", form=draft, expected=409)
        self.assertEqual(self.dsp.commands, after_recall)

        reviewed = {**draft, "arg2": current["bands"][0]["q"], "settings_version": current["settings_version"]}
        self.call("peq", "POST", form=reviewed)
        updated = self.call("peq-json", query="channel=InA")
        self.assertEqual(updated["bands"][0], {**current["bands"][0], "gain_db": -2})
        self.assertNotEqual(updated["settings_version"], current["settings_version"])
        self.assertEqual(self.dsp.connections, 1)

    def test_reviewed_peq_detects_front_panel_change_and_refreshes_the_band(self):
        self.start_worker()
        self.ready()
        snapshot = self.call("peq-json", query="channel=InA")
        form = {"channel": "InA", "value": 1, "arg1": 1000, "arg2": 3, "arg3": -2,
                "arg4": "peak", "arg5": "on", "settings_version": snapshot["settings_version"]}
        self.dsp.write_record(84, bytes([21]))
        start = len(self.dsp.commands)
        self.call("peq", "POST", form=form, expected=409)
        self.assertTrue(all(cmd[0] == 0x27 for cmd in self.dsp.commands[start:]))
        current = self.call("peq-json", query="channel=InA")
        self.assertNotEqual(current["settings_version"], snapshot["settings_version"])
        self.assertEqual(current["bands"][0]["q"], 1.3)
        self.assertEqual(self.dsp.connections, 1)

    def test_versioned_crossover_write_preserves_the_mode_from_a_newer_preset(self):
        preset_filter_block = self.dsp.presets[2][0x0B]
        preset_filter_block[BLOCK_PREFIX + 42:BLOCK_PREFIX + 44] = bytes.fromhex("08 09")
        self.start_worker()
        self.ready()

        before = self.call("crossovers-json")
        self.assertRegex(before.get("settings_version", ""), r"^[1-9][0-9]*$")
        self.assertEqual(before["outputs"][0]["hp"]["mode"], "bw48")
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)
        draft = {"channel": "Out1", "value": "hp", "arg1": 1000, "arg2": "bw48",
                 "settings_version": before["settings_version"]}

        self.call("preset-recall", "POST", form={"value": "U02"})
        after_recall = self.dsp.commands
        current = self.call("crossovers-json")
        self.assertNotEqual(current["settings_version"], before["settings_version"])
        self.assertEqual(current["outputs"][0]["hp"]["mode"], "bw24")
        self.call("crossover", "POST", form=draft, expected=409)
        self.assertEqual(self.dsp.commands, after_recall)

        reviewed = {**draft, "arg2": "bw24", "settings_version": current["settings_version"]}
        self.call("crossover", "POST", form=reviewed)
        updated = self.call("crossovers-json")
        self.assertEqual(updated["outputs"][0]["hp"], {"frequency_hz": 1000, "mode": "bw24"})
        self.assertEqual(updated["outputs"][0]["lp"], current["outputs"][0]["lp"])
        self.assertNotEqual(updated["settings_version"], current["settings_version"])
        self.assertEqual(self.dsp.connections, 1)

    def test_linked_crossover_snapshot_blocks_owner_and_follower_before_writing(self):
        for index, mask in ((1, 0x82), (7, 0)):
            self.dsp.write_record(674 + 108 * index, mask.to_bytes(2, "little"))
        self.start_worker()
        self.ready()
        snapshot = self.call("crossovers-json")
        links = self.call("links-json")
        self.assertEqual((links["outputs"], links["settings_version"]), (snapshot["output_links"], snapshot["settings_version"]))
        self.assertEqual([row["state"] for row in links["inputs"]], ["independent"] * 4)
        self.assertEqual([row["channel"] for row in snapshot["output_links"]], [f"Out{i}" for i in range(1, 9)])
        for index in (1, 7):
            row = snapshot["output_links"][index]
            self.assertEqual((row["state"], row["owner"], row["members"]), ("linked", "Out2", ["Out2", "Out8"]))
            self.call("crossover", "POST", form={"channel": row["channel"], "value": "hp", "arg1": "1000",
                      "arg2": "lr24", "settings_version": snapshot["settings_version"]}, expected=409)
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)

    def test_crossover_rechecks_live_membership_and_publishes_new_links_on_conflict(self):
        self.start_worker()
        self.ready()
        state = self.call("crossovers-json")
        self.assertEqual(state["output_links"][1]["state"], "independent")
        for index, mask in ((1, 0x82), (7, 0)):
            self.dsp.write_record(674 + 108 * index, mask.to_bytes(2, "little"))
        before = len(self.dsp.commands)
        self.call("crossover", "POST", form={"channel": "Out2", "value": "hp", "arg1": "1000", "arg2": "lr24",
                  "settings_version": state["settings_version"]}, expected=409)
        self.assertEqual(self.dsp.commands[before:], FIR_OUTPUT_LINK_READS)
        refreshed = self.call("crossovers-json")
        self.assertEqual(refreshed["output_links"][7]["owner"], "Out2")
        self.assertNotEqual(refreshed["settings_version"], state["settings_version"])

    def test_fir_generator_returns_versioned_settings_and_rejects_stale_edits(self):
        self.start_worker()
        self.ready()
        before = self.call("fir-json")
        self.assertEqual([row["channel"] for row in before["outputs"]], [f"Out{i}" for i in range(1, 9)])
        form = {"channel": "Out2", "value": "bandpass", "arg1": "hamming", "arg2": "250", "arg3": "2000",
                "arg4": "512", "settings_version": before["settings_version"]}
        self.call("fir-generator", "POST", form=form)
        after = self.call("fir-json")
        self.assertNotEqual(before["settings_version"], after["settings_version"])
        self.assertEqual(after["outputs"][1], {"channel": "Out2", "type": "bandpass", "window_raw": 3,
                          "window": "hamming", "hp_hz": 250, "lp_hz": 2000, "taps": 512})
        self.call("fir-generator", "POST", form=form, expected=409)
        self.call("fir-generator", "POST", form=form | {"channel": "Out3"}, expected=400)

    def test_crossover_writes_confirm_both_passes_and_match_editor_codes(self):
        # Editor v1.12 encodes each slope dropdown entry as its index plus one.
        modes = ("bypass", "bw6", "bs6", "bw12", "bs12", "lr12", "bw18", "bs18", "bw24", "bs24",
                 "lr24", "bw30", "bs30", "bw36", "bs36", "lr36", "bw42", "bs42", "bw48", "bs48", "lr48")
        blocks = ((0x0b,), (0x0d, 0x0e), (0x10,), (0x12,), (0x14,), (0x16,), (0x18,), (0x1a, 0x1b))
        for address in (594, 702, 810, 918, 1026, 1134, 1242, 1350):
            self.dsp.write_record(address, b"\x00\x24")
        self.start_worker()
        self.ready()
        state = self.call("crossovers-json")

        for raw_mode, mode in enumerate(modes):
            output = (raw_mode // 2) % len(blocks)
            pass_name = "hp" if raw_mode % 2 == 0 else "lp"
            opcode, raw_q = (0x32, 0) if pass_name == "hp" else (0x31, 36)
            channel = f"Out{output + 1}"
            with self.subTest(channel=channel, pass_name=pass_name, mode=mode):
                before = len(self.dsp.commands)
                result = self.call("crossover", "POST", form={
                    "channel": channel, "value": pass_name, "arg1": 1011.61945, "arg2": mode,
                    "readback": "1", "settings_version": state["settings_version"],
                })
                expected = {**state["outputs"][output], pass_name: {"frequency_hz": 1023.37, "mode": mode}}
                self.assertEqual(result, {"ok": True, "readback": expected})
                state = self.call("crossovers-json")
                self.assertEqual(state["outputs"][output], expected)
                reads = [bytes([0x27, index]) for index in blocks[output]]
                self.assertEqual(self.dsp.commands[before:],
                                 [*FIR_OUTPUT_LINK_READS, *reads, bytes([opcode, 4 + output, 171, 0, raw_mode, raw_q]),
                                  *FIR_OUTPUT_LINK_READS, *reads])
        self.assertEqual(self.dsp.connections, 1)

    def test_rejected_crossover_q_does_not_reopen_the_dsp_session(self):
        self.dsp.blocks[0x1b][BLOCK_PREFIX + 1] = 37
        self.start_worker()
        snapshot = self.ready()
        before = len(self.dsp.commands)
        result = self.call("crossover", "POST", expected=409, form={
            "channel": "Out8", "value": "lp", "arg1": 1000, "arg2": "lr24",
            "settings_version": snapshot["settings_version"],
        })
        self.assertIn("editor range", result["error"])
        self.assertEqual(self.call("cached-status"), snapshot)
        self.assertEqual(self.dsp.commands[before:], [*FIR_OUTPUT_LINK_READS, b"\x27\x1a", b"\x27\x1b"])
        self.assertEqual(self.dsp.connections, 1)

    def test_reviewed_matrix_writes_detect_external_changes_before_sending(self):
        self.start_worker()
        self.ready()
        for op, fields, address, raw in (
            ("matrix-gain", {"value": "InD", "arg1": "-12"}, 800, 24),
            ("route", {"value": "InA+InB"}, 798, 140),
            ("route", {"value": "InA+InB"}, 792, 0x0109),
        ):
            with self.subTest(operation=op):
                before = self.call("matrix-json")
                self.dsp.write_record(address, raw.to_bytes(2, "little"))
                start = len(self.dsp.commands)
                form = {"channel": "Out3", "settings_version": before["settings_version"], **fields}
                self.call(op, "POST", form=form, expected=409)
                self.assertEqual(self.dsp.commands[start:], [b"\x27\x0f", b"\x27\x10"])
                current = self.call("matrix-json")
                self.assertNotEqual(before["settings_version"], current["settings_version"])
                row = current["outputs"][2]["inputs"]
                self.assertEqual(row[3]["gain_db"], -48)
                if address == 798:
                    self.assertEqual(row[2]["gain_db"], -14)
                if address == 792:
                    self.assertTrue(all(point["enabled"] is None for point in row))
                self.call(op, "POST", form=form, expected=409)
                self.assertEqual(self.dsp.commands[start:], [b"\x27\x0f", b"\x27\x10"])
        self.assertEqual(self.dsp.connections, 1)

    def test_versioned_routing_writes_preserve_a_newer_preset_matrix(self):
        preset_matrix = self.dsp.presets[2][0x0B]
        preset_matrix[BLOCK_PREFIX + 26] = 4  # Out1 routes InC.
        preset_matrix[BLOCK_PREFIX + 28:BLOCK_PREFIX + 30] = bytes.fromhex("A0 00")  # InA at -12 dB.
        self.start_worker()
        self.ready()

        before = self.call("matrix-json")
        self.assertRegex(before.get("settings_version", ""), r"^[1-9][0-9]*$")
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)
        route = {"channel": "Out1", "value": "InA+InB+InD", "settings_version": before["settings_version"]}
        gain = {"channel": "Out1", "value": "InA", "arg1": -7, "settings_version": before["settings_version"]}

        self.call("preset-recall", "POST", form={"value": "U02"})
        after_recall = self.dsp.commands
        current = self.call("matrix-json")
        self.assertNotEqual(current["settings_version"], before["settings_version"])
        self.assertEqual(current["outputs"][0]["inputs"][0], {"channel": "InA", "enabled": False, "gain_db": -12})
        self.assertEqual([item["channel"] for item in current["outputs"][0]["inputs"] if item["enabled"]], ["InC"])
        self.call("route", "POST", form=route, expected=409)
        self.call("matrix-gain", "POST", form=gain, expected=409)
        self.assertEqual(self.dsp.commands, after_recall)

        self.call("route", "POST", form={**route, "value": "InC+InD", "settings_version": current["settings_version"]})
        after_route = self.call("matrix-json")
        self.call("matrix-gain", "POST", form={**gain, "settings_version": after_route["settings_version"]})
        after_gain = self.call("matrix-json")
        self.assertEqual([item["channel"] for item in after_gain["outputs"][0]["inputs"] if item["enabled"]],
                         ["InC", "InD"])
        self.assertEqual(after_gain["outputs"][0]["inputs"][0]["gain_db"], -7)
        self.assertEqual(after_gain["outputs"][1:], current["outputs"][1:])
        self.assertEqual(self.dsp.connections, 1)

    def test_versioned_basic_writes_reject_changes_based_on_an_older_channel_snapshot(self):
        preset_gain = self.dsp.presets[2][0x1C]
        preset_gain[BLOCK_PREFIX + 24:BLOCK_PREFIX + 26] = bytes.fromhex("C8 00")
        self.start_worker()
        before = self.ready()
        self.assertRegex(before.get("settings_version", ""), r"^[1-9][0-9]*$")
        self.assertEqual(before["settings_version"], self.call("matrix-json")["settings_version"])
        self.call("preset-recall", "POST", form={"value": "U02"})
        current = self.call("cached-status")
        self.assertEqual(current["status"]["channels"][-1]["gain_db"], -8)
        self.assertNotEqual(before["settings_version"], current["settings_version"])
        after_recall = self.dsp.commands

        for operation, value in (("gain", -14.12), ("mute", "on"), ("delay", 0.059),
                                 ("phase", "inverted"), ("name", "OLD")):
            with self.subTest(operation=operation):
                self.call(operation, "POST", expected=409, form={
                    "channel": "Out8", "value": value, "readback": "1",
                    "settings_version": before["settings_version"],
                })
        self.assertEqual(self.dsp.commands, after_recall)
        self.assertEqual(self.call("cached-status"), current)

        result = self.call("gain", "POST", form={"channel": "Out8", "value": -14.12, "readback": "1",
                                                "settings_version": current["settings_version"]})
        self.assertEqual(result["readback"], {"id": "Out8", "gain_db": -14.1})
        updated = self.call("cached-status")
        self.assertEqual(updated["status"]["channels"][-1]["gain_db"], -14.1)
        self.assertNotEqual(updated["settings_version"], current["settings_version"])
        self.assertEqual(self.dsp.connections, 1)

    def test_fader_gain_checks_native_value_and_links_before_writing(self):
        self.start_worker()
        snapshot = self.ready()
        form = {"channel": "Out8", "value": -14.1, "fader_guard": "1"}
        self.call("gain", "POST", form=form, expected=400)
        form["settings_version"] = snapshot["settings_version"]
        result = self.call("gain", "POST", form=form)
        self.assertEqual(result["readback"], {"id": "Out8", "gain_db": -14.1})

        form["settings_version"] = self.call("cached-status")["settings_version"]
        self.dsp.write_record(28 * 50 + 24, b"\xc8\x00")  # The device changed gain to -8 dB.
        before = len(self.dsp.commands)
        self.call("gain", "POST", form=form, expected=409)
        self.assertEqual(self.dsp.commands[before:], [*FIR_OUTPUT_LINK_READS, b"\x27\x1c"])
        current = self.call("cached-status")
        self.assertEqual(current["status"]["channels"][-1]["gain_db"], -8)

        form["settings_version"] = current["settings_version"]
        self.dsp.write_record(674 + 108, (0x82).to_bytes(2, "little"))
        self.dsp.write_record(674 + 108 * 7, b"\0\0")
        before = len(self.dsp.commands)
        self.call("gain", "POST", form=form, expected=409)
        self.assertEqual(self.dsp.commands[before:], FIR_OUTPUT_LINK_READS)

    def test_fader_limiter_changes_only_the_reviewed_split_record_threshold(self):
        self.start_worker()
        self.ready()
        snapshot = self.call("limiters-json")
        out6 = snapshot["outputs"][5]
        form = {"channel": "Out6", "value": -9.5, "fader_guard": "1", "arg1": out6["ratio"],
                "arg2": out6["attack_ms"], "arg3": out6["release_ms"], "arg4": out6["knee_db"],
                "settings_version": snapshot["settings_version"]}
        self.call("limiter", "POST", form=form | {"arg1": out6["ratio"] - 1}, expected=409)
        form["settings_version"] = self.call("limiters-json")["settings_version"]
        self.call("limiter", "POST", form=form)
        current = self.call("limiters-json")
        self.assertEqual(current["outputs"][5], out6 | {"threshold_db": -9.5})

        form["settings_version"] = current["settings_version"]
        self.dsp.write_record(address(LIMITER_LOCATIONS[5]), b"\x07\0")
        before = len(self.dsp.commands)
        self.call("limiter", "POST", form=form, expected=409)
        self.assertEqual(self.dsp.commands[before:], [*FIR_OUTPUT_LINK_READS, b"\x27\x17", b"\x27\x18"])
        self.assertEqual(self.call("limiters-json")["outputs"][5]["ratio"], 7)

    def test_guarded_mute_group_preserves_other_channels_and_rejects_stale_links(self):
        self.start_worker()
        original = self.ready()
        unchanged = {row["id"]: row["muted"] for row in original["status"]["channels"]}
        version = original["settings_version"]
        for channel in ("Out6", "Out8"):
            value = "off" if unchanged[channel] else "on"
            form = dict(channel=channel, value=value, fader_guard="1", fader_target="mute", settings_version=version)
            self.call("mute", "POST", form=form)
            snapshot = self.call("cached-status")
            unchanged[channel] = value == "on"
            self.assertEqual({row["id"]: row["muted"] for row in snapshot["status"]["channels"]}, unchanged)
            version = snapshot["settings_version"]
        self.dsp.write_record(674 + 108, (0x82).to_bytes(2, "little"))
        self.dsp.write_record(674 + 108 * 7, b"\0\0")
        before = len(self.dsp.commands)
        self.call("mute", "POST", form=form | {"settings_version": version}, expected=409)
        self.assertEqual(self.dsp.commands[before:], FIR_OUTPUT_LINK_READS)

    def test_guarded_route_changes_only_one_input_in_the_selected_output(self):
        self.start_worker()
        self.ready()
        def toggle(row, *inputs):
            enabled = [p["channel"] for p in row if p["enabled"] != (p["channel"] in inputs)]
            return "+".join(enabled) or "off"
        matrix = self.call("matrix-json")
        points = matrix["outputs"][7]["inputs"]
        form = dict(channel="Out8", value=toggle(points, "InC"), fader_guard="1",
                    fader_target="matrix-route-InC", settings_version=matrix["settings_version"])
        self.call("route", "POST", form=form | {"value": toggle(points, "InB", "InC")}, expected=409)
        form["settings_version"] = self.call("matrix-json")["settings_version"]
        self.call("route", "POST", form=form)
        saved = self.call("matrix-json")["outputs"][7]["inputs"]
        self.assertEqual(saved, [point | {"enabled": not point["enabled"]} if point["channel"] == "InC" else point
                                 for point in points])

    def test_guarded_crosspoint_gain_matches_input_selector_and_preserves_siblings(self):
        self.start_worker()
        self.ready()
        matrix = self.call("matrix-json")
        points = matrix["outputs"][7]["inputs"]
        form = dict(channel="Out8", value="InC", arg1="-12", fader_guard="1",
                    fader_target="matrix-gain-InC", settings_version=matrix["settings_version"])
        self.call("matrix-gain", "POST", form=form | {"value": "InB"}, expected=400)
        self.call("matrix-gain", "POST", form={key: value for key, value in form.items() if key != "fader_guard"},
                  expected=400)
        self.call("matrix-gain", "POST", form=form)
        saved = self.call("matrix-json")["outputs"][7]["inputs"]
        self.assertEqual(saved, [point | {"gain_db": -12} if point["channel"] == "InC" else point for point in points])

    def test_guarded_dynamics_preserve_unmapped_fields(self):
        self.start_worker()
        self.ready()
        for op, read in (("input-compressor", "input-compressors-json"), ("gate", "gates-json")):
            with self.subTest(op=op):
                def state():
                    return self.call(read)
                data = state()
                row = data["inputs"][0]
                form = dict(channel="InA", value=row["threshold_db"], settings_version=data["settings_version"],
                            fader_guard="1", fader_target="compressor-attack" if op == "input-compressor" else "gate-attack")
                if op == "gate":
                    form.update(arg1=9, arg2=row["release_ms"], arg3=row["hold_ms"])
                else:
                    form.update(arg1=row["ratio"], arg2=9, arg3=row["release_ms"], arg4=row["knee_db"],
                                arg5=row["frequency_hz"], arg6=row["type"])
                self.call(op, "POST", form=form | {"value": -20 if row["threshold_db"] != -20 else -21}, expected=409)
                form["settings_version"] = state()["settings_version"]
                self.call(op, "POST", form=form)
                self.assertEqual(state()["inputs"][0], row | {"attack_ms": 9})

    def test_versioned_fir_mode_and_import_reject_edits_from_before_preset_recall(self):
        self.dsp.presets[2][0x0B][BLOCK_PREFIX + 36] = 1
        self.start_worker()
        before = self.ready()
        mode_before = self.call("fir-mode-json", query="channel=Out1")
        self.assertEqual(mode_before.get("settings_version"), before["settings_version"])
        self.assertEqual(mode_before["mode"], "iir")
        self.call("preset-recall", "POST", form={"value": "U02"})
        current = self.call("fir-mode-json", query="channel=Out1")
        self.assertEqual(current["mode"], "fir")
        self.assertNotEqual(current["settings_version"], mode_before["settings_version"])
        after_recall = self.dsp.commands

        mode = {"channel": "Out1", "value": "iir", "settings_version": before["settings_version"]}
        upload = {"channel": "InA", "value": "Impulse", "settings_version": before["settings_version"]}
        text = "0.25\n" + "0\n" * 511
        self.call("fir-mode", "POST", form=mode, expected=409)
        self.call("fir-upload", "POST", query=urlencode(upload), text=text, expected=409)
        self.assertEqual(self.dsp.commands, after_recall)
        self.assertEqual(self.call("fir-mode-json", query="channel=Out1"), current)

        self.call("fir-mode", "POST", form={**mode, "settings_version": current["settings_version"]})
        changed = self.call("fir-mode-json", query="channel=Out1")
        self.assertEqual(changed["mode"], "iir")
        self.assertNotEqual(changed["settings_version"], current["settings_version"])
        upload["settings_version"] = changed["settings_version"]
        self.call("fir-upload", "POST", query=urlencode(upload), text=text)
        self.assertEqual(self.dsp.fir_coefficients[0], bytes.fromhex("00 00 80 3E") + bytes(511 * 4))
        self.assertEqual(self.call("fir-file-name", query="channel=InA")["name"], "Impulse")
        self.assertNotEqual(self.call("cached-status")["settings_version"], changed["settings_version"])
        self.assertEqual(self.dsp.connections, 1)

    def test_dynamics_json_reports_ratio_and_knee_as_full_words_from_cache(self):
        self.dsp.blocks[0x17][BLOCK_PREFIX + 49] = 1
        self.dsp.blocks[0x18][BLOCK_PREFIX + 5] = 2
        self.dsp.blocks[0x0A][BLOCK_PREFIX + 43] = 3
        self.dsp.blocks[0x0A][BLOCK_PREFIX + 49] = 4
        self.start_worker()
        self.ready()
        out6 = self.call("limiters-json")["outputs"][5]
        ind = self.call("input-compressors-json")["inputs"][3]
        self.assertEqual((out6["ratio"], out6["knee_db"]), (271, 512))
        self.assertEqual((ind["ratio"], ind["knee_db"]), (768, 1024))
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)

    def test_versioned_dynamics_write_cannot_fall_back_from_the_broker_to_the_legacy_meter_service(self):
        worker = self.start_worker()
        self.ready()
        version = self.call("limiters-json")["settings_version"]
        cache = Path(f"{self.socket}.state")
        ready_cache = cache.read_bytes()
        worker.terminate()
        worker.wait(timeout=5)
        cache.write_bytes(ready_cache)
        cache.chmod(0o600)

        class LegacyMeter(socketserver.BaseRequestHandler):
            def handle(self):
                command = self.request.recv(1)
                self.request.sendall(b"\x03" if command == b"B" else b"\x00")

        with socketserver.UnixStreamServer(self.socket, LegacyMeter) as legacy:
            thread = threading.Thread(target=legacy.serve_forever, daemon=True)
            thread.start()
            try:
                before = self.dsp.commands
                self.call("limiter", "POST", expected=503, form={
                    "channel": "Out6", "value": -5, "arg1": 15, "arg2": 1, "arg3": 1000, "arg4": 0,
                    "settings_version": version,
                })
                self.assertEqual(self.dsp.commands, before)
            finally:
                legacy.shutdown()
                thread.join(3)

    def test_versioned_preset_commands_recheck_the_configuration_before_accessing_the_slot(self):
        self.start_worker()
        before = self.ready()
        directory = self.call("presets-json")
        initial_name = directory["slots"][17]["name"]
        self.call("gain", "POST", form={"channel": "Out8", "value": -14.12})
        current = self.call("cached-status")
        self.assertEqual(current["status"]["channels"][-1]["gain_db"], -14.1)
        self.assertNotEqual(current["settings_version"], before["settings_version"])
        after_gain = self.dsp.commands

        recall = {"value": "U02", "settings_version": before["settings_version"]}
        store = {"value": "U18", "arg1": "Reviewed", "arg2": initial_name,
                 "settings_version": before["settings_version"]}
        for operation, form in (("preset-recall", recall), ("preset-store", store)):
            with self.subTest(operation=operation):
                reply = self.call(operation, "POST", form=form, expected=409)
                self.assertIn("DSP settings changed", reply["error"])
        self.assertEqual(self.dsp.commands, after_gain)
        self.assertEqual(self.call("cached-status"), current)

        self.dsp.presets[18][0][PRESET_NAME] = b"Other client  "
        store["settings_version"] = current["settings_version"]
        reply = self.call("preset-store", "POST", form=store, expected=409)
        self.assertIn("name in the preset slot has changed", reply["error"])
        self.assertEqual(self.dsp.commands[len(after_gain):], [b"\x29\x11"])

        repaired = self.call("cached-status")
        self.assertEqual(repaired["status"], current["status"])
        self.assertNotEqual(repaired["settings_version"], current["settings_version"])
        store["arg2"] = self.call("presets-json")["slots"][17]["name"]
        self.call("preset-store", "POST", form=store, expected=409)
        self.assertEqual(self.dsp.commands[len(after_gain):], [b"\x29\x11"])
        store["settings_version"] = repaired["settings_version"]
        self.call("preset-store", "POST", form=store)
        saved = self.call("cached-status")
        self.assertEqual(saved["status"]["preset_name"], "Reviewed")
        self.assertEqual(self.call("presets-json")["slots"][17]["name"], "Reviewed")
        self.assertNotEqual(saved["settings_version"], current["settings_version"])
        self.assertEqual(self.dsp.presets[18][0x1C][BLOCK_PREFIX + 24:BLOCK_PREFIX + 26], bytes.fromhex("8B 00"))

        self.call("preset-recall", "POST", form={**recall, "settings_version": saved["settings_version"]})
        self.assertEqual(self.call("cached-status")["status"]["preset_name"], "Test Preset 02")
        self.assertEqual(self.dsp.connections, 1)

    def test_directory_uses_active_slot_and_flags_from_startup_without_extra_reads(self):
        self.dsp.active_slot = 7
        self.dsp.first_connection_replies[b"\x22"] = preset_flags_response(bytes(18) + b"\xff")
        self.start_worker()
        self.ready()
        directory = self.call("presets-json")
        self.assertEqual(directory.get("active_slot"), "U07")
        self.assertEqual([row["slot"] for row in directory["slots"] if row.get("available")], ["U19"])
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)

    def test_versioned_save_rejects_external_preset_switch_with_identical_name(self):
        self.start_worker()
        version = self.ready()["settings_version"]
        self.dsp.active_slot = 3
        self.call("preset-store", "POST", expected=409, form={
            "value": "U19", "arg1": "Updated", "arg2": "Test Preset 19", "settings_version": version})
        self.assertFalse(any(cmd[0] in (0x20, 0x21, 0x26) for cmd in self.dsp.commands))

    def test_preset_recall_rechecks_an_empty_slot_even_if_its_name_is_unchanged(self):
        self.start_worker()
        version = self.ready()["settings_version"]
        self.dsp.first_connection_replies[b"\x22"] = preset_flags_response(bytes(19))
        self.call("preset-recall", "POST", expected=409, form={
            "value": "U19", "arg1": "Test Preset 19", "settings_version": version})
        self.assertNotIn(b"\x20\x13", self.dsp.commands)
        snapshot = self.call("cached-status")
        self.assertEqual(snapshot["state"], "ready")
        self.assertNotEqual(snapshot["settings_version"], version)
        self.assertFalse(self.call("presets-json")["slots"][18]["available"])
        self.assertEqual(self.dsp.connections, 1)

    def test_recall_does_not_publish_a_dump_after_an_external_slot_switch(self):
        self.start_worker()
        self.ready()
        self.dsp.held_request = b"\x27\x1f"
        with ThreadPoolExecutor() as executor:
            result = executor.submit(self.call, "preset-recall", "POST", form={"value": "U02"}, expected=502)
            try:
                self.assertTrue(self.dsp.reply_waiting.wait(3))
                self.dsp.active_slot = 7
            finally:
                self.dsp.release_held_reply()
            result.result()
        self.assertEqual(self.dsp.commands.count(b"\x20\x02"), 1)

    def test_raw_slot_rename_expires_the_review_even_when_both_names_display_the_same(self):
        original = b"Room\x80".ljust(14)
        self.dsp.presets[19][0][PRESET_NAME] = original
        self.start_worker()
        version = self.ready()["settings_version"]
        self.dsp.presets[19][0][PRESET_NAME] = original.replace(b"\x80", b"\x81")
        form = {"value": "U19", "arg1": "New", "arg2": "Room?", "settings_version": version}
        self.call("preset-store", "POST", expected=409, form=form)
        self.assertNotEqual(self.call("cached-status")["settings_version"], version)
        self.call("preset-store", "POST", expected=409, form=form)
        self.assertFalse(any(cmd[0] in (0x26, 0x21) for cmd in self.dsp.commands))

    def test_mismatched_detailed_preset_ack_stops_flash(self):
        self.start_worker()
        version = self.ready()["settings_version"]
        name = b"Updated".ljust(14)
        self.dsp.first_connection_replies[b"\x26" + name] = preset_details_ack(3, name)
        self.call("preset-store", "POST", expected=502, form={
            "value": "U19", "arg1": "Updated", "arg2": "Test Preset 19", "settings_version": version})
        self.assertNotIn(b"\x21\x13", self.dsp.commands)

    def test_store_updates_cached_directory_and_active_name_from_readback(self):
        self.start_worker()
        initial = self.ready()
        directory = self.call("presets-json")
        before_store = self.dsp.commands

        self.call("preset-store", "POST", form={"value": "U19", "arg1": "Saved preset", "arg2": "Test Preset 19"})
        saved = self.call("cached-status")
        self.assertGreater(saved["recorded_at"], initial["recorded_at"])
        self.assertEqual(saved["status"]["preset_name"], "Saved preset")
        self.assertEqual(self.call("presets-json"), {
            **directory, "active_name": "Saved preset", "active_slot": "U19",
            "slots": [*directory["slots"][:-1], {"slot": "U19", "name": "Saved preset", "available": True}],
        })
        self.assertEqual(self.dsp.sessions, [[
            *before_store, b"\x29\x12", b"\x26Saved preset  ", b"\x29\x12", b"\x14",
            b"\x21\x13", b"\x12", b"\x22", b"\x29\x12", b"\x27\x00", b"\x14",
        ]])

    def test_store_rejects_an_unoccupied_target_even_after_the_store_ack(self):
        self.start_worker()
        self.ready()
        # Every other slot is occupied. Only the requested end-of-directory slot is empty.
        self.dsp.first_connection_replies[b"\x22"] = preset_flags_response(b"\xff" * 18 + b"\x00")

        self.call("preset-store", "POST", form={"value": "U19", "arg1": "Saved preset", "arg2": "Test Preset 19"},
                  expected=502)
        self.assertEqual(self.dsp.sessions[0][-3:], [b"\x21\x13", b"\x12", b"\x22"])
        self.ready()
        self.assertEqual(self.dsp.commands.count(b"\x21\x13"), 1)

    def test_recall_checks_the_displayed_slot_name_before_changing_settings(self):
        self.start_worker()
        initial = self.ready()
        self.dsp.presets[2][0][PRESET_NAME] = b"Renamed preset"
        form = {"value": "U02", "arg1": "Test Preset 02", "settings_version": initial["settings_version"]}

        reply = self.call("preset-recall", "POST", form=form, expected=409)
        self.assertIn("name in the preset slot has changed", reply["error"])
        self.assertEqual(self.dsp.commands, [*STARTUP_COMPLETE, b"\x29\x01"])
        repaired = self.call("cached-status")
        self.assertEqual(repaired["status"], initial["status"])
        self.assertNotEqual(repaired["settings_version"], initial["settings_version"])
        self.assertEqual(self.call("presets-json")["slots"][1]["name"], "Renamed preset")

        form["arg1"] = "Renamed preset"
        self.call("preset-recall", "POST", form=form, expected=409)
        self.assertEqual(self.dsp.commands, [*STARTUP_COMPLETE, b"\x29\x01"])
        form["settings_version"] = repaired["settings_version"]
        self.call("preset-recall", "POST", form=form)
        self.assertEqual(self.call("cached-status")["status"]["preset_name"], "Renamed preset")
        self.assertEqual(self.dsp.commands[len(STARTUP_COMPLETE) + 1:],
                         [b"\x29\x01", b"\x22", *ACTIVE_PRESET_CHECK, b"\x20\x02", b"\x14",
                          *CONFIG_REQUESTS, b"\x27\x00", b"\x14"])

    def test_recall_with_invalid_channel_data_preserves_the_confirmed_snapshot(self):
        self.start_worker()
        initial = self.ready()
        self.dsp.presets[2][0x1C][BLOCK_PREFIX + 24:BLOCK_PREFIX + 26] = b"\xff\xff"
        form = {"value": "U02", "settings_version": initial["settings_version"]}

        self.call("preset-recall", "POST", form=form, expected=502)
        current = self.call("cached-status")
        self.assertNotEqual(current["state"], "ready")
        self.assertEqual(current["recorded_at"], initial["recorded_at"])
        self.assertEqual(current["status"], initial["status"])

    def test_store_conflict_repairs_only_the_slot_checked_on_the_dsp(self):
        self.start_worker()
        initial = self.ready()
        directory = self.call("presets-json")
        before_store = self.dsp.commands
        self.dsp.presets[1][0][PRESET_NAME] = b"Other client  "
        self.dsp.presets[19][0][PRESET_NAME] = b"test Preset 19"

        self.call("preset-store", "POST", form={"value": "U19", "arg1": "Saved preset", "arg2": "Test Preset 19"},
                  expected=409)
        repaired = self.call("cached-status")
        self.assertEqual(repaired["status"], initial["status"])
        self.assertNotEqual(repaired["settings_version"], initial["settings_version"])
        self.assertEqual(self.call("presets-json"), {
            **directory, "slots": [*directory["slots"][:-1], {"slot": "U19", "name": "test Preset 19", "available": True}],
        })
        self.assertEqual(self.dsp.sessions, [[*before_store, b"\x29\x12"]])

    def test_initial_handshake_waits_for_ready_announcement(self):
        self.dsp.RequestHandlerClass = AnnouncingConnection
        self.start_worker()
        self.ready()
        self.assertFalse(self.dsp.sent_before_ready)
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)

    def test_fragmented_announcement_preserves_the_reply_stream_after_the_wait(self):
        self.dsp.RequestHandlerClass = FragmentedAnnouncementConnection
        self.start_worker()
        self.ready()
        self.assertEqual(self.dsp.connections, 1)

    def test_clean_stop_sends_the_original_editor_session_end_notice(self):
        worker = self.start_worker()
        initial = self.ready()
        worker.terminate()
        self.assertEqual(worker.wait(timeout=3), 0)
        self.assertEqual(self.call("cached-status"), {**initial, "state": "offline"})
        self.call("channel-status", expected=503)
        self.call("status", expected=503)
        self.assertEqual(self.dsp.commands, [*STARTUP_COMPLETE, b"\x11"])

    def test_retry_repeats_only_the_unanswered_fir_startup_window(self):
        missed = b"\x56\x00\x9d\x00"
        self.dsp.drop_replies[missed] = 1
        self.start_worker()
        self.ready()
        gap = STARTUP_COMPLETE.index(missed)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE[:gap], missed, *STARTUP_COMPLETE[gap:]]])

    def test_unanswered_optional_startup_reads_do_not_prevent_configuration(self):
        missed = (b"\x22", b"\x14", b"\x29\x07", b"\x56\x00\x9d\x00")
        self.dsp.drop_replies = dict.fromkeys(missed, 2)
        self.start_worker()
        status = self.ready()["status"]
        self.assertEqual(len(status["channels"]), 12)
        self.assertEqual(status["channels"][0]["name"], "Test A")
        expected = []
        for request in STARTUP_COMPLETE:
            expected.append(request)
            if request in missed:
                expected.append(request)
        self.assertEqual(self.dsp.sessions, [expected])
        directory = self.call("presets-json")
        self.assertEqual(directory["slots"][7], {"slot": "U08", "name": "Test Preset 08", "available": True})
        self.assertEqual(self.call("presets-json"), directory)
        self.assertEqual(self.dsp.sessions, [[*expected, *DIRECTORY_READ]])

    def test_startup_skips_optional_tail_when_configuration_still_replies(self):
        missed = STARTUP_REQUESTS[2:5]
        self.dsp.drop_replies = dict.fromkeys(missed, 2)
        self.start_worker()
        status = self.ready()["status"]
        self.assertEqual(status["channels"][0]["name"], "Test A")
        attempted = [*STARTUP_REQUESTS[:2], *(cmd for cmd in missed for _ in range(2)),
                     *CONFIG_REQUESTS, b"\x12"]
        self.assertEqual(self.dsp.sessions, [attempted])

        directory = self.call("presets-json")
        self.assertEqual(directory["slots"][-1], {"slot": "U19", "name": "Test Preset 19", "available": True})
        self.assertEqual(self.call("presets-json"), directory)
        self.assertEqual(self.dsp.sessions, [[*attempted, *DIRECTORY_READ]])

    def test_startup_reconnects_when_every_reply_after_identity_is_missing(self):
        self.dsp.first_connection_replies = dict.fromkeys(STARTUP_COMPLETE[2:], b"")
        self.start_worker()
        self.ready(timeout=10)
        missed = [*STARTUP_REQUESTS[2:5], *CONFIG_REQUESTS[:3]]
        self.assertEqual(self.dsp.sessions, [
            [*STARTUP_REQUESTS[:2], *(cmd for cmd in missed for _ in range(2))], STARTUP_COMPLETE,
        ])

    def test_startup_ignores_replies_for_other_preset_window_and_block_selectors(self):
        self.dsp.preceding_replies = {
            b"\x29\x00": preset_response(1, b"Other preset  "),
            b"\x56\x00\x9d\x00": fir_window_response(0, b""),
            b"\x27\x00": BLOCKS[0x01],
        }
        self.start_worker()
        ready = self.ready()
        self.assertEqual(ready["status"]["channels"][0]["name"], "Test A")
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE])

    def test_startup_rejects_an_ack_with_extra_data(self):
        malformed_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 55 10 03"))
        self.dsp.first_connection_replies[b"\x12"] = malformed_ack
        self.start_worker()
        self.ready()
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE, STARTUP_COMPLETE])

    def test_startup_discards_a_buffered_ack_before_sending_the_notice(self):
        self.dsp.first_connection_replies = {CONFIG_REQUESTS[-1]: BLOCKS[0x1F] + ACK, b"\x12": b""}
        self.start_worker()
        self.ready()
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE, STARTUP_COMPLETE])

    def test_partial_buffered_ack_is_drained_across_waits_before_sending_the_notice(self):
        last_block = CONFIG_REQUESTS[-1]
        self.dsp.first_connection_replies[last_block] = BLOCKS[0x1F] + ACK[:5]
        self.start_worker()
        deadline = time.monotonic() + 6
        while last_block not in self.dsp.commands and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertIn(last_block, self.dsp.commands)
        time.sleep(0.8)  # The stale frame stays incomplete beyond the first read deadline.
        self.assertNotIn(b"\x12", self.dsp.commands)
        self.assertEqual(self.call("cached-status"), {"state": "syncing", "recorded_at": None, "status": None})

        self.dsp.connection.sendall(ACK[5:])
        self.ready()
        self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE])

    def test_delayed_session_confirmation_keeps_startup_pending_without_resending(self):
        self.dsp.held_request = b"\x12"
        self.start_worker()
        try:
            self.assertTrue(self.dsp.reply_waiting.wait(6), "The worker did not ask for session confirmation")
            time.sleep(0.8)  # Outlast the first confirmation read deadline.
            self.assertEqual(self.call("cached-status"), {"state": "syncing", "recorded_at": None, "status": None})
            self.call("gain", "POST", form={"channel": "Out8", "value": -14.12}, expected=503)
        finally:
            self.dsp.release_held_reply()
        self.ready()
        self.call("live-meters")
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x40"]])

    def test_incomplete_dump_restarts_at_the_first_block_on_the_same_connection(self):
        missed = b"\x27\x10"
        gap = CONFIG_REQUESTS.index(missed)
        first_scan = [*STARTUP_REQUESTS, *CONFIG_REQUESTS[:gap], missed, *CONFIG_REQUESTS[gap:]]
        self.dsp.drop_replies[missed] = 2
        self.dsp.held_request = missed
        self.start_worker()
        try:
            self.assertTrue(self.dsp.reply_waiting.wait(6), f"Missing block was never resumed: {self.dsp.sessions}")
            self.assertEqual(self.call("cached-status"), {"state": "syncing", "recorded_at": None, "status": None})
            self.call("matrix-json", expected=503)
            self.call("gain", "POST", form={"channel": "Out8", "value": -14.12}, expected=503)
            self.assertEqual(self.dsp.sessions, [[*first_scan, *CONFIG_REQUESTS[:gap + 1]]])
        finally:
            self.dsp.release_held_reply()
        self.ready()
        matrix = self.call("matrix-json")
        self.assertEqual(matrix["outputs"][2]["inputs"][3], {"channel": "InD", "enabled": False, "gain_db": 0.0})
        self.assertEqual(self.dsp.sessions, [[*first_scan, *CONFIG_REQUESTS, b"\x12"]])

    def test_broker_reconnects_after_three_incomplete_dumps(self):
        missed = b"\x27\x10"
        self.dsp.first_connection_replies[missed] = b""
        self.start_worker()
        self.ready()
        gap = CONFIG_REQUESTS.index(missed)
        incomplete = [*CONFIG_REQUESTS[:gap], missed, *CONFIG_REQUESTS[gap:]]
        self.assertEqual(self.dsp.sessions, [[*STARTUP_REQUESTS, *(incomplete * 3)], STARTUP_COMPLETE])

    def test_refresh_reconnects_when_consecutive_blocks_stop_replying(self):
        self.start_worker()
        initial = self.ready()

        isolated_miss, replied, *silent_tail = CONFIG_REQUESTS
        self.dsp.first_connection_replies = dict.fromkeys([isolated_miss, *silent_tail], b"")
        self.call("refresh-status", expected=202)
        recovered = self.ready(after=initial["recorded_at"])

        self.assertEqual(recovered["status"], initial["status"])
        unanswered = [request for request in silent_tail[:3] for _ in range(2)]
        self.assertEqual(self.dsp.sessions, [
            [*STARTUP_COMPLETE, isolated_miss, isolated_miss, replied, *unanswered],
            STARTUP_COMPLETE,
        ])

    def test_refresh_reports_syncing_while_manual_priority_is_held(self):
        self.start_worker()
        initial = self.ready()
        with open(self.lock + ".manual", "ab") as priority:
            fcntl.flock(priority, fcntl.LOCK_EX)
            self.call("refresh-status", expected=202)
            self.assertEqual(self.call("cached-status"), {**initial, "state": "syncing"})
            self.call("channel-status", expected=503)
            self.call("live-meters", expected=503)
            self.call("status", expected=503)
            self.call("refresh-status", expected=202)
            self.assertEqual(self.dsp.sessions, [STARTUP_COMPLETE])

        fresh = self.ready(after=initial["recorded_at"])
        self.assertEqual(fresh["status"], initial["status"])
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, *CONFIG_REQUESTS]])

    def test_refresh_waits_for_a_borrowed_write_to_publish_its_readback(self):
        self.start_worker()
        initial = self.ready()
        self.dsp.held_request = b"\x27\x1c"
        with ThreadPoolExecutor(max_workers=1) as requests:
            write = requests.submit(self.call, "gain", "POST",
                                    form={"channel": "Out8", "value": -14.12, "readback": "1"})
            try:
                self.assertTrue(self.dsp.reply_waiting.wait(5))
                self.call("refresh-status", expected=202)
                self.assertEqual(self.call("cached-status"), {**initial, "state": "syncing"})
            finally:
                self.dsp.release_held_reply()
            self.assertEqual(write.result()["readback"]["gain_db"], -14.1)

        fresh = self.ready(after=initial["recorded_at"])
        self.assertEqual(fresh["status"]["channels"][-1]["gain_db"], -14.1)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, GAIN_REQUEST[5:-3], b"\x27\x1c", *CONFIG_REQUESTS]])

    def test_verified_write_survives_the_dsp_closing_after_readback(self):
        self.start_worker()
        self.ready()
        self.dsp.held_request = b"\x27\x1c"
        with ThreadPoolExecutor(max_workers=1) as requests:
            write = requests.submit(self.call, "gain", "POST",
                                    form={"channel": "Out8", "value": -14.12, "readback": "1"})
            self.assertTrue(self.dsp.reply_waiting.wait(5))
            connection, response = self.dsp.held_reply
            self.dsp.held_reply = None
            connection.sendall(response)
            connection.shutdown(socket.SHUT_WR)
            self.assertEqual(write.result()["readback"]["gain_db"], -14.1)
        self.assertEqual(self.call("cached-status")["status"]["channels"][-1]["gain_db"], -14.1)

    def test_refresh_reports_offline_if_the_worker_dies_during_the_read(self):
        worker = self.start_worker()
        initial = self.ready()
        self.dsp.held_request = CONFIG_REQUESTS[0]
        self.call("refresh-status", expected=202)
        try:
            self.assertTrue(self.dsp.reply_waiting.wait(5))
            self.assertEqual(self.call("cached-status"), {**initial, "state": "syncing"})
            worker.kill()
            worker.wait(timeout=3)
        finally:
            self.dsp.release_held_reply()
        self.assertEqual(self.call("cached-status"), {**initial, "state": "offline"})
        self.call("refresh-status", expected=503)

        self.start_worker()
        recovered = self.ready(after=initial["recorded_at"])
        self.assertEqual(recovered["status"], initial["status"])

    def test_unanswered_system_info_is_optional_but_dump_uses_real_response(self):
        self.dsp.drop_replies[b"\x2c"] = 3
        self.start_worker()
        snapshot = self.ready()
        self.assertEqual(self.dsp.sessions, [[b"\x10", b"\x13", b"\x2c", *STARTUP_COMPLETE[2:]]])
        self.call("dump", expected=502)
        self.assertEqual(self.call("cached-status"), snapshot)
        dump = self.call("dump")
        self.assertEqual(dump["handshake"]["system"]["raw_hex"], RESPONSES[2].hex().upper())
        self.assertEqual(self.dsp.commands[-34:], [b"\x2c", b"\x2c", *CONFIG_REQUESTS])
        self.assertEqual(self.dsp.connections, 1)

    def test_unanswered_handshake_init_closes_session_before_retry(self):
        self.dsp.drop_replies[b"\x10"] = 1
        self.start_worker()
        self.ready()
        self.assertEqual(self.dsp.sessions, [[b"\x10"], STARTUP_COMPLETE])

    def verify_recovery_without_replay(self, operation, form, attempted, disconnect_after):
        initial = self.ready()
        self.dsp.disconnect_after_request = disconnect_after
        self.call(operation, "POST", form={**form, "settings_version": initial["settings_version"]}, expected=502)
        recovered = self.ready(after=initial["recorded_at"])
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, *attempted], STARTUP_COMPLETE])
        self.assertEqual(self.dsp.connections, 2)
        self.assertIsNone(self.dsp.disconnect_after_request)
        return initial, recovered

    def test_uncertain_write_reconnects_and_reads_back_without_replay(self):
        self.start_worker()
        command = GAIN_REQUEST[5:-3]
        _, recovered = self.verify_recovery_without_replay(
            "gain", {"channel": "Out8", "value": -14.12}, [command], command)
        self.assertEqual(recovered["status"]["channels"][-1]["gain_db"], -14.1)

    def test_matrix_gain_recovers_the_split_row_after_a_lost_ack_without_replay(self):
        self.start_worker()
        self.ready()
        before = self.call("matrix-json")["outputs"]
        command = bytes.fromhex("41 06 03 18 00")
        self.verify_recovery_without_replay(
            "matrix-gain", {"channel": "Out3", "value": "InD", "arg1": "-48"},
            [b"\x27\x0f", b"\x27\x10", command], command)
        row = before[2]["inputs"]
        row[3] = {**row[3], "gain_db": -48}
        self.assertEqual(self.call("matrix-json")["outputs"], before)

    def test_uncertain_mute_recovers_the_dsp_state_after_a_lost_ack(self):
        self.dsp.blocks[0x1c][BLOCK_PREFIX + 34] &= 0x7f
        self.start_worker()
        command = b"\x35\x0b\x01"
        initial, recovered = self.verify_recovery_without_replay(
            "mute", {"channel": "Out8", "value": "on", "readback": "1"}, [command], command)
        channels = initial["status"]["channels"]
        self.assertFalse(channels[-1]["muted"])
        self.assertEqual(recovered["status"]["channels"], [*channels[:-1], {**channels[-1], "muted": True}])

    def test_uncertain_limiter_recovers_all_fields_after_a_split_readback_interrupts(self):
        self.start_worker()
        self.ready()
        before = self.call("limiters-json")["outputs"]
        first_block, second_block = b"\x27\x17", b"\x27\x18"
        self.verify_recovery_without_replay(
            "limiter", {"channel": "Out6", "value": -9.8, "arg1": 4, "arg2": 300, "arg3": 2000, "arg4": 6},
            [OUT6_LIMITER_REQUEST[5:-3], first_block, second_block], second_block)
        actual = self.call("limiters-json")["outputs"]
        self.assertEqual(actual, [
            *before[:5],
            {"channel": "Out6", "threshold_db": -9.5, "ratio": 4, "attack_ms": 300,
             "release_ms": 2000, "knee_db": 6},
            *before[6:],
        ])

    def test_uncertain_preset_recall_recovers_mute_routing_and_limiter_after_an_incomplete_dump(self):
        preset = self.dsp.presets[2]
        preset[0x1c][BLOCK_PREFIX + 34] ^= 0x80
        preset[0x0b][BLOCK_PREFIX + 26] = 4  # Route InC to Out1.
        preset[0x18][BLOCK_PREFIX + 6:BLOCK_PREFIX + 8] = b"\xa1\x00"
        self.start_worker()
        interrupted_dump = CONFIG_REQUESTS[:14]
        initial, recovered = self.verify_recovery_without_replay(
            "preset-recall", {"value": "U02", "arg1": "Test Preset 02"},
            [b"\x29\x01", b"\x22", *ACTIVE_PRESET_CHECK, b"\x20\x02", b"\x14", *interrupted_dump],
            interrupted_dump[-1])

        self.assertEqual(recovered["status"]["preset_name"], "Test Preset 02")
        self.assertNotEqual(recovered["status"]["channels"][-1]["muted"],
                            initial["status"]["channels"][-1]["muted"])
        self.assertEqual(self.call("presets-json")["active_name"], "Test Preset 02")
        routed = self.call("matrix-json")["outputs"][0]["inputs"]
        self.assertEqual([item["channel"] for item in routed if item["enabled"]], ["InC"])
        self.assertEqual(self.call("limiters-json")["outputs"][5]["threshold_db"], -9.5)

    def test_idle_session_notice_preserves_original_snapshot_and_meter_session(self):
        self.start_worker()
        snapshot = self.ready()
        # The DSP may stop replying if its LAN session gets no application traffic.
        self.dsp.held_request = b"\x12"
        self.assertTrue(self.dsp.reply_waiting.wait(12), "The idle broker did not send a session notice")
        self.dsp.release_held_reply()
        self.assertEqual(self.call("cached-status"), snapshot)
        self.assertEqual(len(self.call("live-meters")["channels"]), 12)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x12", b"\x40"]])

    def test_missing_idle_notice_ack_reconnects_before_serving_more_samples(self):
        self.start_worker()
        snapshot = self.ready()
        self.dsp.drop_replies[b"\x12"] = 1
        self.assertNotEqual(self.ready(after=snapshot["recorded_at"], timeout=15), snapshot)
        self.assertEqual(len(self.call("live-meters")["channels"]), 12)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x12"], [*STARTUP_COMPLETE, b"\x40"]])

    def test_unanswered_meter_request_keeps_the_ready_session(self):
        self.start_worker()
        initial = self.ready()
        self.dsp.held_request = b"\x40"
        self.call("live-meters", expected=503)
        self.assertEqual(self.call("cached-status"), initial)
        self.dsp.release_held_reply()
        self.assertEqual(len(self.call("live-meters")["channels"]), 12)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x40", b"\x40"]])

    def test_unanswered_status_meter_keeps_the_ready_session(self):
        self.start_worker()
        snapshot = self.ready()
        self.dsp.held_request = b"\x40"
        self.call("status", expected=503)
        self.assertEqual(self.call("cached-status"), snapshot)
        self.dsp.release_held_reply()
        self.assertEqual(len(self.call("live-meters")["channels"]), 12)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, b"\x40", b"\x40"]])

    def test_status_does_not_publish_a_late_meter_reply_as_a_new_sample(self):
        self.start_worker()
        self.ready()
        meter = b"\x40"
        self.dsp.held_request = meter
        self.call("live-meters", expected=503)
        self.assertTrue(self.dsp.reply_waiting.is_set())
        # The expired reply shows silence. The next reply has a signal on InA.
        self.dsp.first_connection_replies[meter] = METER_RESPONSE
        reply = self.dsp.reply
        release_lock = threading.Lock()

        def release_old_reply():
            with release_lock:
                self.dsp.release_held_reply()

        def reply_with_delayed_sample(frame):
            if frame == METER_REQUEST:
                release_old_reply()
            return reply(frame)

        self.dsp.reply = reply_with_delayed_sample
        with ThreadPoolExecutor(max_workers=1) as requests:
            status = requests.submit(self.call, "status")
            time.sleep(0.15)
            release_old_reply()
            self.assertEqual(status.result()["channels"][0]["level_db"], 0.05)
        self.assertEqual(self.call("live-meters")["channels"][0]["level_db"], 0.05)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, meter, meter]])

    def test_verified_write_can_discard_the_pending_meter_reply(self):
        self.start_worker()
        self.ready()
        meter = b"\x40"
        self.dsp.held_request = meter
        self.call("live-meters", expected=503)
        self.assertTrue(self.dsp.reply_waiting.is_set())
        _, stale = self.dsp.held_reply
        self.dsp.held_reply = None
        write = GAIN_REQUEST[5:-3]
        self.dsp.preceding_replies[write] = stale

        result = self.call("gain", "POST", form={"channel": "Out8", "value": -14.12, "readback": "1"})
        self.assertEqual(result["readback"]["gain_db"], -14.1)
        self.dsp.first_connection_replies[meter] = METER_RESPONSE
        status = self.call("status")
        self.assertEqual(status["channels"][0]["level_db"], 0.05)
        self.assertEqual(status["channels"][-1]["gain_db"], -14.1)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, meter, write, b"\x27\x1c", meter]])

    def test_three_consecutive_meter_timeouts_restart_the_persistent_session(self):
        self.start_worker()
        initial = self.ready()
        meter = b"\x40"
        self.dsp.held_request = meter
        self.call("live-meters", expected=503)
        self.dsp.release_held_reply()
        self.call("live-meters")
        time.sleep(0.26)  # Wait for the successful 250 ms meter sample cache to expire.

        self.dsp.first_connection_replies[meter] = b""
        for operation in ("live-meters", "status"):
            self.call(operation, expected=503)
            self.assertEqual(self.call("cached-status"), initial)
            self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, meter, meter, meter]])
        self.call("live-meters", expected=503)

        recovered = self.ready(after=initial["recorded_at"])
        self.assertEqual(recovered["status"], initial["status"])
        self.assertEqual(len(self.call("live-meters")["channels"]), 12)
        self.assertEqual(self.dsp.sessions, [[*STARTUP_COMPLETE, meter, meter, meter], [*STARTUP_COMPLETE, meter]])

    def test_dead_worker_keeps_last_settings_read_only(self):
        worker = self.start_worker()
        initial = self.ready()
        worker.kill()
        worker.wait(timeout=5)

        self.assertEqual(self.call("cached-status"), {**initial, "state": "offline"})
        self.call("matrix-json", expected=503)
        self.call("gain", "POST", form={"channel": "Out8", "value": -14.12}, expected=503)
        self.assertEqual(self.dsp.commands, STARTUP_COMPLETE)
        self.assertEqual(self.dsp.connections, 1)


if __name__ == "__main__":
    unittest.main()
