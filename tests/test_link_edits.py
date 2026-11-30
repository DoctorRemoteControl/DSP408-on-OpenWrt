import io
import json
import os
from pathlib import Path
import socketserver
import struct
import subprocess
import threading
import tarfile
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlencode
import unittest

from api_contract import validate_response
from run_web_service import EMPTY_STATUS_SAMPLE, service_archive

from test_info import (
    ACK, BIND, FIR408_LINK_POSITIONS, RUNNER, V0104_LINK_POSITIONS,
    RESPONSES, V0104_RESPONSES, V0115P_RESPONSES, active_slot_response,
    compact_v0104_handshake, configuration_frame,
)


class LinkDevice(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, fir, firmware=None):
        super().__init__((BIND, 0), LinkConnection)
        self.fir = fir
        self.configuration = bytearray(1556 if fir else 1448)
        self.positions = FIR408_LINK_POSITIONS if fir else V0104_LINK_POSITIONS
        self.slot = 4
        self.writes = []
        self.fail_ack = None
        self.changed_mask = False
        self.switch_slot_on_finish = False
        self.handshake = V0115P_RESPONSES if fir else V0104_RESPONSES
        self.inputs = 4
        if firmware is not None:
            self.handshake = compact_v0104_handshake(firmware)
            if firmware.startswith(("DSP204", "DSP206")):
                self.inputs = 2
                outputs = 4 if firmware.startswith("DSP204") else 6
                self.configuration = bytearray(724 if outputs == 4 else 928)
                self.positions = (154, 294, *(394 + 100 * output for output in range(outputs)))
        for channel, position in enumerate(self.positions):
            struct.pack_into("<H", self.configuration, position,
                             1 << (channel if channel < self.inputs else channel - self.inputs))

    def masks(self):
        return [struct.unpack_from("<H", self.configuration, position)[0] for position in self.positions]


class LinkConnection(socketserver.StreamRequestHandler):
    def handle(self):
        device = self.server
        while (header := self.rfile.read(5)):
            if len(header) != 5:
                return
            body = self.rfile.read(header[4])
            self.rfile.read(3)
            command = body[0]
            if command == 0x11:
                return
            if command in (0x10, 0x13, 0x2C):
                response = device.handshake[(0x10, 0x13, 0x2C).index(command)]
            elif command == 0x14:
                response = active_slot_response(device.slot)
            elif command == 0x27:
                index = body[1]
                response = configuration_frame(index, device.configuration[index * 50:(index + 1) * 50])
            elif command == 0x3B:
                _, channel, mask = body
                device.writes.append(tuple(body))
                struct.pack_into("<H", device.configuration, device.positions[channel], mask)
                if device.fail_ack == channel:
                    device.fail_ack = None
                    return
                if device.changed_mask:
                    struct.pack_into("<H", device.configuration, device.positions[9], 0)
                response = ACK
            elif command == 0x12:
                if device.switch_slot_on_finish:
                    device.slot += 1
                device.writes.append(tuple(body))
                response = ACK
            else:
                raise AssertionError(f"Unexpected request {body.hex()}")
            self.wfile.write(response)


