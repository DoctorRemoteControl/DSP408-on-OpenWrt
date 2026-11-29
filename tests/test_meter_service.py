"""Exercise the persistent meter connection and its handoff to a CGI command."""

import array
import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest

from api_contract import reject_non_json_number, validate_response
from test_info import (METER_REQUEST, METER_RESPONSE, REQUESTS, RUNNER,
                       V0104_METER_RESPONSE, V0104_RESPONSES, V0115P_METERS, V0115P_RESPONSES,
                       compact_crossover_data, compact_crossover_frames, compact_v0104_handshake,
                       v0104_block_response, with_checksum)
from test_web import HOST, ORIGIN
from web_mock import PreviewConnection, PreviewDSP


class MeterConnection(PreviewConnection):
    # Let the worker close an idle session before the fixture's own socket timeout.
    timeout = 10

    def handle(self):
        if self.server.connections <= self.server.silent_handshakes:
            # Consume the first command but leave it unanswered until the client times out.
            if self.read_frame() is not None:
                self.rfile.read(1)
            return
        if self.server.connections == 1 and self.server.first_handshake_delay:
            time.sleep(self.server.first_handshake_delay)
        super().handle()


class LoanExpiryConnection(MeterConnection):
    timeout = 40


class CountingDSP(PreviewDSP):
    def __init__(self, address=HOST):
        super().__init__((address, 0))
        self.RequestHandlerClass = MeterConnection
        self.connections = 0
        self.disconnections = 0
        self.measurements = 0
        self.block_reads = 0
        self.session_checks = 0
        self.connection = None
        self.silent_handshakes = 0
        self.first_handshake_delay = 0.0
        self.close_on_measurement = None
        self.v0104 = False
        self.v0115p = False
        self.compact_firmware = None
        self.classic_p_firmware = None
        self.compact_crossover = None
        self.v0104_meter = V0104_METER_RESPONSE
        self.silent_v0104_blocks = False

    def get_request(self):
        connection = super().get_request()
        self.connection = connection[0]
        self.connections += 1
        return connection

    def close_request(self, connection):
        super().close_request(connection)
        self.disconnections += 1

    def reply(self, frame):
        if frame[5] == 0x27:
            self.block_reads += 1
        if frame[5:-3] == b"\x12":
            self.session_checks += 1
        if self.compact_crossover is not None and frame[5] == 0x27:
            return compact_crossover_frames(self.compact_crossover, (frame[6],))[0]
        if self.classic_p_firmware:
            if frame in REQUESTS:
                return compact_v0104_handshake(self.classic_p_firmware)[REQUESTS.index(frame)]
            if frame[5] == 0x27:
                return v0104_block_response(frame[6], 50)
        if self.compact_firmware and frame in REQUESTS:
            return compact_v0104_handshake(self.compact_firmware)[REQUESTS.index(frame)]
        if self.compact_firmware in ("DSP206 V0104", "DSP206 V0104P") and frame[5] == 0x27:
            index = frame[6]
            return v0104_block_response(index, 28 if index == 0x12 else 50)
        if self.v0104 and frame[5] == 0x27:
            return b"" if self.silent_v0104_blocks else v0104_block_response(frame[6], 50)
        if self.v0104 and frame != METER_REQUEST:
            return V0104_RESPONSES[REQUESTS.index(frame)] if frame in REQUESTS else None
        if self.v0115p and frame != METER_REQUEST:
            return V0115P_RESPONSES[REQUESTS.index(frame)] if frame in REQUESTS else None
        if frame != METER_REQUEST:
            return super().reply(frame)
        self.measurements += 1
        if self.measurements == self.close_on_measurement:
            return None
        if self.v0104 or self.compact_firmware or self.classic_p_firmware:
            return self.v0104_meter
        if self.v0115p:
            return V0115P_METERS
        reply = bytearray(METER_RESPONSE[:-1])
        reply[6:9] = (14900 + 21 * self.measurements).to_bytes(2, "little") + b"\x00"
        sample = with_checksum(reply)
        return sample * 2 if self.measurements == 1 else sample


class MeterServiceTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="dsp408-meter-")
        self.addCleanup(temporary.cleanup)
        self.socket = Path(temporary.name) / "meter.sock"
        self.lock = Path(temporary.name) / "dsp.lock"
        self.fixture = CountingDSP()
        thread = threading.Thread(target=self.fixture.serve_forever,
                                  kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(self.fixture.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.fixture.shutdown)
        self.target = [HOST, str(self.fixture.server_address[1])]

    def wait_for(self, condition, message, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.02)
        self.fail(message)

    def wait_for_sync(self, reads):
        def synchronized():
            if self.fixture.block_reads != reads or self.fixture.session_checks < reads // 32:
                return False
            with self.lock.with_suffix(".lock.manual").open("wb") as priority:
                try:
                    fcntl.flock(priority, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return False
            return True

        self.wait_for(synchronized, f"Worker did not finish reading {reads} configuration blocks")

    def start_worker(self, *, synchronize=False):
        errors = tempfile.TemporaryFile()
        self.addCleanup(errors.close)
        options = [] if synchronize else ["--meters-only"]
        worker = subprocess.Popen([*RUNNER, "--meterd", *self.target, str(self.lock), str(self.socket), *options],
                                  stdout=subprocess.DEVNULL, stderr=errors)

        def stop_worker():
            worker.terminate()
            try:
                worker.wait(timeout=3)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=3)
        self.addCleanup(stop_worker)
        self.wait_for(lambda: worker.poll() is not None or self.socket.is_socket(),
                      "Meter daemon did not initialize its socket")
        if worker.poll() is not None:
            errors.seek(0)
            self.fail(errors.read().decode(errors="replace"))
        return worker

    def cgi(self, operation, expected=200, body=None):
        env = dict(os.environ, REQUEST_METHOD="GET", PATH_INFO=f"/v1/{operation}", QUERY_STRING="")
        if body is not None:
            env.update(REQUEST_METHOD="POST", QUERY_STRING="", HTTP_ORIGIN=ORIGIN,
                       CONTENT_TYPE="application/x-www-form-urlencoded",
                       CONTENT_LENGTH=str(len(body.encode())))
        result = subprocess.run([*RUNNER, "--cgi", *self.target, ORIGIN, str(self.lock), str(self.socket)],
                                text=True, input=body or "", capture_output=True, env=env, timeout=9)
        headers, separator, response = result.stdout.partition("\n\n")
        self.assertTrue(separator, f"Missing HTTP headers: {result.stderr}")
        self.assertIn(f"Status: {expected} ", headers, result.stdout)
        self.assertIn("no-store", headers)
        payload = json.loads(response, parse_constant=reject_non_json_number)
        validate_response(env["REQUEST_METHOD"].lower(), operation, expected, payload)
        return payload

    def test_measurements_reuse_tcp_and_yield_to_a_confirmed_write(self):
        self.start_worker()
        self.assertEqual(self.fixture.connections, 0)
        self.cgi("refresh-status", expected=503)
        self.assertEqual(self.fixture.connections, 0)

        first = self.cgi("live-meters")
        self.assertEqual(first["firmware"], "FIR408 V0113P")
        self.assertEqual(len(first["channels"]), 12)
        time.sleep(0.3)
        second = self.cgi("live-meters")
        self.assertNotEqual(second["channels"][0]["level_db"], first["channels"][0]["level_db"])
        self.assertEqual(self.fixture.connections, 1)
        self.assertEqual(self.fixture.measurements, 2)

        self.assertTrue(self.cgi("gain", body="channel=Out8&value=-14.12")["ok"])
        self.assertEqual(self.fixture.connections, 2)
        self.assertGreaterEqual(self.fixture.disconnections, 1)
        third = self.cgi("live-meters")
        self.assertNotEqual(third["channels"][0]["level_db"], second["channels"][0]["level_db"])
        self.assertEqual(self.fixture.connections, 3)
        self.assertEqual(self.fixture.measurements, 3)
        self.assertEqual(self.fixture.session_checks, 0)

        self.wait_for(lambda: self.fixture.disconnections == 3, "Idle meter session stayed open", timeout=6)
        self.assertEqual(self.fixture.measurements, 3, "Idle worker requested an unsolicited measurement")

    def test_v0104_direct_and_live_meter_routes_share_the_read_only_profile(self):
        self.fixture.v0104 = True
        direct = self.cgi("meters")
        self.assertEqual(direct["firmware"], "DSP408 V0104")
        self.assertEqual(direct["channels"][0]["level_db"], -31.88)
        self.assertIsNone(direct["channels"][2]["level_db"])
        self.assertEqual([channel["clip"] for channel in direct["channels"]],
                         [False, False, None, None] + [False] * 8)
        self.assertIs(direct["channels"][-1]["output_dynamics"]["overview_indicator"], True)

        self.start_worker()
        self.assertEqual(self.cgi("live-meters"), direct)
        self.wait_for(lambda: self.fixture.measurements == 2, "Meter daemon did not request its first sample")
        time.sleep(0.3)
        self.assertEqual(self.cgi("live-meters"), direct)
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 3)
        self.assertEqual(self.fixture.block_reads, 3)
        self.assertEqual(self.fixture.session_checks, 0)

    def test_v0104_live_meter_publishes_sample_when_gate_read_times_out(self):
        self.fixture.v0104 = True
        self.fixture.silent_v0104_blocks = True
        self.start_worker()
        reading = self.cgi("live-meters")
        self.assertEqual(reading["channels"][0]["editor_level_db"], -31.88)
        self.assertIs(reading["channels"][-1]["limiter_active"], True)
        self.assertIsNone(reading["channels"][-1]["output_dynamics"]["overview_indicator"])
        self.assertEqual(self.fixture.measurements, 1)
        self.assertEqual(self.fixture.block_reads, 1)
        self.wait_for(lambda: self.fixture.disconnections == 1, "Timed-out configuration session stayed open")

        self.fixture.silent_v0104_blocks = False
        recovered = self.cgi("live-meters")
        self.assertIs(recovered["channels"][-1]["output_dynamics"]["overview_indicator"], True)
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 2)
        self.assertEqual(self.fixture.block_reads, 2)

    def test_compact_meter_service_preserves_the_profile_and_physical_channels(self):
        self.fixture.compact_firmware = "DSP206 V0104"
        direct = self.cgi("meters")
        self.assertEqual(direct["firmware"], "DSP206 V0104")
        self.assertEqual([row["id"] for row in direct["channels"]],
                         ["InA", "InB", "Out1", "Out2", "Out3", "Out4", "Out5", "Out6"])
        self.start_worker()
        self.assertEqual(self.cgi("live-meters"), direct)
        self.assertTrue(all(row["output_dynamics"]["overview_indicator"] is False for row in direct["channels"][2:]))
        self.assertEqual(self.fixture.block_reads, 0)
        self.assertEqual(self.fixture.session_checks, 0)

    def test_compact_crossover_http_uses_a_direct_session_alongside_the_meters_only_daemon(self):
        self.fixture.classic_p_firmware = "DSP206 V0104P"
        self.fixture.compact_crossover = compact_crossover_data(6)
        self.start_worker()
        before = self.cgi("live-meters")
        self.assertEqual(self.fixture.connections, 1)
        self.assertEqual(self.fixture.block_reads, 0)

        result = self.cgi("crossovers-json")
        self.assertEqual(result["firmware"], before["firmware"])
        self.assertEqual([row["channel"] for row in result["inputs"]], ["InA", "InB"])
        self.assertEqual(result["outputs"][-1]["channel"], "Out6")
        self.assertNotIn("settings_version", result)
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.block_reads, 8)
        self.assertEqual(self.cgi("live-meters"), before)

    def test_v0104p_live_service_preserves_exact_identity_and_combined_limit(self):
        self.start_worker()
        for index, (name, inputs, outputs) in enumerate((
            ("DSP204 V0104P", 2, 4), ("DSP206 V0104P", 2, 6), ("DSP408 V0104P", 4, 8),
        ), start=1):
            with self.subTest(firmware=name):
                self.fixture.classic_p_firmware = name
                self.fixture.v0104_meter = with_checksum(
                    V0104_METER_RESPONSE[:42] + b"\x01\x00" + V0104_METER_RESPONSE[44:-1]
                )
                direct = self.cgi("meters")
                self.assertEqual(direct["firmware"], name)
                channel_ids = ["InA", "InB", "InC", "InD"][:inputs] + [f"Out{i}" for i in range(1, outputs + 1)]
                self.assertEqual([row["id"] for row in direct["channels"]], channel_ids)
                self.assertEqual(direct["channels"][0]["editor_level_db"], -31.88)
                self.assertIs(direct["channels"][inputs]["limiter_active"], False)
                self.assertIs(direct["channels"][inputs]["output_dynamics"]["overview_indicator"], True)
                self.assertEqual(self.cgi("live-meters"), direct)
                self.assertEqual(self.fixture.measurements, 2 * index)
                self.assertEqual(self.fixture.block_reads, 2 * index)

    def test_v0115p_meter_only_service_shares_the_native_read_only_profile(self):
        self.fixture.v0115p = True
        direct = self.cgi("meters")
        self.assertEqual(direct["firmware"], "FIR408 V0115P")
        self.assertEqual(len(direct["channels"]), 12)
        self.assertEqual(direct["channels"][0]["editor_level_db"], -3.0)
        self.assertIsNone(direct["channels"][1]["clip"])
        self.assertIs(direct["channels"][2]["clip"], True)
        self.start_worker()
        self.assertEqual(self.cgi("live-meters"), direct)
        self.assertEqual(self.fixture.block_reads, 0)
        self.assertEqual(self.fixture.session_checks, 0)

    def test_compact_dump_route_matches_the_dsp206_schema(self):
        for index, firmware in enumerate(("DSP206 V0104", "DSP206 V0104P"), 1):
            with self.subTest(firmware=firmware):
                self.fixture.compact_firmware = firmware
                dump = self.cgi("dump")
                self.assertEqual(dump["summary"]["blocks_total"], 19)
                self.assertEqual(dump["blocks"][-1]["len"], 33)
                self.assertEqual(self.fixture.block_reads, 19 * index)

    def test_compact_meter_response_schema_checks_physical_channel_ids(self):
        for firmware, output_count in (("DSP204 V0104", 4), ("DSP206 V0104", 6),
                                       ("DSP204 V0104P", 4), ("DSP206 V0104P", 6)):
            ids = ["InA", "InB", *(f"Out{n}" for n in range(1, output_count + 1))]
            channels = [{"id": channel, "level_db": None, "limiter_active": None, "clip": None}
                        for channel in ids]
            for operation in ("meters", "live-meters"):
                validate_response("get", operation, 200, {"firmware": firmware, "channels": channels})
                for invalid in ("InC", "Out8", "InB"):
                    with self.subTest(firmware=firmware, operation=operation, invalid=invalid):
                        malformed = [dict(channels[0], id=invalid), *channels[1:]]
                        with self.assertRaises(AssertionError):
                            validate_response("get", operation, 200, {"firmware": firmware, "channels": malformed})

    def test_status_falls_back_with_missing_or_legacy_worker(self):
        self.assertFalse(self.cgi("live-meters", expected=503)["ok"])
        self.assertEqual(self.fixture.connections, 0)
        status = self.cgi("status")
        self.assertEqual(status["firmware"], "FIR408 V0113P")
        self.assertEqual(self.fixture.connections, 1)
        self.start_worker()
        legacy = self.cgi("status")
        self.assertEqual(legacy["firmware"], status["firmware"])
        self.assertEqual(legacy["channels"][0]["gain_db"], status["channels"][0]["gain_db"])
        self.assertNotEqual(legacy["channels"][0]["level_db"], status["channels"][0]["level_db"])
        self.assertEqual(self.fixture.measurements, 2)
        self.assertEqual(self.fixture.connections, 2)

    def test_live_meters_retry_once_after_a_handshake_timeout(self):
        self.fixture.silent_handshakes = 1
        self.start_worker()
        self.assertEqual(len(self.cgi("live-meters")["channels"]), 12)
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 1)

    def test_live_meters_allow_a_slow_first_handshake(self):
        self.fixture.first_handshake_delay = 1.8
        self.start_worker()
        self.assertEqual(len(self.cgi("live-meters")["channels"]), 12)
        self.assertEqual(self.fixture.connections, 1)

    def test_live_meters_reconnect_after_a_lost_sample(self):
        self.fixture.close_on_measurement = 2
        self.start_worker()
        first = self.cgi("live-meters")
        time.sleep(0.3)
        next_sample = self.cgi("live-meters")
        self.assertNotEqual(next_sample["channels"][0]["level_db"], first["channels"][0]["level_db"])
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 3)

    def test_live_meters_stop_after_two_failed_handshakes(self):
        self.fixture.silent_handshakes = 2
        self.start_worker()
        self.assertFalse(self.cgi("live-meters", expected=503)["ok"])
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 0)

    def test_live_meters_do_not_connect_while_the_manual_lock_is_held(self):
        self.start_worker()
        with self.lock.with_suffix(".lock.manual").open("wb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            reply = self.cgi("live-meters", expected=503)
        self.assertIn("busy", reply["error"])
        self.assertEqual(self.fixture.connections, 0)

    def test_sync_session_persists_without_repeating_full_reads(self):
        self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        time.sleep(4.2)  # Longer than the legacy metering idle timeout.
        self.assertEqual(self.fixture.disconnections, 0)
        self.assertEqual(self.fixture.block_reads, 32)
        self.assertEqual(self.fixture.measurements, 0)
        with self.lock.with_suffix(".lock.manual").open("wb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            reply = self.cgi("status", expected=503)
            self.assertIn("busy", reply["error"])
            self.assertEqual(self.fixture.measurements, 0)
        self.assertEqual(len(self.cgi("live-meters")["channels"]), 12)
        self.assertEqual(self.fixture.connections, 1)

    def test_sync_session_reconnects_and_reads_configuration_after_a_lost_sample(self):
        self.fixture.close_on_measurement = 1
        self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        self.cgi("live-meters", expected=503)
        self.wait_for_sync(64)
        self.assertEqual(len(self.cgi("live-meters")["channels"]), 12)
        self.assertEqual(self.fixture.connections, 2)

    def test_sync_session_reconnects_after_idle_peer_shutdown(self):
        self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        self.fixture.connection.shutdown(socket.SHUT_RDWR)
        self.wait_for_sync(64)
        self.assertEqual(self.fixture.connections, 2)
        self.assertEqual(self.fixture.measurements, 0)

    def receive_loan(self, control):
        control.settimeout(2)
        control.connect(str(self.socket))
        control.sendall(b"B")
        self.assertEqual(control.recv(1), b"\x00")
        descriptors = array.array("i")
        _, ancillary, _, _ = control.recvmsg(789, socket.CMSG_SPACE(2 * descriptors.itemsize))
        for level, kind, data in ancillary:
            if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                descriptors.frombytes(data)
        for fd in descriptors:
            self.addCleanup(os.close, fd)
        self.assertEqual(len(descriptors), 2)
        return descriptors[0]

    def test_abandoned_loan_revokes_the_descriptor_and_respects_manual_priority(self):
        self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        with self.lock.with_suffix(".lock.manual").open("wb") as priority:
            fcntl.flock(priority, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.cgi("gain", expected=503, body="channel=Out8&value=-14.12")
            self.assertEqual(self.fixture.connections, 1)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
            self.receive_loan(control)
            self.assertIn("busy", self.cgi("live-meters", expected=503)["error"])

        # Closing the control channel revokes all copies of the loaned TCP socket.
        self.wait_for(lambda: self.fixture.disconnections == 1, "Abandoned loan kept the old DSP session alive")
        self.wait_for_sync(64)
        self.assertEqual(self.fixture.connections, 2)

    def test_expired_loan_releases_priority_before_the_borrower_exits(self):
        self.fixture.RequestHandlerClass = LoanExpiryConnection
        self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
            loan_fd = self.receive_loan(control)
            with self.lock.with_suffix(".lock.manual").open("wb") as priority:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(priority, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.wait_for(lambda: self.fixture.connections == 2, "Expired loan blocked reconnection", timeout=29)
            self.wait_for_sync(64)
            self.assertEqual(len(self.cgi("live-meters")["channels"]), 12)
            with socket.fromfd(loan_fd, socket.AF_INET, socket.SOCK_STREAM) as loan:
                with self.assertRaises(BrokenPipeError):
                    loan.sendall(METER_REQUEST)
            with self.assertRaises(BrokenPipeError):
                control.sendall(b"C")

    def test_broker_crash_leaves_manual_priority_with_its_live_borrower(self):
        worker = self.start_worker(synchronize=True)
        self.wait_for_sync(32)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as control:
            self.receive_loan(control)
            worker.kill()
            worker.wait(timeout=3)
            with self.lock.with_suffix(".lock.manual").open("wb") as priority:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(priority, fcntl.LOCK_EX | fcntl.LOCK_NB)


if __name__ == "__main__":
    unittest.main()