class LinkEditTests(unittest.TestCase):
    def device(self, fir=False, firmware=None):
        target = LinkDevice(fir, firmware)
        thread = threading.Thread(target=target.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(target.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(target.shutdown)
        return target

    def cli(self, device, *args):
        return subprocess.run([*RUNNER, *args, BIND, str(device.server_address[1])],
                              capture_output=True, text=True, timeout=10)

    def preview(self, device, operation, channels):
        reply = self.cli(device, "--link-edit-preview", operation, channels)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        return json.loads(reply.stdout)

    def apply(self, device, preview):
        return self.cli(device, "--link-edit-apply", preview["plan"], "--confirm")

    def cgi(self, device, temp, operation, fields=None, *, allowed=True, broker=None):
        origin = "https://dsp408.lan:8443"
        method = "GET" if fields is None else "POST"
        body = urlencode(fields) if fields else ""
        route = f"/v1/{operation}"
        env = dict(os.environ, PATH_INFO=route, QUERY_STRING="", REQUEST_METHOD=method, HTTP_ORIGIN=origin,
                   CONTENT_LENGTH=str(len(body)), CONTENT_TYPE="application/x-www-form-urlencoded")
        args = [*RUNNER, "--cgi", BIND, str(device.server_address[1]), origin if allowed else "", str(temp / "lock")]
        if broker:
            args.append(str(broker))
        result = subprocess.run(args, env=env, input=body, capture_output=True, text=True, timeout=12)
        self.assertEqual(result.returncode, 0, result.stderr)
        headers, payload = result.stdout.split("\n\n", 1)
        return int(headers.split()[1]), json.loads(payload)

    def test_cgi_requires_authenticated_post_and_an_explicit_confirmation(self):
        device = self.device()
        with TemporaryDirectory() as directory:
            temp = Path(directory)
            status, index = self.cgi(device, temp, "link-edit-capabilities", allowed=False)
            self.assertEqual(status, 404)
            status, banks = self.cgi(device, temp, "link-edit-capabilities")
            self.assertEqual(status, 200)
            validate_response("get", "link-edit-capabilities", status, banks)
            self.assertEqual(banks["inputs"][0]["state"], "independent")
            form = {"value": "create", "channel": "InA+InD"}
            status, reply = self.cgi(device, temp, "link-edit-preview", form, allowed=False)
            self.assertEqual(status, 403)
            status, plan = self.cgi(device, temp, "link-edit-preview", form)
            self.assertEqual(status, 200)
            validate_response("post", "link-edit-preview", status, plan)
            status, reply = self.cgi(device, temp, "link-edit-apply", {"value": plan["plan"]})
            self.assertEqual(status, 400)
            self.assertEqual(device.writes, [])
            status, reply = self.cgi(device, temp, "link-edit-apply", {"value": plan["plan"], "arg1": "1"})
            self.assertEqual(status, 200)
            validate_response("post", "link-edit-apply", status, reply)
            self.assertEqual(device.writes, [(0x3B, 0, 9), (0x3B, 3, 0), (0x12,)])

    def test_compact_profiles_use_their_own_contiguous_selectors(self):
        for firmware, endpoint, follower in (
            ("DSP204 V0104", "Out4", 5), ("DSP204 V0104P", "Out4", 5),
            ("DSP206 V0104", "Out6", 7), ("DSP206 V0104P", "Out6", 7),
        ):
            with self.subTest(firmware=firmware):
                device = self.device(firmware=firmware)
                plan = self.preview(device, "create", f"{endpoint}+Out2")
                self.assertEqual(plan["members"], ["Out2", endpoint])
                reply = self.apply(device, plan)
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(device.writes, [(0x3B, 3, 2 | 1 << (follower - 2)), (0x3B, follower, 0), (0x12,)])
                invalid = self.cli(device, "--link-edit-preview", "create", "InA+InC")
                self.assertEqual(invalid.returncode, 16)

    def test_fir_v0113p_admission_stops_before_writing(self):
        device = self.device(fir=True)
        device.handshake = RESPONSES
        self.assertEqual(self.cli(device, "--link-edit-preview", "create", "InA+InD").returncode, 15)
        self.assertEqual(device.writes, [])

    def test_running_broker_uses_its_configured_endpoint_for_local_and_https_routes(self):
        for meters_only in (False, True):
            with self.subTest(meters_only=meters_only):
                self.check_service_routes(meters_only)

    def check_service_routes(self, meters_only):
        device = self.device(firmware="DSP408 V0104P")
        with TemporaryDirectory() as directory:
            base = Path(directory)
            socket_path, lock_file = base / "meter.sock", base / "lock"
            command = [*RUNNER, "--meterd", BIND, str(device.server_address[1]), str(lock_file), str(socket_path)]
            if meters_only:
                command.append("--meters-only")
            with subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as broker:
                try:
                    deadline = time.monotonic() + 5
                    while not socket_path.exists() and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertTrue(socket_path.exists())
                    for _ in range(15):
                        status, banks = self.cgi(device, base, "link-edit-capabilities", broker=socket_path)
                        if status != 503:
                            break
                        time.sleep(0.1)
                    self.assertEqual(status, 200, banks)
                    control = [*RUNNER, "--control", str(lock_file), str(socket_path)]
                    reply = subprocess.run([*control, "link-edit-preview", "create", "Out2+Out8"],
                                           capture_output=True, text=True, timeout=10)
                    status, payload = reply.stdout.split("\n\n", 1)
                    self.assertTrue(status.startswith("Status: 200"), reply.stdout + reply.stderr)
                    plan = json.loads(payload)
                    status, reply = self.cgi(device, base, "link-edit-apply",
                                             {"value": plan["plan"], "arg1": "1"}, broker=socket_path)
                    self.assertEqual(status, 200, reply)
                    self.assertEqual(device.writes, [(0x3B, 5, 130), (0x3B, 11, 0), (0x12,)])
                finally:
                    broker.terminate()
                    broker.wait(6)

    def test_link_editor_archive_uses_meter_service_without_a_cached_fir_sample(self):
        archive = service_archive(b"fixture binary", None, b"certificate", b"key", "$1$abc$test123")
        with tarfile.open(fileobj=io.BytesIO(archive)) as package:
            self.assertEqual(package.extractfile("www/initial-status.json").read(), EMPTY_STATUS_SAMPLE)
            self.assertIn(b"--meters-only", package.extractfile("init.dsp408").read())
            self.assertIn(b"mountLinkEdits", package.extractfile("www/settings-links.js").read())

    def test_sorted_leader_first_and_dissolve_using_a_follower(self):
        device = self.device()
        plan = self.preview(device, "create", "InD+InB+InA")
        self.assertEqual(device.writes, [])
        self.assertEqual(plan["members"], ["InA", "InB", "InD"])
        self.assertEqual(plan["active_slot"], 4)
        reply = self.apply(device, plan)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(device.writes, [(0x3B, 0, 11), (0x3B, 1, 0), (0x3B, 3, 0), (0x12,)])
        self.assertEqual(device.masks()[:4], [11, 0, 4, 0])

        plan = self.preview(device, "dissolve", "InD")
        self.assertEqual(plan["members"], ["InA", "InB", "InD"])
        reply = self.apply(device, plan)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(device.writes[4:], [(0x3B, 0, 1), (0x3B, 1, 2), (0x3B, 3, 8), (0x12,)])
        self.assertEqual(device.masks()[:4], [1, 2, 4, 8])

    def test_resume_after_an_applied_row_loses_its_ack(self):
        device = self.device(fir=True)
        plan = self.preview(device, "create", "Out8+Out2")
        device.fail_ack = 5
        first = self.apply(device, plan)
        self.assertNotEqual(first.returncode, 0)
        self.assertEqual(device.writes, [(0x3B, 5, 130)])
        second = self.apply(device, plan)
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(device.writes, [(0x3B, 5, 130), (0x3B, 11, 0), (0x12,)])
        third = self.apply(device, plan)
        self.assertEqual(third.returncode, 0, third.stderr)
        self.assertEqual(device.writes[3:], [(0x12,)])

    def test_stale_slot_settings_endpoint_and_missing_confirmation_never_write(self):
        device = self.device()
        plan = self.preview(device, "create", "InA+InD")
        no_confirmation = self.cli(device, "--link-edit-apply", plan["plan"], "yes")
        self.assertEqual(no_confirmation.returncode, 2)
        different_device = self.device()
        self.assertNotEqual(self.apply(different_device, plan).returncode, 0)
        self.assertEqual(different_device.writes, [])
        device.slot += 1
        self.assertNotEqual(self.apply(device, plan).returncode, 0)
        device.slot -= 1
        device.configuration[123] ^= 1
        self.assertNotEqual(self.apply(device, plan).returncode, 0)
        self.assertEqual(device.writes, [])

    def test_preset_switch_at_session_confirmation_invalidates_final_link_snapshot(self):
        device = self.device()
        plan = self.preview(device, "create", "InA+InD")
        device.switch_slot_on_finish = True
        result = self.apply(device, plan)
        self.assertEqual(result.returncode, 18)
        self.assertEqual(device.writes, [(0x3B, 0, 9), (0x3B, 3, 0), (0x12,)])
        self.assertFalse(result.stdout)
        self.assertEqual(self.apply(device, plan).returncode, 16)
        self.assertEqual(len(device.writes), 3)

    def test_both_banks_are_checked_before_another_row(self):
        device = self.device()
        plan = self.preview(device, "create", "InA+InD")
        device.changed_mask = True
        self.assertNotEqual(self.apply(device, plan).returncode, 0)
        self.assertEqual(device.writes, [(0x3B, 0, 9)])

    def test_tap_limit_includes_both_banks(self):
        device = self.device(fir=True)
        struct.pack_into("<H", device.configuration, 142, 1024)
        # Generator Out1 counts 256 + 32 * 56 = 2048.
        struct.pack_into("<H", device.configuration, 586, 1)
        device.configuration[596] = 1
        struct.pack_into("<H", device.configuration, 602, 56)
        plan = self.preview(device, "create", "InA+InD")
        self.assertEqual(plan["fir_taps"], 4096)
        struct.pack_into("<H", device.configuration, 280, 1)
        rejected = self.cli(device, "--link-edit-preview", "create", "InA+InD")
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("4096", rejected.stderr)
        self.assertEqual(device.writes, [])


if __name__ == "__main__":
    unittest.main()
