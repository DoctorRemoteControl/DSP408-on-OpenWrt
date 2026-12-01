"""Exercise the normal CLI against simulated hidraw system calls and DSP reports."""

import json
import fcntl
import os
from pathlib import Path
import shlex
import socket
from struct import pack_into
import subprocess
import tempfile
import time
import unittest

from api_contract import validate_response
from test_info import (
    ACK, ACTIVE_SLOT_REQUEST, BLOCKS, METER_REQUEST, METER_RESPONSE, PRESET_FLAGS_REQUEST, REQUESTS, RESPONSES,
    active_slot_response, SESSION_CONFIRM_REQUEST, preset_write_request, preset_rename_request, preset_details_ack,
    RUNNER as TCP_RUNNER, STATUS_BLOCK_INDICES,
    V0104_BLOCKS, V0104_CROSSOVER_INDICES, V0104_METER_RESPONSE, V0104_RESPONSES, block_request,
    compact_crossover_data, compact_crossover_frames, compact_v0104_handshake,
    configuration_frame, preset_flags_response, preset_request, preset_response, v0104_crossover_blocks,
    v0104p_settings_exchanges, V0104P_SETTINGS_INDICES,
    COMPACT_LINK_PROFILES, FIR408_LINK_HANDSHAKES, compact_link_exchanges, fir408_link_exchanges, v0104_link_exchanges,
    DSP408_TONE_BLOCK, V0104_TONE_READING, V0104P_TONE_HANDSHAKE, V0104P_TONE_READING, with_checksum,
)


RUNNER = shlex.split(os.environ.get("DSP408_USB_TEST_RUNNER", "./build/usb/test-dsp408-hidraw"))
DEVICE = "/dev/hidraw999999991"
ORIGIN = "http://192.0.2.1:8080"


class UsbTransportTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="dsp408-usb-test-")
        self.addCleanup(directory.cleanup)
        self.lock = Path(directory.name) / "dsp.lock"
        self.meter_socket = Path(directory.name) / "meter.sock"

    def run_usb(self, options=(), exchanges=(), bad_descriptor=False, *, suffix=(), env_extra=None, body=None,
                path=DEVICE):
        host, device = socket.socketpair(type=socket.SOCK_DGRAM)
        with host, device:
            device.settimeout(2)
            env = dict(os.environ, DSP408_TEST_HIDRAW_FD=str(host.fileno()))
            env.update(env_extra or {})
            if bad_descriptor:
                env["DSP408_TEST_HIDRAW_BAD_DESCRIPTOR"] = "1"
            with subprocess.Popen(
                [*RUNNER, *options, "--usb-device", path, *suffix],
                env=env, pass_fds=(host.fileno(),),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            ) as process:
                try:
                    if body is not None:
                        try:
                            with process.stdin as request:
                                request.write(body)
                        except BrokenPipeError:
                            if exchanges:
                                raise
                            # A rejected request can finish before the fixture sends its body.
                        finally:
                            process.stdin = None
                    self.exchange(device, exchanges)
                    out, err = process.communicate(timeout=2)
                    device.setblocking(False)
                    with self.assertRaises(BlockingIOError, msg="Unexpected USB request"):
                        device.recv(256)
                    return process.returncode, out, err
                except BaseException:
                    process.kill()
                    raise

    def exchange(self, device, exchanges):
        for request, responses in exchanges:
            self.assertEqual(device.recv(256), b"\0" + request.ljust(64, b"\0"))
            for response in responses:
                device.send(response.ljust(64, b"\xa5"))

    def cgi_args(self, has_meter_socket=False):
        args = [ORIGIN, str(self.lock)]
        if has_meter_socket:
            args.append(str(self.meter_socket))
        return args

    def cgi_environment(self, operation, body=None, query=""):
        env = dict(PATH_INFO=operation, QUERY_STRING=query, REQUEST_METHOD="GET")
        if body is not None:
            env.update(REQUEST_METHOD="POST", HTTP_ORIGIN=ORIGIN,
                       CONTENT_TYPE="application/x-www-form-urlencoded", CONTENT_LENGTH=str(len(body)))
        return env

    def cgi(self, operation, expected=200, exchanges=(), *, has_meter_socket=False, body=None, query=""):
        status, out, err = self.run_usb(("--cgi",), exchanges, suffix=self.cgi_args(has_meter_socket),
                                        env_extra=self.cgi_environment(operation, body, query), body=body)
        self.assertEqual(status, 0, err)
        return self.assert_cgi_response(out, expected)

    def assert_cgi_response(self, output, expected):
        headers, separator, body = output.partition("\n\n")
        self.assertTrue(separator, output)
        self.assertIn(f"Status: {expected} ", headers, output)
        return json.loads(body)

    def test_identifies_firmware_with_report_padding(self):
        status, out, err = self.run_usb(exchanges=handshake())
        self.assertEqual(status, 0, err)
        self.assertEqual(out, "DSP: FIR408 V0113P\n")

    def test_dump_uses_the_declared_report_length_and_checks_reply_identity(self):
        exchanges = handshake()
        for index, frame in BLOCKS.items():
            replies = [frame]
            if index == 0:
                replies = [b"unrelated", BLOCKS[1], frame[:-1] + bytes([frame[-1] ^ 1]), frame]
            exchanges.append((block_request(index), replies))
        status, out, err = self.run_usb(("--dump",), exchanges)
        self.assertEqual(status, 0, err)
        blocks = json.loads(out)["blocks"]
        self.assertEqual([bytes.fromhex(block["raw_hex"]) for block in blocks], list(BLOCKS.values()))

    def test_stable_usb_alias_accepts_only_a_hidraw_target(self):
        alias = "/dev/dsp408/stage-test"
        result, output, error = self.run_usb(("--meters-json",), handshake() + [(METER_REQUEST, [METER_RESPONSE])],
                                             path=alias, env_extra={"DSP408_TEST_USB_ALIAS_TARGET": DEVICE})
        self.assertEqual(result, 0, error)
        self.assertEqual(json.loads(output)["firmware"], "FIR408 V0113P")
        for target in ("../hidraw999999991", "/dev/null"):
            with self.subTest(target=target):
                result, _, error = self.run_usb(("--meters-json",), path=alias,
                                               env_extra={"DSP408_TEST_USB_ALIAS_TARGET": target})
                self.assertEqual(result, 1)
                self.assertIn("USB alias must point to an absolute /dev/hidrawN path", error)

    def test_reads_meters_as_json(self):
        status, out, err = self.run_usb(("--meters-json",), handshake() + [(METER_REQUEST, [METER_RESPONSE])])
        self.assertEqual(status, 0, err)
        self.assertEqual(len(json.loads(out)["channels"]), 12)

    def test_dumps_all_v0104_blocks_including_the_short_final_block(self):
        exchanges = handshake(V0104_RESPONSES)
        exchanges += [(block_request(index), [frame]) for index, frame in enumerate(V0104_BLOCKS)]
        status, out, err = self.run_usb(("--dump",), exchanges)
        self.assertEqual(status, 0, err)
        blocks = json.loads(out)["blocks"]
        self.assertEqual(tuple(bytes.fromhex(block["raw_hex"]) for block in blocks), V0104_BLOCKS)

    def test_checked_mini_link_plans_are_bound_to_hid_interface_and_use_leader_first(self):
        def configure():
            config = bytearray(480)
            for channel in range(4):
                pack_into("<H", config, 38 + 24 * channel, 1 << channel)
                pack_into("<H", config, 184 + 74 * channel, 1 << channel)
            return config

        def snapshot(config):
            slot = (ACTIVE_SLOT_REQUEST, [active_slot_response(3)])
            return [slot, *mini_status_reads(config, range(10)), slot]

        def write_row(selector, mask, ack=ACK):
            body = bytes((3, 0x3B, selector, mask))
            return (with_checksum(b"\x10\x02\x00\x01" + body + b"\x10\x03"), [ack])

        def read_masks(config):
            return mini_status_reads(config, (0, 1, 1, 2, 3, 5, 6, 8))

        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                init = handshake(mini_handshake(firmware))
                config = configure()
                code, out, err = self.run_usb(("--link-edit-preview", "create", "Out4+Out1"),
                                              init + snapshot(config))
                self.assertEqual(code, 0, err)
                plan = json.loads(out)
                self.assertEqual(plan["members"], ["Out1", "Out4"])
                apply = ("--link-edit-apply", plan["plan"], "--confirm")
                code, _, err = self.run_usb(apply, init + snapshot(config),
                                            env_extra={"DSP408_TEST_HIDRAW_PHYS": "usb-other/input0"})
                self.assertEqual(code, 16, err)
                self.assertEqual(self.run_usb(("--link-edit-apply", plan["plan"], "yes"))[0], 2)

                slot = (ACTIVE_SLOT_REQUEST, [active_slot_response(3)])
                first = bytearray(config)
                pack_into("<H", first, 184, 9)
                after = bytearray(first)
                pack_into("<H", after, 184 + 74 * 3, 0)
                invalid_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 FF 10 03"))
                code, _, err = self.run_usb(apply, init + snapshot(config) + [slot, write_row(4, 9, invalid_ack)])
                self.assertEqual(code, 18, err)
                renamed = bytearray(first)
                renamed[334] = ord("N")
                code, _, err = self.run_usb(apply, init + snapshot(renamed))
                self.assertEqual(code, 16, err)

                # The DSP has accepted the leader row and copied its configuration despite the invalid ACK.
                # Resume from that exact prefix and accept a changed follower gain as part of the native copy.
                pack_into("<H", first, 400, 225)
                pack_into("<H", after, 400, 225)
                code, out, err = self.run_usb(apply, init + snapshot(first) + [slot, write_row(7, 0)] +
                                              read_masks(after) + [
                                                  slot, (SESSION_CONFIRM_REQUEST, [ACK])
                                              ] + snapshot(after))
                self.assertEqual(code, 0, err)
                self.assertTrue(json.loads(out)["ok"])
                self.cgi("/v1/link-edit-apply", expected=403, body=f"value={plan['plan']}&arg1=1")

        for identity in (V0104_RESPONSES, mini_handshake("4x4MINI V010 ")):
            code, _, err = self.run_usb(("--link-edit-preview", "create", "InA+InD"), handshake(identity))
            self.assertEqual(code, 15, err)

    def test_link_groups_over_usb_cli_and_cgi(self):
        for firmware in ("DSP408 V0104", "DSP408 V0104P", *FIR408_LINK_HANDSHAKES):
            with self.subTest(firmware=firmware):
                frames = (fir408_link_exchanges(firmware) if firmware in FIR408_LINK_HANDSHAKES
                          else v0104_link_exchanges(firmware=firmware))
                exchanges = [(request, [reply]) for request, reply in frames]
                status, out, err = self.run_usb(("--links-json",), exchanges)
                self.assertEqual(status, 0, err)
                result = json.loads(out)
                self.assertEqual(result["firmware"], firmware)
                self.assertEqual(result["inputs"][-1]["owner"], "InA")
                self.assertEqual(result["outputs"][-1]["members"], ["Out2", "Out8"])
                self.assertEqual(self.cgi("/v1/links-json", exchanges=exchanges), result)
                validate_response("get", "links-json", 200, result)

    def test_compact_link_groups_over_usb_cli_and_cgi(self):
        for firmware, count in COMPACT_LINK_PROFILES.items():
            with self.subTest(firmware=firmware):
                exchanges = [(request, [reply]) for request, reply in compact_link_exchanges(firmware)]
                status, out, err = self.run_usb(("--links-json",), exchanges)
                self.assertEqual(status, 0, err)
                result = json.loads(out)
                self.assertEqual(result["firmware"], firmware)
                self.assertEqual([row["channel"] for row in result["inputs"]], ["InA", "InB"])
                self.assertEqual(len(result["outputs"]), count)
                self.assertEqual(result["outputs"][-1]["members"], ["Out2", f"Out{count}"])
                self.assertEqual(self.cgi("/v1/links-json", exchanges=exchanges), result)
                validate_response("get", "links-json", 200, result)

    def test_reads_v0104_meters_with_the_classic_level_scale(self):
        for identity in ("DSP408 V0104", "DSP408 V0104P"):
            with self.subTest(firmware=identity):
                exchanges = handshake(compact_v0104_handshake(identity)) + [
                    (METER_REQUEST, [V0104_METER_RESPONSE]), (block_request(27), [V0104_BLOCKS[27]]),
                ]
                status, out, err = self.run_usb(("--meters-json",), exchanges)
                self.assertEqual(status, 0, err)
                result = json.loads(out)
                self.assertEqual(result["firmware"], identity)
                self.assertEqual([row["level_db"] for row in result["channels"]],
                                 [-31.88, -140.0, None, None, 0.0] + [-140.0] * 7)
                self.assertIs(result["channels"][-1]["output_dynamics"]["overview_indicator"], True)

    def test_v0104p_usb_allows_identity_but_stops_before_config_dump(self):
        exchanges = handshake(compact_v0104_handshake("DSP204 V0104P"))
        status, out, err = self.run_usb(exchanges=exchanges)
        self.assertEqual(status, 0, err)
        self.assertEqual(out, "DSP: DSP204 V0104P\n")
        status, out, err = self.run_usb(("--dump",), exchanges)
        self.assertNotEqual(status, 0, err)
        self.assertEqual(out, "")

    def test_mini_usb_meters_use_unsigned_q27_and_aggregate_indicators(self):
        for name in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=name):
                setup = mini_handshake(name)
                meter = mini_meter(0x8b, 0, 1)
                blocks = []
                for block, offset, ratio in ((3, 20, 7), (4, 44, 0), (7, 42, 2)):
                    values = bytearray(50)
                    values[offset] = ratio
                    blocks.append((block_request(block), [configuration_frame(block, values)]))
                exchanges = handshake(setup) + [(METER_REQUEST, [meter]), *blocks]
                status, output, error = self.run_usb(("--meters-json",), exchanges)
                self.assertEqual(status, 0, error)
                reading = json.loads(output)
                self.assertEqual(reading["firmware"], name)
                self.assertIs(reading["input_signal"], False)
                self.assertIs(reading["input_clip"], True)
                rows = reading["channels"]
                self.assertEqual([row["id"] for row in rows],
                                 ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4"])
                self.assertEqual([row["level_db"] for row in rows],
                                 [-16.94, 0.0, -30.10, -282.56, -42.14, -282.56, 25.11, 6.09])
                self.assertEqual([row["editor_level_db"] for row in rows], [row["level_db"] for row in rows])
                self.assertTrue(all(row["clip"] is None and row["limiter_active"] is None for row in rows))
                self.assertEqual([row["output_dynamics"]["compressor_active"] for row in rows[4:]],
                                 [True, True, False, True])
                self.assertEqual([row["output_dynamics"]["overview_indicator"] for row in rows[4:]],
                                 [True, False, False, True])
                self.assertTrue(all(row["output_dynamics"]["limiter_indicator"] is None for row in rows[4:]))

                status, output, error = self.run_usb(("--clip",), handshake(setup) + [(METER_REQUEST, [meter])])
                self.assertEqual(status, 0, error)
                self.assertEqual(output.splitlines(), [f"DSP: {name}", "Inputs CLIP on"])
                status, output, error = self.run_usb(("--meters",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertIn("25.11 dB", output)
                self.assertIn("Inputs SIGNAL off", output)
                self.assertIn("Inputs CLIP on", output)

    def test_mini_usb_preserves_levels_when_optional_fields_are_unavailable(self):
        setup = mini_handshake("4x4MINI V010")
        meter = mini_meter(1, 255, 0)
        wrong_size = configuration_frame(3, bytes(49))
        response = self.cgi("/v1/meters", exchanges=handshake(setup) + [
            (METER_REQUEST, [meter]), (block_request(3), [wrong_size]),
        ])
        self.assertIsNone(response["input_signal"])
        self.assertIs(response["input_clip"], False)
        self.assertIsNone(response["channels"][4]["output_dynamics"]["overview_indicator"])
        self.assertEqual(response["channels"][4]["level_db"], -42.14)

    def test_mini_usb_reads_all_configuration_blocks_over_cli_and_http(self):
        config = bytes((7 * offset + 3) % 256 for offset in range(480))
        blocks = tuple(configuration_frame(index, config[start:start + 50])
                       for index, start in enumerate(range(0, len(config), 50)))
        wrong_source = with_checksum(blocks[0][:2] + b"\x02" + blocks[0][3:-1])
        replies = [(block_request(0), [wrong_source, blocks[1], blocks[0]])]
        replies.extend((block_request(index), [frame]) for index, frame in enumerate(blocks[1:], 1))
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + replies
                status, output, error = self.run_usb(("--dump",), exchanges)
                self.assertEqual(status, 0, error)
                dump = json.loads(output)
                self.assertEqual(dump["summary"], {"blocks_total": 10})
                self.assertEqual([row["read_block_index"] for row in dump["blocks"]], list(range(10)))
                self.assertEqual(tuple(bytes.fromhex(row["raw_hex"]) for row in dump["blocks"]), blocks)
                from_http = self.cgi("/v1/dump", exchanges=exchanges)
                self.assertEqual(from_http, dump)
                validate_response("get", "dump", 200, from_http)

    def test_mini_usb_rejects_the_wrong_final_configuration_block_length(self):
        for firmware, length in (("4x4MINI V010", 29), ("4x4MINIPRO V010", 31)):
            with self.subTest(firmware=firmware, length=length):
                exchanges = handshake(mini_handshake(firmware))
                exchanges += [(block_request(index), [configuration_frame(index, bytes(50))])
                              for index in range(9)]
                exchanges.append((block_request(9), [configuration_frame(9, bytes(length))]))
                status, output, error = self.run_usb(("--dump",), exchanges)
                self.assertEqual(status, 1)
                self.assertEqual(output, "")
                self.assertIn("DSP block 0x09: unexpected block reply length", error)

    def test_mini_usb_reads_channel_gain_phase_mute_and_output_only_delay(self):
        config = bytearray(480)
        for index, (gain, phase) in enumerate(zip((0, 79, 80, 81), (0, 1, 1, 0), strict=True)):
            pack_into("<2H", config, 34 + 24 * index, gain, phase)
        for index, (gain, phase, delay) in enumerate(zip(
                (280, 283, 400, 200), (1, 0, 1, 0), (0, 1, 96, 32640), strict=True)):
            pack_into("<3H", config, 178 + 74 * index, gain, phase, delay)
        pack_into("<2H", config, 408, 0x0005, 0x000A)
        reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                 for index in (0, 1, 2, 3, 5, 6, 8)]
        expected = [
            "InA Gain -60.0 dB Delay n/a Phase normal Mute on",
            "InB Gain -20.5 dB Delay n/a Phase inverted Mute off",
            "InC Gain -20.0 dB Delay n/a Phase inverted Mute on",
            "InD Gain -19.9 dB Delay n/a Phase normal Mute off",
            "Out1 Gain 0.0 dB Delay 0.000 ms Phase inverted Mute off",
            "Out2 Gain 0.3 dB Delay 0.021 ms Phase normal Mute on",
            "Out3 Gain 12.0 dB Delay 2.000 ms Phase inverted Mute off",
            "Out4 Gain -8.0 dB Delay 680.000 ms Phase normal Mute on",
        ]
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                status, output, error = self.run_usb(("--channels",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual([" ".join(line.split()) for line in output.splitlines()],
                                 [f"DSP: {firmware}", *expected])
                response = self.cgi("/v1/channels", exchanges=exchanges)
                self.assertEqual(response, {"text": output})
                validate_response("get", "channels", 200, response)

    def test_mini_usb_rejects_invalid_channel_gain_without_partial_output(self):
        config = bytearray(480)
        pack_into("<H", config, 400, 401)
        reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                 for index in (0, 1, 2, 3, 5, 6, 8)]
        status, output, error = self.run_usb(("--channels",), handshake(mini_handshake("4x4MINI V010")) + reads)
        self.assertEqual(status, 1)
        self.assertEqual(output, "")
        self.assertIn("DSP channel Out4: invalid raw Gain value 401", error)

    def test_mini_usb_reads_all_eight_channel_names_over_cli_and_http(self):
        config = bytearray(480)
        labels = (b'Main L  ', b' A|B\0XYZ', b'HF "A"\\ ', b"01234567",
                  b"Left    ", b"\xe4\x1bABC\0\0\0", bytes(8), b"Sub 4   ")
        for address, label in zip((16, 40, 64, 88, 112, 186, 260, 334), labels, strict=True):
            config[address:address + 8] = label
        expected_names = ["InA Name Main L  ", "InB Name  A|B", 'InC Name HF "A"\\ ',
                          "InD Name 01234567", "Out1 Name Left    ", "Out2 Name ??ABC",
                          "Out3 Name ", "Out4 Name Sub 4   "]
        reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                 for index in (0, 1, 2, 3, 5, 6)]
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                status, output, error = self.run_usb(("--names",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual(output.splitlines(), [f"DSP: {firmware}", *expected_names])
                response = self.cgi("/v1/names", exchanges=exchanges)
                self.assertEqual(response, {"text": output})
                validate_response("get", "names", 200, response)

    def test_mini_usb_reads_matrix_assignments_without_crosspoint_gains(self):
        config = bytearray(480)
        for address, word in ((120, 0xA5F0), (194, 0xA501), (268, 0xA50A), (342, 0xA50F)):
            pack_into("<H", config, address, word)
        reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                 for index in (2, 3, 5, 6)]
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                status, output, error = self.run_usb(("--matrix",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual(output.splitlines(), [f"DSP: {firmware}", "Out1 Route off",
                                                       "Out2 Route InA", "Out3 Route InB+InD",
                                                       "Out4 Route InA+InB+InC+InD"])
                self.assertEqual(self.cgi("/v1/matrix", exchanges=exchanges), {"text": output})
                status, output, error = self.run_usb(("--matrix-json",), exchanges)
                self.assertEqual(status, 0, error)
                matrix = json.loads(output)
                expected = {"firmware": firmware, "outputs": [
                    {"channel": f"Out{index}", "inputs": [
                        {"channel": name, "enabled": name in active, "gain_db": None}
                        for name in ("InA", "InB", "InC", "InD")
                    ]} for index, active in enumerate(((), ("InA",), ("InB", "InD"),
                                                       ("InA", "InB", "InC", "InD")), start=1)
                ]}
                self.assertEqual(matrix, expected)
                self.assertEqual(self.cgi("/v1/matrix-json", exchanges=exchanges), matrix)
                validate_response("get", "matrix-json", 200, matrix)

    def test_mini_usb_rejects_truncated_routing_and_names_without_partial_output(self):
        setup = handshake(mini_handshake("4x4MINIPRO V010"))
        for mode, blocks in (("--names", (0, 1, 2, 3, 5, 6)), ("--matrix-json", (2, 3, 5, 6))):
            with self.subTest(mode=mode):
                reads = [(block_request(index), [configuration_frame(index, bytes(49 if index == 6 else 50))])
                         for index in blocks]
                status, output, error = self.run_usb((mode,), setup + reads)
                self.assertEqual(status, 1, error)
                self.assertEqual(output, "")
                self.assertIn("DSP block 0x06: unexpected block reply length", error)

    def test_mini_usb_channel_status_reads_the_eight_saved_channels_without_meters(self):
        config = mini_status_fixture()
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + mini_status_reads(config)
                status, output, error = self.run_usb(("--channel-status",), exchanges)
                self.assertEqual(status, 0, error)
                result = json.loads(output)
                expected = {"firmware": firmware, "preset_name": "Working", "channels": [
                    {"id": channel, "name": name, "gain_db": gain, "muted": mute, "phase": phase, "delay_ms": delay}
                    for channel, name, gain, mute, phase, delay in (
                        ("InA", " A ", -60.0, True, "normal", None),
                        ("InB", 'L "B"', -20.5, False, "inverted", None),
                        ("InC", "00000008", -20.0, True, "inverted", None),
                        ("InD", "", -19.9, False, "normal", None),
                        ("Out1", " MAIN   ", 0.0, False, "inverted", 0),
                        ("Out2", "??Sub", 0.3, True, "normal", 0.020834),
                        ("Out3", "OUT3", 12.0, False, "inverted", 2),
                        ("Out4", "Sub 4", -8.0, True, "normal", 680),
                    )
                ]}
                self.assertEqual(result, expected)
                self.assertEqual(self.cgi("/v1/channel-status", exchanges=exchanges), expected)
                validate_response("get", "channel-status", 200, expected)
                with self.assertRaises(AssertionError):
                    validate_response("get", "channel-status", 200,
                                      expected | {"channels": [expected["channels"][0] | {"delay_ms": 0},
                                                               *expected["channels"][1:]]})

    def test_mini_usb_status_reuses_settings_blocks_for_meters_and_ratio_gating(self):
        config = mini_status_fixture()
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + mini_status_reads(config)
                metered = [*exchanges, (METER_REQUEST, [mini_meter(0x8f, 1, 0)]),
                           *mini_status_reads(config, (4, 7))]
                status, output, error = self.run_usb(("--status",), metered)
                self.assertEqual(status, 0, error)
                result = json.loads(output)
                self.assertEqual(self.cgi("/v1/status", exchanges=metered), result)
                validate_response("get", "status", 200, result)
                self.assertIs(result["input_signal"], True)
                self.assertIs(result["input_clip"], False)
                rows = result["channels"]
                self.assertEqual([row["level_db"] for row in rows],
                                 [-16.94, 0.0, -30.10, -282.56, -42.14, -282.56, 25.11, 6.09])
                self.assertTrue(all(row["clip"] is None and row["limiter_active"] is None for row in rows))
                self.assertEqual([row["output_dynamics"]["overview_indicator"] for row in rows[4:]],
                                 [True, False, True, True])
                settings = self.cgi("/v1/channel-status", exchanges=exchanges)
                self.assertEqual(result["preset_name"], settings["preset_name"])
                self.assertEqual([{key: row[key] for key in settings["channels"][0]} for row in rows],
                                 settings["channels"])

    def test_mini_usb_status_detects_invalid_required_data_without_losing_optional_levels(self):
        setup = handshake(mini_handshake("4x4MINI V010"))
        config = mini_status_fixture()
        truncated = setup + [(block_request(0), [configuration_frame(0, bytes(49))])]
        self.cgi("/v1/channel-status", 502, exchanges=truncated)
        reads = setup + mini_status_reads(config)
        # A valid meter command with a truncated response is rejected before any optional settings read.
        short_meter = (METER_REQUEST, [with_checksum(bytes.fromhex("10 02 01 00 01 40 10 03"))])
        self.cgi("/v1/status", 502, exchanges=reads + [short_meter])
        response = self.cgi("/v1/status", exchanges=reads + [
            (METER_REQUEST, [mini_meter(0x06, 255, 0)]),
            (block_request(4), [configuration_frame(4, bytes(49))]),
        ])
        self.assertIsNone(response["input_signal"])
        self.assertIsNone(response["channels"][5]["output_dynamics"]["overview_indicator"])
        self.assertIs(response["channels"][6]["output_dynamics"]["overview_indicator"], True)
        self.assertEqual(response["channels"][5]["level_db"], -282.56)
        validate_response("get", "status", 200, response)
        pack_into("<H", config, 400, 401)
        self.cgi("/v1/channel-status", 502, exchanges=setup + mini_status_reads(config))
        bad_profile = handshake(mini_handshake("4x4MINIPRO V011"))
        self.cgi("/v1/channel-status", 502, exchanges=bad_profile)

    def test_reads_crossovers_over_cli_and_http_usb_transport(self):
        blocks = v0104_crossover_blocks()
        exchanges = handshake(V0104_RESPONSES)
        exchanges += [(block_request(index), [blocks[index]]) for index in V0104_CROSSOVER_INDICES]
        status, output, error = self.run_usb(("--crossovers-json",), exchanges)
        self.assertEqual(status, 0, error)
        cli = json.loads(output)
        self.assertEqual(cli["inputs"][0]["hp"]["mode"], "bypass")
        self.assertEqual(cli["outputs"][1]["hp"]["frequency_hz"], 1000.0)
        self.assertEqual(self.cgi("/v1/crossovers-json", exchanges=exchanges), cli)

    def test_mini_usb_reads_all_output_crossovers_including_split_record(self):
        config = bytearray(480)
        for offset, fields in ((122, (0, 300, 0, 10)), (196, (170, 200, 1, 5)),
                               (270, (140, 230, 4, 7)), (344, (110, 260, 9, 8))):
            pack_into("<HHBB", config, offset, *fields)
        reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                 for index in (2, 3, 4, 5, 6)]
        expected = [
            ("Out1", (19.69, "bypass", 0, 0), (20158.74, "lr24", 300, 10)),
            ("Out2", (1000.0, "bw6", 170, 1), (2000.0, "lr12", 200, 5)),
            ("Out3", (500.0, "bs12", 140, 4), (4000.0, "bs18", 230, 7)),
            ("Out4", (250.0, "bs24", 110, 9), (8000.0, "bw24", 260, 8)),
        ]
        keys = ("frequency_hz", "mode", "frequency_raw", "mode_raw")
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                status, output, error = self.run_usb(("--crossovers-json",), exchanges)
                self.assertEqual(status, 0, error)
                crossovers = json.loads(output)
                self.assertEqual(crossovers, {"firmware": firmware, "outputs": [
                    {"channel": channel, "hp": dict(zip(keys, hp, strict=True)),
                     "lp": dict(zip(keys, lp, strict=True))}
                    for channel, hp, lp in expected
                ]})
                self.assertEqual(self.cgi("/v1/crossovers-json", exchanges=exchanges), crossovers)
                validate_response("get", "crossovers-json", 200, crossovers)
                status, text, error = self.run_usb(("--crossovers",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual(text.splitlines(), [f"DSP: {firmware}", *(
                    f"{channel} {side} Frequency {settings[0]:.2f} Hz Mode {settings[1]}"
                    for channel, hp, lp in expected for side, settings in (("HP", hp), ("LP", lp))
                )])
                self.assertEqual(self.cgi("/v1/crossovers", exchanges=exchanges), {"text": text})

    def test_mini_usb_preserves_unconfirmed_crossover_values_as_raw_fields(self):
        setup = handshake(mini_handshake("4x4MINIPRO V010"))
        last = bytearray(50)
        pack_into("<HHBB", last, 44, 301, 170, 1, 11)
        replies = [(block_request(index), [configuration_frame(index, bytes(50))]) for index in (2, 3, 4, 5)]
        replies.append((block_request(6), [configuration_frame(6, last)]))
        status, output, error = self.run_usb(("--crossovers-json",), setup + replies)
        self.assertEqual(status, 0, error)
        matrix = json.loads(output)
        self.assertEqual(matrix["outputs"][-1], {
            "channel": "Out4",
            "hp": {"frequency_hz": None, "mode": "bw6", "frequency_raw": 301, "mode_raw": 1},
            "lp": {"frequency_hz": 1000.0, "mode": "unknown", "frequency_raw": 170, "mode_raw": 11},
        })
        validate_response("get", "crossovers-json", 200, matrix)
        status, output, error = self.run_usb(("--crossovers",), setup + replies)
        self.assertEqual(status, 0, error)
        self.assertEqual(output.splitlines()[-2:], ["Out4 HP Frequency unknown (raw 301) Mode bw6",
                                                   "Out4 LP Frequency 1000.00 Hz Mode unknown (raw 11)"])

    def test_mini_usb_requires_both_blocks_of_the_out2_crossover_record(self):
        setup = handshake(mini_handshake("4x4MINI V010"))
        reads = [(block_request(index), [configuration_frame(index, bytes(49 if index == 4 else 50))])
                 for index in (2, 3, 4)]
        status, output, error = self.run_usb(("--crossovers",), setup + reads)
        self.assertEqual((status, output), (1, ""))
        self.assertIn("Out2 Crossover: unexpected block reply length", error)

    def test_reads_compact_classic_crossovers_over_usb(self):
        indices = (2, 5, 6, 8, 10, 12, 14, 16)
        blocks = compact_crossover_frames(compact_crossover_data(6), indices)
        exchanges = handshake(compact_v0104_handshake("DSP206 V0104P"))
        exchanges += [(block_request(index), [block]) for index, block in zip(indices, blocks, strict=True)]
        status, output, error = self.run_usb(("--crossovers-json",), exchanges)
        self.assertEqual(status, 0, error)
        cli = json.loads(output)
        self.assertEqual(cli["inputs"][1]["channel"], "InB")
        self.assertEqual(cli["outputs"][-1]["channel"], "Out6")
        self.assertEqual(self.cgi("/v1/crossovers-json", exchanges=exchanges), cli)

    def test_mini_usb_reads_seven_eq_bands_and_two_bypass_states(self):
        config = bytearray(480)
        gain_words = (0, 60, 119, 120, 121, 180, 240)
        q_codes = (0, 16, 20, 21, 61, 62, 100)
        for output, start in enumerate((128, 202, 276, 350)):
            for band in range(7):
                pack_into("<HHBB", config, start + 6 * band, gain_words[band], 110 + 30 * band, q_codes[band], band)
            pack_into("<H", config, 412 + 2 * output, 0x8000 | (1 << output) | 0x40)
        pack_into("<H", config, 428, 0xA50A)
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            for output, blocks in enumerate(((2, 3, 8), (4, 8), (5, 6, 8), (7, 8))):
                with self.subTest(firmware=firmware, output=output + 1):
                    channel = f"Out{output + 1}"
                    reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                             for index in blocks]
                    exchanges = handshake(mini_handshake(firmware)) + reads
                    status, text, error = self.run_usb(("--peq-json", channel), exchanges)
                    self.assertEqual(status, 0, error)
                    settings = json.loads(text)
                    self.assertEqual(settings["firmware"], firmware)
                    self.assertEqual(settings["channel"], channel)
                    self.assertIs(settings["global_bypass"], output in (1, 3))
                    self.assertEqual([item["band"] for item in settings["bands"]], list(range(1, 8)))
                    self.assertEqual([item["gain_db"] for item in settings["bands"]], [-12, -6, -0.1, 0, 0.1, 6, 12])
                    self.assertEqual([item["frequency_hz"] for item in settings["bands"]],
                                     [250, 500, 1000, 2000, 4000, 8000, 16000])
                    self.assertEqual([item["q"] for item in settings["bands"]], [0.4, 1.0, 1.26, 1.3, 13.5, 14, 128])
                    self.assertEqual([item["type"] for item in settings["bands"]],
                                     ["peak", "low-shelf", "high-shelf", "lp12", "hp12", "allpass1", "allpass2"])
                    self.assertEqual([item["bypass"] for item in settings["bands"]],
                                     [band == output or band == 6 for band in range(7)])
                    self.assertEqual(self.cgi("/v1/peq-json", exchanges=exchanges, query=f"channel={channel}"), settings)
                    validate_response("get", "peq-json", 200, settings)

    def test_mini_usb_peq_preserves_out_of_range_values_with_raw_fields(self):
        setup = handshake(mini_handshake("4x4MINI V010"))
        output_record = bytearray(50)
        pack_into("<HHBB", output_record, 0, 241, 301, 101, 7)
        reads = [(block_request(7), [configuration_frame(7, output_record)]),
                 (block_request(8), [configuration_frame(8, bytes(50))])]
        status, text, error = self.run_usb(("--peq-json", "Out4"), setup + reads)
        self.assertEqual(status, 0, error)
        settings = json.loads(text)
        self.assertEqual(settings["bands"][0], {
            "band": 1, "gain_db": None, "frequency_hz": None, "q": None, "type": "unknown", "bypass": False,
            "gain_raw": 241, "frequency_raw": 301, "q_raw": 101, "type_raw": 7,
        })
        validate_response("get", "peq-json", 200, settings)
        status, text, error = self.run_usb(("--peq", "Out4"), setup + reads)
        self.assertEqual(status, 0, error)
        self.assertEqual(text.splitlines()[1], "Out4 PEQ1 Frequency unknown (raw 301) Q unknown (raw 101) "
                                               "Gain unknown (raw 241) Type unknown (raw 7) Bypass off")

    def test_mini_usb_peq_restricts_channels_and_requires_the_complete_record(self):
        setup = handshake(mini_handshake("4x4MINIPRO V010"))
        for channel in ("InA", "Out5"):
            with self.subTest(channel=channel):
                status, output, error = self.run_usb(("--peq", channel), setup)
                self.assertEqual((status, output), (2, ""))
                self.assertIn("Out1 through Out4", error)
        reads = [(block_request(index), [configuration_frame(index, bytes(length))])
                 for index, length in ((2, 50), (3, 49))]
        status, output, error = self.run_usb(("--peq-json", "Out1"), setup + reads)
        self.assertEqual((status, output), (1, ""))
        self.assertIn("Out1 PEQ: unexpected block reply length", error)

    def test_v0104p_reads_verified_settings_over_usb_cli_and_cgi(self):
        for operation in V0104P_SETTINGS_INDICES:
            with self.subTest(operation=operation):
                exchanges = [(request, [response]) for request, response in v0104p_settings_exchanges(operation)]
                status, output, error = self.run_usb((f"--{operation}-json",), exchanges)
                self.assertEqual(status, 0, error)
                cli = json.loads(output)
                self.assertEqual(cli["firmware"], "DSP408 V0104P")
                self.assertEqual(self.cgi(f"/v1/{operation}-json", exchanges=exchanges), cli)
                validate_response("get", f"{operation}-json", 200, cli)
                for bank, count in (("inputs", 4), ("outputs", 8)):
                    if bank in cli:
                        self.assertEqual(len(cli[bank]), count)

    def test_usb_dynamics_remain_unavailable_for_other_firmware(self):
        for identity in ("DSP204 V0104P", "DSP408 V0104", "DSP408 V0104PX", "FIR408 V0113P"):
            setup = handshake(compact_v0104_handshake(identity))
            for operation in ("gates", "output-compressors", "limiters"):
                with self.subTest(identity=identity, operation=operation):
                    status, output, _ = self.run_usb((f"--{operation}-json",), setup)
                    self.assertNotEqual(status, 0)
                    self.assertEqual(output, "")
        self.cgi("/v1/input-compressors-json", 404)

    def test_usb_test_tone_reads_only_the_exact_dsp408_profiles(self):
        data = DSP408_TONE_BLOCK[7:-3]
        wrong_address = configuration_frame(0x1B, data)
        wrong_checksum = DSP408_TONE_BLOCK[:-1] + bytes([DSP408_TONE_BLOCK[-1] ^ 1])
        short_reply = configuration_frame(0x1C, data[:-1])
        for replies, expected in ((V0104_RESPONSES, V0104_TONE_READING),
                                  (V0104P_TONE_HANDSHAKE, V0104P_TONE_READING)):
            with self.subTest(firmware=expected["firmware"]):
                setup = handshake(replies)
                exchanges = [*setup, (block_request(0x1C), [wrong_address, wrong_checksum, DSP408_TONE_BLOCK])]
                status, output, error = self.run_usb(("--test-tone-json",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual(json.loads(output), expected)
                reply = self.cgi("/v1/test-tone", exchanges=exchanges)
                self.assertEqual(reply, expected)
                validate_response("get", "test-tone", 200, reply)
                self.cgi("/v1/test-tone", 502, [*setup, (block_request(0x1C), [short_reply])])
        for firmware in ("DSP408 V0104X", "dsp408 V0104", "DSP408 V0104PX", "DSP206 V0104P", "FIR408 V0113P"):
            with self.subTest(firmware=firmware):
                self.cgi("/v1/test-tone", 409, handshake(compact_v0104_handshake(firmware)))

    def test_usb_cli_refuses_test_tone_writes_without_usb_traffic(self):
        for options in (("--set-test-tone-source", "analog"), ("--set-test-tone-sine", "17")):
            with self.subTest(options=options):
                status, output, _ = self.run_usb(options)
                self.assertEqual(status, 2)
                self.assertEqual(output, "")

    def test_mini_usb_reads_the_stored_test_tone_words_in_block_eight(self):
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            startup = handshake(mini_handshake(firmware))
            for source_word, selector, source, frequency in (
                    (0, 17, "analog", 1000.0), (1, 2, "pink", 31.5), (2, 30, "white", 20000.0),
                    (3, 0, "sine", 20.0), (0x0103, 0x0111, None, None)):
                with self.subTest(firmware=firmware, source=source_word, selector=selector):
                    data = bytearray(50)
                    pack_into("<HH", data, 20, source_word, selector)
                    frame = configuration_frame(8, data)
                    exchanges = startup + [(block_request(8), [configuration_frame(9, data), frame])]
                    status, output, error = self.run_usb(("--test-tone-json",), exchanges)
                    self.assertEqual(status, 0, error)
                    expected = {"firmware": firmware, "source": source, "source_raw": source_word,
                                "sine_selector_raw": selector, "sine_frequency_hz": frequency}
                    self.assertEqual(json.loads(output), expected)
                    response = self.cgi("/v1/test-tone", exchanges=exchanges)
                    self.assertEqual(response, expected)
                    validate_response("get", "test-tone", 200, response)

    def test_mini_usb_test_tone_rejects_short_blocks_and_unverified_models(self):
        replies = handshake(mini_handshake("4x4MINIPRO V010"))
        replies.append((block_request(8), [configuration_frame(8, bytes(49))]))
        status, output, error = self.run_usb(("--test-tone",), replies)
        self.assertEqual((status, output), (1, ""))
        self.assertIn("unexpected block reply length", error)
        self.cgi("/v1/test-tone", 502, replies)
        for firmware in ("4x4MINI V0100", "4x4MINIPRO V011"):
            with self.subTest(firmware=firmware):
                self.cgi("/v1/test-tone", 409, handshake(mini_handshake(firmware)))

    def test_mini_usb_reads_channel_link_banks_separately_from_routing(self):
        inputs = (5, 2, 0, 8)
        outputs = (1, 10, 4, 0)
        reads = mini_link_reads(inputs, outputs)
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                expected = {"firmware": firmware,
                            "inputs": {"raw_masks": list(inputs), "groups": [["InA", "InC"], ["InB"], ["InD"]]},
                            "outputs": {"raw_masks": list(outputs), "groups": [["Out1"], ["Out2", "Out4"], ["Out3"]]}}
                status, output, error = self.run_usb(("--mini-links-json",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertEqual(json.loads(output), expected)
                self.assertEqual(self.cgi("/v1/mini-links-json", exchanges=exchanges), expected)
                validate_response("get", "mini-links-json", 200, expected)
                wrong_bank = expected | {"inputs": expected["inputs"] | {"groups": [["Out1"]]}}
                with self.assertRaises(AssertionError):
                    validate_response("get", "mini-links-json", 200, wrong_bank)
                status, output, error = self.run_usb(("--mini-links",), exchanges)
                self.assertEqual(status, 0, error)
                self.assertIn("InA+InC, InB, InD", output)
                self.assertIn("Out1, Out2+Out4, Out3", output)
                text = self.cgi("/v1/mini-links", exchanges=exchanges)
                self.assertEqual(text, {"text": output})
                validate_response("get", "mini-links", 200, text)

    def test_mini_usb_preserves_invalid_link_words_without_inventing_groups(self):
        firmware = "4x4MINIPRO V010"
        for bank in ((0x1001, 2, 4, 8), (1, 0, 4, 8), (5, 2, 4, 8), (1, 3, 4, 8)):
            with self.subTest(bank=bank):
                exchanges = handshake(mini_handshake(firmware)) + mini_link_reads(bank, (1, 2, 4, 8))
                result = self.cgi("/v1/mini-links-json", exchanges=exchanges)
                self.assertEqual(result["inputs"], {"raw_masks": list(bank), "groups": None})
                self.assertEqual(result["outputs"]["groups"], [["Out1"], ["Out2"], ["Out3"], ["Out4"]])
                validate_response("get", "mini-links-json", 200, result)

    def test_mini_usb_links_require_complete_blocks_and_verified_firmware(self):
        setup = handshake(mini_handshake("4x4MINI V010"))
        self.cgi("/v1/mini-links-json", 502, setup + [(block_request(0), [configuration_frame(0, bytes(49))])])
        self.cgi("/v1/mini-links-json", 403, body="value=1")
        for firmware in ("4x4MINI V0100", "4x4MINIPRO V011", "FIR408 V0113P"):
            with self.subTest(firmware=firmware):
                self.cgi("/v1/mini-links-json", 409, handshake(mini_handshake(firmware)))

    def test_mini_usb_reads_thirty_presets_with_independent_availability(self):
        names = [b"Default Preset"] * 29 + [b'Last\0"saved"  ']
        flags = bytes([0xff, 0, 1]) + bytes(26) + bytes([0xff])
        active = configuration_frame(0, b"\0\0Desk\0 preset  " + bytes(34))
        reads = [(PRESET_FLAGS_REQUEST, [preset_flags_response(flags)])]
        for index, name in enumerate(names):
            replies = [preset_response(index, name)]
            if index == 29:
                replies.insert(0, preset_response(28, names[28]))
            reads.append((preset_request(index), replies))
        reads.append((block_request(0), [active]))
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            with self.subTest(firmware=firmware):
                exchanges = handshake(mini_handshake(firmware)) + reads
                status, output, error = self.run_usb(("--presets-json",), exchanges)
                self.assertEqual(status, 0, error)
                expected = {"firmware": firmware, "active_name": "Desk", "slots": [
                    {"slot": f"U{index:02}", "name": 'Last "saved"' if index == 30 else "Default Preset",
                     "available": index in (1, 30)} for index in range(1, 31)
                ]}
                self.assertEqual(json.loads(output), expected)
                self.assertEqual(self.cgi("/v1/presets-json", exchanges=exchanges), expected)
                validate_response("get", "presets-json", 200, expected)
                self.assertIn("U02 Default Preset (empty)", self.cgi("/v1/presets", exchanges=exchanges)["text"])

    def test_mini_usb_reads_active_slot_and_single_preset_names(self):
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            startup = handshake(mini_handshake(firmware))
            for raw, slot in ((0, "F00"), (30, "U30")):
                with self.subTest(firmware=firmware, slot=slot):
                    reply = with_checksum(b"\x10\x02\x01\x00\x02\x14" + bytes([raw]) + b"\x10\x03")
                    exchanges = startup + [(ACTIVE_SLOT_REQUEST, [reply])]
                    expected = {"firmware": firmware, "slot": slot}
                    self.assertEqual(self.cgi("/v1/active-preset-slot", exchanges=exchanges), expected)
                    status, output, error = self.run_usb(("--active-preset-slot",), exchanges)
                    self.assertEqual(status, 0, error)
                    self.assertEqual(json.loads(output), expected)
                    validate_response("get", "active-preset-slot", 200, expected)
            for slot, name, read in (
                    ("active", "Test", (block_request(0),
                                [configuration_frame(0, b"\0\0Test\0  name   " + bytes(34))])),
                    ("U30", "Test   name", (preset_request(29), [preset_response(29, b"Test\0  name   ")]))):
                query = "value=" + slot
                expected = {"firmware": firmware, "slot": slot, "name": name}
                self.assertEqual(self.cgi("/v1/preset-name-json", exchanges=startup + [read], query=query),
                                 expected)
                self.assertIn(name, self.cgi("/v1/preset-name", exchanges=startup + [read], query=query)["text"])
                validate_response("get", "preset-name-json", 200, expected)

    def test_mini_usb_preset_reads_validate_model_slot_and_reply_lengths(self):
        startup = handshake(mini_handshake("4x4MINI V010"))
        for operation, read, query in (
                ("presets-json", (PRESET_FLAGS_REQUEST, [preset_flags_response(bytes(29))]), ""),
                ("active-preset-slot", (ACTIVE_SLOT_REQUEST, [with_checksum(bytes.fromhex(
                    "10 02 01 00 02 14 1f 10 03"))]), ""),
                ("active-preset-slot", (ACTIVE_SLOT_REQUEST, [with_checksum(bytes.fromhex(
                    "10 02 01 00 01 14 10 03"))]), ""),
                ("preset-name-json", (preset_request(29), [with_checksum(bytes.fromhex(
                    "10 02 01 00 02 29 1d 10 03"))]), "value=U30")):
            with self.subTest(operation=operation, read=read):
                self.cgi("/v1/" + operation, 502, startup + [read], query=query)
        self.cgi("/v1/preset-name-json", 400, query="value=U31")
        for firmware in ("4x4MINI V0100", "4x4MINIPRO V011", "DSP408 V0104", "FIR408 V0113P "):
            with self.subTest(firmware=firmware):
                self.cgi("/v1/active-preset-slot", 502, handshake(mini_handshake(firmware)))
        status, output, _ = self.run_usb(("--store-preset", "U00", "Saved", ""))
        self.assertEqual((status, output), (2, ""))

    def test_fir408_v0113p_usb_presets_use_nineteen_occupancy_flags(self):
        previous = b"Previous      "
        startup = handshake()
        active = (block_request(0), [configuration_frame(0, b"\0\0" + previous + bytes(34))])
        reads = [(PRESET_FLAGS_REQUEST, [preset_flags_response(bytes(18) + b"\xff")])]
        reads += [(preset_request(index), [preset_response(index, previous)]) for index in range(19)]
        result = self.cgi("/v1/presets-json", exchanges=startup + reads + [active])
        self.assertEqual(result["firmware"], "FIR408 V0113P")
        self.assertEqual(result["active_name"], "Previous")
        self.assertEqual(len(result["slots"]), 19)
        self.assertFalse(result["slots"][0]["available"])
        self.assertEqual(result["slots"][-1], {"slot": "U19", "name": "Previous", "available": True})
        validate_response("get", "presets-json", 200, result)
        self.assertEqual(self.cgi("/v1/active-preset-slot", exchanges=startup + [
            (ACTIVE_SLOT_REQUEST, [active_slot_response(19)])])["slot"], "U19")
        self.cgi("/v1/preset-name-json", 400, startup, query="value=U20")

    def test_fir408_usb_writes_use_nineteen_slots_and_all_thirty_two_blocks(self):
        for firmware, name_ack in (("FIR408 V0113P", ACK), ("FIR408 V0115P", preset_details_ack(0, b"Saved         "))):
            with self.subTest(firmware=firmware):
                startup = handshake(FIR408_LINK_HANDSHAKES[firmware])
                self.assertTrue(self.cgi("/v1/capabilities", exchanges=startup)["preset_write"])
                before, rename, after_name, store, after_store = self.store_exchanges(19, count=19, active_slot=0)
                rename = [(rename[0][0], [name_ack])]
                status, out, error = self.run_usb(("--store-preset", "U19", "Saved", "Previous"),
                                                  startup + before + rename + after_name + store + after_store)
                self.assertEqual(status, 0, error)
                self.assertIn("Preset U19 stored", out)

                raw = b"Saved         "
                readback = [(block_request(0), [configuration_frame(0, bytes(2) + raw + bytes(34))])]
                readback.extend((block_request(index), [configuration_frame(index, bytes(6 if index == 31 else 50))])
                                for index in range(1, 32))
                result = self.cgi("/v1/preset-recall", exchanges=startup + after_store[:2] + [
                    (preset_write_request(0x20, 19), [ACK]), *readback, after_store[-1], (SESSION_CONFIRM_REQUEST, [ACK])],
                    body="value=U19&arg1=Saved")
                self.assertEqual(result, {"ok": True})

    def test_classic_usb_presets_keep_twenty_slots_and_model_specific_recall_blocks(self):
        for model, blocks, last in ((204, 15, 24), (206, 19, 28), (408, 29, 48)):
            for version in ("V0104", "V0104P"):
                firmware = f"DSP{model} {version}"
                with self.subTest(firmware=firmware):
                    identity = compact_v0104_handshake(firmware) if version == "V0104" else mini_handshake(firmware)
                    startup = handshake(identity)
                    self.assertTrue(self.cgi("/v1/capabilities", exchanges=startup)["preset_write"])
                    raw_name = b"Classic setup "
                    flags = preset_flags_response(bytes(19) + b"\xff")
                    first = configuration_frame(0, bytes(2) + raw_name + bytes(34))
                    slots = [(preset_request(index), [preset_response(index, raw_name)]) for index in range(20)]
                    result = self.cgi("/v1/presets-json", exchanges=startup + [
                        (PRESET_FLAGS_REQUEST, [flags]), *slots, (block_request(0), [first])])
                    self.assertEqual(len(result["slots"]), 20)
                    self.assertTrue(result["slots"][-1]["available"])
                    self.assertFalse(result["slots"][0]["available"])
                    validate_response("get", "presets-json", 200, result)

                    body = "value=U20&arg1=Classic+setup"
                    active = (ACTIVE_SLOT_REQUEST, [active_slot_response(20)])
                    readback = [(block_request(0), [first])]
                    readback.extend((block_request(index), [configuration_frame(index, bytes(last if index == blocks - 1 else 50))])
                                    for index in range(1, blocks))
                    exchanges = startup + [(PRESET_FLAGS_REQUEST, [flags]), slots[-1],
                                           (preset_write_request(0x20, 20), [ACK]), *readback,
                                           active, (SESSION_CONFIRM_REQUEST, [ACK])]
                    self.assertEqual(self.cgi("/v1/preset-recall", exchanges=exchanges, body=body), {"ok": True})
                    self.cgi("/v1/preset-recall", 400, startup, body="value=U21")

                    store = sum(self.store_exchanges(20, count=20, occupied=True, active_slot=20), [])
                    body = "value=U20&arg1=Saved&arg2=Previous&occupied=1"
                    self.assertEqual(self.cgi("/v1/preset-store", exchanges=startup + store, body=body), {"ok": True})

    def test_mini_usb_store_confirms_target_and_active_preset(self):
        for firmware, slot in (("4x4MINI V010", 1), ("4x4MINIPRO V010", 30)):
            with self.subTest(firmware=firmware, slot=slot):
                destination = f"U{slot:02}"
                occupied = slot == 30
                before, rename, after_name, store, after_store = self.store_exchanges(
                    slot, occupied=occupied, active_slot=29 if occupied else 0)
                exchanges = handshake(mini_handshake(firmware)) + before + rename + after_name + store + after_store
                status, out, err = self.run_usb(("--store-preset", destination, "Saved", "Previous"), exchanges)
                self.assertEqual(status, 0, err)
                self.assertIn(f"Preset {destination} stored", out)
                result = self.cgi("/v1/preset-store", exchanges=exchanges,
                                  body=f"value={destination}&arg1=Saved&arg2=Previous&occupied={int(occupied)}")
                self.assertEqual(result, {"ok": True})
                validate_response("post", "preset-store", 200, result)

    def test_mini_usb_store_rejects_stale_or_unconfirmed_destination(self):
        startup = handshake(mini_handshake("4x4MINIPRO V010"))
        before, rename, after_name, store, after_store = self.store_exchanges(30)
        form = "value=U30&arg1=Saved&arg2=Previous&occupied=0"
        self.cgi("/v1/preset-store", 409, startup + before[:2], body=form.replace("occupied=0", "occupied=1"))
        self.cgi("/v1/preset-store", 409, startup + before[:2], body=form.replace("Previous", "Different"))
        self.cgi("/v1/preset-store", 400, body=form.replace("occupied=0", "occupied=maybe"))
        for ack in (ACK, preset_details_ack(2, b"Saved         "), preset_details_ack(3, b"Wrong         ")):
            with self.subTest(ack=ack):
                self.cgi("/v1/preset-store", 502, startup + before + [(rename[0][0], [ack])], body=form)
        wrong = (preset_request(29), [preset_response(29, b"Other         ")])
        self.cgi("/v1/preset-store", 502, startup + before + rename + after_name[:1] + [wrong], body=form)
        wrong = (ACTIVE_SLOT_REQUEST, [active_slot_response(29)])
        exchanges = startup + before + rename + after_name + store + after_store[:-1] + [wrong]
        self.cgi("/v1/preset-store", 502, exchanges, body=form)

    @staticmethod
    def store_exchanges(slot, count=30, occupied=False, active_slot=3):
        previous = b"Previous      "
        saved = b"Saved         "
        current = (ACTIVE_SLOT_REQUEST, [active_slot_response(active_slot)])
        name_read = (block_request(0), [configuration_frame(0, b"\0\0" + saved + bytes(34))])
        flags = bytearray(count)
        flags[slot - 1] = 0xff if occupied else 0
        before = [(PRESET_FLAGS_REQUEST, [preset_flags_response(flags)]),
                  (preset_request(slot - 1), [preset_response(slot - 1, previous)])]
        flags[slot - 1] = 0xff
        rename = [(preset_rename_request(saved), [preset_details_ack(active_slot, saved)])]
        store = [(preset_write_request(0x21, slot), [ACK, ACK]), (SESSION_CONFIRM_REQUEST, [ACK])]
        after_store = [(PRESET_FLAGS_REQUEST, [preset_flags_response(flags)]),
                       (preset_request(slot - 1), [preset_response(slot - 1, saved)]), name_read,
                       (ACTIVE_SLOT_REQUEST, [active_slot_response(slot)])]
        return before + [current], rename, before + [name_read, current], store, after_store

    def test_mini_usb_recall_checks_slot_and_all_ten_blocks(self):
        ack = bytes.fromhex("10 02 01 00 01 01 10 03 00")
        raw_name = b"Live\0  U30    "
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            startup = handshake(mini_handshake(firmware))
            for slot, name in ((0, b"Default Preset"), (30, raw_name)):
                with self.subTest(firmware=firmware, slot=slot):
                    label = "F00" if slot == 0 else "U30"
                    options = ("--recall-preset", label)
                    before = []
                    if slot:
                        options = ("--recall-preset-if-name", label, "Live   U30")
                        before = [
                            (PRESET_FLAGS_REQUEST, [preset_flags_response(bytes(29) + b"\xff")]),
                            (preset_request(29), [preset_response(29, name)]),
                        ]
                    blocks = self.mini_recall_blocks(name)
                    active = with_checksum(bytes.fromhex("10 02 01 00 02 14") + bytes([slot]) + b"\x10\x03")
                    sequence = before + [(preset_write_request(0x20, slot), [ack, ack])] + blocks + [
                        (ACTIVE_SLOT_REQUEST, [active]), (SESSION_CONFIRM_REQUEST, [ack])]
                    status, out, err = self.run_usb(options, startup + sequence)
                    self.assertEqual(status, 0, err)
                    self.assertIn(f"Preset {label}:", out)
                    self.assertIn("10 blocks", out)
                    body = "value=" + label + ("&arg1=Live+++U30" if slot else "")
                    self.assertEqual(self.cgi("/v1/preset-recall", exchanges=startup + sequence, body=body),
                                     {"ok": True})

    def test_mini_usb_recall_checks_identity_and_occupied_slot_before_writing(self):
        startup = handshake(mini_handshake("4x4MINI V010"))
        status, out, err = self.run_usb(("--recall-preset", "U31"))
        self.assertEqual((status, out), (2, ""))
        self.assertIn("Preset slot", err)
        for firmware in ("4x4MINI V0100", "4x4MINIPRO V011", "DSP408 V0105", "FIR408 V0116P"):
            with self.subTest(firmware=firmware):
                status, out, err = self.run_usb(("--recall-preset", "F00"), handshake(mini_handshake(firmware)))
                self.assertEqual((status, out), (1, ""))
                self.assertIn("USB preset recall requires", err)
        for marker in (0, 1):
            flags = preset_flags_response(bytes([marker]) + bytes(29))
            status, out, err = self.run_usb(("--recall-preset", "U01"),
                                          startup + [(PRESET_FLAGS_REQUEST, [flags])])
            self.assertEqual((status, out), (3, ""))
            self.assertIn("not occupied", err)
        flags = preset_flags_response(b"\xff" + bytes(29))
        status, out, err = self.run_usb(("--recall-preset-if-name", "U01", "Earlier"),
                                      startup + [(PRESET_FLAGS_REQUEST, [flags]),
                                                 (preset_request(0), [preset_response(0, b"Current       ")])])
        self.assertEqual((status, out), (3, ""))
        self.assertIn("Current", err)

    def test_mini_usb_recall_requires_matching_readback_after_a_bare_ack(self):
        startup = handshake(mini_handshake("4x4MINIPRO V010"))
        recall = preset_write_request(0x20, 0)
        ack = bytes.fromhex("10 02 01 00 01 01 10 03 00")
        named_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 05 10 03"))
        active_factory = with_checksum(bytes.fromhex("10 02 01 00 02 14 00 10 03"))
        active_wrong = with_checksum(bytes.fromhex("10 02 01 00 02 14 01 10 03"))
        blocks = self.mini_recall_blocks(b"Default Preset")
        for sequence, message in (
            ([(recall, [named_ack])], "unexpected ACK length"),
            ([(recall, [ack]), (block_request(0), self.mini_recall_blocks(b"Unrelated name")[0][1])],
             "active name"),
            ([(recall, [ack])] + blocks[:9] + [(block_request(9), [configuration_frame(9, bytes(50))])],
             "readback of block 0x09"),
            ([(recall, [ack])] + blocks + [(ACTIVE_SLOT_REQUEST, [active_wrong])], "expected 0"),
            ([(recall, [ack])] + blocks + [(ACTIVE_SLOT_REQUEST, [active_factory]),
                                          (SESSION_CONFIRM_REQUEST, [named_ack])], "session confirmation failed"),
        ):
            with self.subTest(message=message):
                status, out, err = self.run_usb(("--recall-preset", "F00"), startup + sequence)
                self.assertEqual((status, out), (1, ""))
                self.assertIn(message, err)

    @staticmethod
    def mini_recall_blocks(name):
        config = b"\xff\0" + name + bytes(464)
        return [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                for index in range(10)]

    def test_mini_usb_recall_needs_exclusive_device_access_before_handshake(self):
        self.lock.touch()
        with self.lock.open("r+b") as reader, self.lock.open("r+b") as hidraw:
            fcntl.flock(reader, fcntl.LOCK_SH | fcntl.LOCK_NB)
            result = subprocess.run(
                [*RUNNER, "--recall-preset", "F00", "--usb-device", DEVICE],
                env=dict(os.environ, DSP408_TEST_HIDRAW_FD=str(hidraw.fileno())),
                pass_fds=(hidraw.fileno(),), capture_output=True, text=True, timeout=2,
            )
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertIn("could not lock USB device", result.stderr)
        self.assertEqual(self.lock.read_bytes(), b"")

    def test_mini_usb_recall_requires_exact_wire_identity(self):
        for corrupt in ("4x4MI\0NI V010", " 4x4MINI V010", "4x4MINIPRO V010 ", "4x4MINIPRO V010\0"):
            with self.subTest(identity=corrupt):
                status, output, error = self.run_usb(("--recall-preset", "F00"), handshake(mini_handshake(corrupt)))
                self.assertEqual((status, output), (1, ""))
                self.assertIn("USB preset recall requires", error)

    def test_mini_usb_reads_input_gates_and_output_compressors_with_bypass(self):
        config = bytearray(480)
        for offset, fields in ((26, (0, 9, 0, 0)), (50, (12, 80, 40, 40)),
                               (74, (50, 180, 90, 140)), (98, (998, 2999, 998, 180))):
            pack_into("<HHHH", config, offset, *fields)
        for offset, fields in ((170, (0, 0, 0, 0, 0)), (244, (5, 2, 12, 20, 120)),
                               (318, (10, 8, 50, 80, 140)), (392, (15, 12, 998, 2999, 220))):
            pack_into("<BBHHH", config, offset, *fields)
        for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
            for operation, indices, group in (("gates", (0, 1, 2), "inputs"),
                                               ("output-compressors", (3, 4, 5, 6, 7), "outputs")):
                with self.subTest(firmware=firmware, operation=operation):
                    reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                             for index in indices]
                    exchanges = handshake(mini_handshake(firmware)) + reads
                    status, output, error = self.run_usb((f"--{operation}-json",), exchanges)
                    self.assertEqual(status, 0, error)
                    response = json.loads(output)
                    rows = response[group]
                    self.assertEqual(response["firmware"], firmware)
                    self.assertEqual([row["bypass"] for row in rows], [True, False, False, False])
                    self.assertEqual([row["attack_ms"] for row in rows], [1, 13, 51, 999])
                    if group == "inputs":
                        self.assertEqual([row["channel"] for row in rows], ["InA", "InB", "InC", "InD"])
                        self.assertEqual([row["release_ms"] for row in rows], [10, 81, 181, 3000])
                        self.assertEqual([row["hold_ms"] for row in rows], [1, 41, 91, 999])
                        self.assertEqual([row["threshold_db"] for row in rows], [-90, -70, -20, 0])
                    else:
                        self.assertEqual([row["channel"] for row in rows], ["Out1", "Out2", "Out3", "Out4"])
                        self.assertEqual([row["release_ms"] for row in rows], [1, 21, 81, 3000])
                        self.assertEqual([row["knee_db"] for row in rows], [0, 2, 8, 12])
                        self.assertEqual([row["threshold_db"] for row in rows], [-90, -30, -20, 20])
                        self.assertEqual([row["ratio"] for row in rows], [0, 5, 10, 15])
                        self.assertEqual([row["ratio_label"] for row in rows], ["1:1.0", "1:2.0", "1:5.0", "Limit"])
                    self.assertEqual(self.cgi(f"/v1/{operation}-json", exchanges=exchanges), response)
                    validate_response("get", f"{operation}-json", 200, response)
                    status, text, error = self.run_usb((f"--{operation}",), exchanges)
                    self.assertEqual(status, 0, error)
                    self.assertIn("Bypass on", text.splitlines()[1])
                    self.assertIn("Bypass off", text.splitlines()[-1])
                    self.assertEqual(self.cgi(f"/v1/{operation}", exchanges=exchanges), {"text": text})

    def test_mini_usb_dynamics_rejects_partial_records_and_separate_limiter(self):
        setup = handshake(mini_handshake("4x4MINIPRO V010"))
        for option, indices, channel in (("--gates-json", (0, 1, 2), "Mini Gate"),
                                         ("--output-compressors-json", (3, 4, 5), "Out2")):
            with self.subTest(option=option):
                reads = [(block_request(index), [configuration_frame(index, bytes(49 if index == indices[-1] else 50))])
                         for index in indices]
                status, output, error = self.run_usb((option,), setup + reads)
                self.assertEqual((status, output), (1, ""))
                self.assertIn(channel, error)
                self.assertIn("unexpected block reply length", error)
        status, output, _ = self.run_usb(("--limiters-json",), setup)
        self.assertEqual((status, output), (1, ""))

    def test_mini_usb_dynamics_preserves_unknown_raw_fields(self):
        setup = handshake(mini_handshake("4x4MINI V010"))
        config = bytearray(480)
        pack_into("<HHHH", config, 26, 999, 3000, 999, 181)
        pack_into("<BBHHH", config, 170, 16, 13, 999, 3000, 221)
        for operation, indices, group, fields, raw in (
                ("gates", (0, 1, 2), "inputs", ("hold_ms",), {"hold_raw": 999, "threshold_raw": 181}),
                ("output-compressors", (3, 4, 5, 6, 7), "outputs", ("knee_db",),
                 {"ratio": 16, "ratio_label": "unknown", "knee_raw": 13, "threshold_raw": 221})):
            with self.subTest(operation=operation):
                reads = [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
                         for index in indices]
                status, output, error = self.run_usb((f"--{operation}-json",), setup + reads)
                self.assertEqual(status, 0, error)
                response = json.loads(output)
                row = response[group][0]
                for field in ("threshold_db", "attack_ms", "release_ms", "bypass", *fields):
                    self.assertIsNone(row[field])
                self.assertEqual({key: row[key] for key in raw}, raw)
                self.assertEqual((row["attack_raw"], row["release_raw"]), (999, 3000))
                validate_response("get", f"{operation}-json", 200, response)

    def test_refuses_configuration_for_firmware_without_usb_evidence(self):
        init, identity, system = V0104_RESPONSES
        unknown_identity = with_checksum(identity[:-1].replace(b"V0104", b"V0103"))
        status, _, err = self.run_usb(("--dump",), handshake((init, unknown_identity, system)))
        self.assertEqual(status, 1)
        self.assertIn("require FIR408 V0113P or DSP408 V0104", err)

    def test_refuses_mismatched_hid_report_descriptor(self):
        status, _, err = self.run_usb(bad_descriptor=True)
        self.assertEqual(status, 1)
        self.assertIn("HID report descriptor", err)

    def test_compact_scalar_status_and_writes_remain_unavailable_over_usb(self):
        exchanges = handshake(compact_v0104_handshake("DSP206 V0104P"))
        for command in ("--channels", "--channel-status", "--status"):
            with self.subTest(command=command):
                status, output, error = self.run_usb((command,), exchanges)
                self.assertNotEqual(status, 0, error)
                self.assertEqual(output, "")
        status, _, error = self.run_usb(("--set-delay", "Out6", "1.01"))
        self.assertEqual(status, 2)
        self.assertIn("USB supports", error)

    def test_compact_matrix_remains_lan_only(self):
        replies = handshake(compact_v0104_handshake("DSP206 V0104P"))
        status, output, error = self.run_usb(("--matrix-json",), replies)
        self.assertNotEqual(status, 0, error)
        self.assertEqual(output, "")
        status, _, error = self.run_usb(("--set-route", "Out6", "InA"))
        self.assertEqual(status, 2)
        self.assertIn("USB supports", error)

    def test_refuses_setting_writes(self):
        status, _, err = self.run_usb(("--set-gain", "Out8", "-0.5"))
        self.assertEqual(status, 2)
        self.assertIn("USB supports", err)

    def test_default_build_has_no_usb_transport(self):
        result = subprocess.run([*TCP_RUNNER, "--help"], capture_output=True, text=True, check=True)
        self.assertNotIn("--usb-device", result.stdout)
        for options, suffix in (([], []), (["--cgi"], self.cgi_args()),
                                (["--meterd"], [str(self.lock), str(self.meter_socket)])):
            with self.subTest(options=options):
                env = dict(os.environ, **self.cgi_environment("/v1"))
                result = subprocess.run([*TCP_RUNNER, *options, "--usb-device", DEVICE, *suffix],
                                        capture_output=True, text=True, env=env, timeout=2)
                self.assertEqual(result.returncode, 2)
                self.assertIn("make USB=1", result.stderr)

    def test_usb_cgi_index_lists_only_supported_reads_and_preset_writes(self):
        result = self.cgi("/v1", has_meter_socket=True)
        self.assertTrue(result["write_enabled"])
        self.assertEqual(set(result["write"]), {"preset-recall", "preset-store"})
        self.assertEqual(set(result["read"]), {
            "capabilities", "status", "channel-status", "channels", "names", "matrix", "matrix-json",
            "dump", "meters", "clip", "live-meters", "crossovers", "crossovers-json", "links-json", "peq-json",
            "gates", "gates-json", "limiters", "limiters-json", "output-compressors", "output-compressors-json", "test-tone",
            "presets", "presets-json", "active-preset-slot", "preset-name", "preset-name-json",
            "mini-links", "mini-links-json",
        })
        for firmware, supported in (("4x4MINI V010", True), ("4x4MINIPRO V010", True),
                                    ("4x4MINIPRO V010 ", False), ("FIR408 V0113P", True)):
            with self.subTest(firmware=firmware):
                result = self.cgi("/v1/capabilities", exchanges=handshake(mini_handshake(firmware)))
                self.assertEqual(result["preset_write"], supported)
                self.assertEqual(result["transport"], "usb")
                if supported:
                    self.assertEqual(result["preset_slots"][0], "F00")
                    self.assertEqual(result["preset_slots"][-1], "U19" if firmware.startswith("FIR") else "U30")
                else:
                    self.assertEqual(result["preset_slots"], [])
                validate_response("get", "capabilities", 200, result)
                self.assertFalse(result["fir_import_channels"])
                self.assertTrue(all(not channels for channels in result["write_channels"].values()))

    def test_usb_cgi_refuses_writes_and_unavailable_reads_without_usb_traffic(self):
        self.cgi("/v1/gain", 403, body="channel=Out8&value=-0.5")
        body = "op=preset-recall&value=U01"
        env = self.cgi_environment("", body) | {"HTTP_ORIGIN": "http://bad.example"}
        status, output, error = self.run_usb(("--cgi",), suffix=self.cgi_args(), env_extra=env, body=body)
        self.assertEqual(status, 0, error)
        self.assert_cgi_response(output, 403)
        status, output, error = self.run_usb(("--cgi",), suffix=("", str(self.lock)),
                                             env_extra=self.cgi_environment("", body), body=body)
        self.assertEqual(status, 0, error)
        self.assert_cgi_response(output, 403)
        self.cgi("/v1/fir-upload", 403, body="unsafe body")
        self.cgi("/v1/cached-status", 404, has_meter_socket=True)
        self.cgi("/v1/fir", 404)
        self.cgi("/v1/test-tone-source", 403, body="value=analog")
        self.cgi("/v1/test-tone-sine", 403, body="value=30")
        self.cgi("", 404, query="op=fir")
        self.cgi("/v1/live-meters", 404)

    def test_usb_cgi_without_an_origin_reports_get_as_its_only_allowed_method(self):
        env = self.cgi_environment("/v1/meters")
        env["REQUEST_METHOD"] = "PUT"
        status, out, err = self.run_usb(("--cgi",), suffix=("", str(self.lock)), env_extra=env)
        self.assertEqual(status, 0, err)
        self.assert_cgi_response(out, 405)
        self.assertIn("Allow: GET", out.partition("\n\n")[0].splitlines())

    def test_read_only_usb_cgi_reports_attached_preset_slots_but_disables_writes(self):
        options = ("--cgi",)
        suffix = ("", str(self.lock))
        startup = handshake(mini_handshake("4x4MINI V010"))
        status, out, err = self.run_usb(options, startup, suffix=suffix,
                                       env_extra=self.cgi_environment("/v1/capabilities"))
        self.assertEqual(status, 0, err)
        caps = self.assert_cgi_response(out, 200)
        self.assertEqual(caps["firmware"], "4x4MINI V010")
        self.assertEqual(caps["preset_slots"][-1], "U30")
        self.assertFalse(caps["preset_write"])

    def test_usb_cgi_refuses_a_fifo_as_the_lock_file_without_waiting(self):
        os.mkfifo(self.lock)
        self.cgi("/v1/meters", 503)

    def test_usb_cgi_reads_meters_under_the_shared_lock(self):
        with self.lock.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.cgi("/v1/meters", 503)
        reply = self.cgi("/v1/meters", exchanges=handshake() + [(METER_REQUEST, [METER_RESPONSE])])
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        self.assertEqual(len(reply["channels"]), 12)

    def test_usb_cgi_reads_status_without_the_ethernet_settings_snapshot(self):
        exchanges = handshake() + [(block_request(index), [BLOCKS[index]]) for index in STATUS_BLOCK_INDICES]
        result = self.cgi("/v1/status", exchanges=exchanges + [(METER_REQUEST, [METER_RESPONSE])],
                          has_meter_socket=True)
        self.assertNotIn("settings_version", result)
        self.assertEqual(result["firmware"], "FIR408 V0113P")
        self.assertEqual(len(result["channels"]), 12)
        self.assertIn("level_db", result["channels"][0])

    def test_usb_meter_daemon_reuses_one_session_and_pauses_for_cgi_reads(self):
        host, device = socket.socketpair(type=socket.SOCK_DGRAM)
        with host, device, tempfile.TemporaryFile() as errors:
            device.settimeout(2)
            env = dict(os.environ, DSP408_TEST_HIDRAW_FD=str(host.fileno()))
            passed = (host.fileno(),)
            worker_args = [*RUNNER, "--meterd", "--usb-device", DEVICE, str(self.lock), str(self.meter_socket)]
            with subprocess.Popen(worker_args, env=env, pass_fds=passed,
                                  stdout=subprocess.DEVNULL, stderr=errors) as worker:
                try:
                    deadline = time.monotonic() + 2
                    while worker.poll() is None and not self.meter_socket.is_socket() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    errors.seek(0)
                    self.assertTrue(self.meter_socket.is_socket(), errors.read().decode())
                    self.assertIsNone(worker.poll())

                    def read(operation, exchanges, firmware="DSP408 V0104", channel_count=12):
                        args = [*RUNNER, "--cgi", "--usb-device", DEVICE, *self.cgi_args(True)]
                        extra = self.cgi_environment(f"/v1/{operation}")
                        with subprocess.Popen(args, env=dict(env, **extra), pass_fds=passed,
                                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as cgi:
                            try:
                                self.exchange(device, exchanges)
                                out, err = cgi.communicate(timeout=2)
                                self.assertEqual(cgi.returncode, 0, err)
                                payload = self.assert_cgi_response(out, 200)
                                self.assertEqual(payload["firmware"], firmware)
                                self.assertEqual(len(payload["channels"]), channel_count)
                                validate_response("get", operation, 200, payload)
                                return payload
                            except BaseException:
                                cgi.kill()
                                raise

                    meters = [(METER_REQUEST, [V0104_METER_RESPONSE]), (block_request(27), [V0104_BLOCKS[27]])]
                    read("live-meters", handshake(V0104_RESPONSES) + meters)
                    time.sleep(0.3)
                    read("live-meters", meters)
                    read("meters", handshake(V0104_RESPONSES) + meters)
                    read("live-meters", handshake(V0104_RESPONSES) + meters)

                    for firmware in ("4x4MINI V010", "4x4MINIPRO V010"):
                        with self.subTest(firmware=firmware):
                            # The unused high compressor bits require no block queries.
                            mini = handshake(mini_handshake(firmware)) + [(METER_REQUEST, [mini_meter(0x80, 1, 0)])]
                            direct = read("meters", mini, firmware, 8)
                            self.assertEqual(read("live-meters", mini, firmware, 8), direct)
                            self.assertIs(direct["input_signal"], True)
                            self.assertIs(direct["input_clip"], False)
                            self.assertIs(direct["channels"][-1]["output_dynamics"]["overview_indicator"], False)
                finally:
                    worker.terminate()
                    try:
                        worker.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        worker.kill()
                        worker.wait(timeout=3)
            self.assertEqual(worker.returncode, 0)
            self.assertFalse(self.meter_socket.exists())

    def test_usb_meter_daemon_stops_during_an_unanswered_handshake(self):
        host, device = socket.socketpair(type=socket.SOCK_DGRAM)
        with host, device:
            device.settimeout(2)
            env = dict(os.environ, DSP408_TEST_HIDRAW_FD=str(host.fileno()))
            args = [*RUNNER, "--meterd", "--usb-device", DEVICE, str(self.lock), str(self.meter_socket)]
            with subprocess.Popen(args, env=env, pass_fds=(host.fileno(),), stderr=subprocess.DEVNULL) as worker:
                try:
                    deadline = time.monotonic() + 2
                    while worker.poll() is None and not self.meter_socket.is_socket() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertTrue(self.meter_socket.is_socket())
                    with socket.socket(socket.AF_UNIX) as client:
                        client.connect(str(self.meter_socket))
                        client.sendall(b"M")
                        self.assertEqual(device.recv(256), b"\0" + REQUESTS[0].ljust(64, b"\0"))
                        worker.terminate()
                        self.assertEqual(worker.wait(timeout=1), 0)
                    self.assertFalse(self.meter_socket.exists())
                    with self.lock.open("a") as lock:
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait(timeout=2)


def mini_link_reads(inputs, outputs):
    config = bytearray(480)
    for index, (input_mask, output_mask) in enumerate(zip(inputs, outputs, strict=True)):
        pack_into("<H", config, 38 + 24 * index, input_mask)
        pack_into("<H", config, 184 + 74 * index, output_mask)
        pack_into("<H", config, 120 + 74 * index, 0x0f)
    blocks = (0, 1, 2, 3, 5, 6, 8)
    return [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
            for index in blocks]


def mini_status_fixture():
    config = bytearray(480)
    config[2:16] = b"Working\0JUNK  "
    names = (b" A \0TAIL", b'L "B"\0ZZ', b"00000008", bytes(8),
             b" MAIN   ", b"\xe4\x1bSub\0xx", b"OUT3\0xxx", b"Sub 4\0xx")
    for address, name in zip((16, 40, 64, 88, 112, 186, 260, 334), names, strict=True):
        config[address:address + 8] = name
    for index, (gain, phase) in enumerate(zip((0, 79, 80, 81), (0, 1, 0x100, 0), strict=True)):
        pack_into("<2H", config, 34 + 24 * index, gain, phase)
    for index, (gain, phase, delay) in enumerate(zip(
            (280, 283, 400, 200), (1, 0, 1, 0), (0, 1, 96, 32640), strict=True)):
        pack_into("<3H", config, 178 + 74 * index, gain, phase, delay)
    for address, ratio in ((170, 7), (244, 0), (318, 15), (392, 2)):
        config[address] = ratio
    pack_into("<2H", config, 408, 0x0005, 0x000A)
    return config


def mini_status_reads(config, blocks=(0, 1, 2, 3, 5, 6, 8)):
    return [(block_request(index), [configuration_frame(index, config[index * 50:(index + 1) * 50])])
            for index in blocks]


def mini_handshake(firmware):
    model = firmware.encode("ascii")
    init_reply = bytes.fromhex("10 02 01 00 02 10 1E 10 03 0C")
    device_reply = with_checksum(b"\x10\x02\x01\x00" + bytes((len(model) + 1, 0x13)) + model + b"\x10\x03")
    system_reply = bytes.fromhex("10 02 01 00 08 2C 00 00 00 00 00 00 01 10 03 25")
    return init_reply, device_reply, system_reply


def mini_meter(compressor, signal, clip):
    # The eight slots are from the original Mini dispatcher fixture.
    header_and_slots = bytes.fromhex(
        "10 02 01 00 1C 40 23 01 45 00 08 00 40 00 00 00 00 00 10 00 00 FF FF FF 00 90 00 20 10 30"
    )
    return with_checksum(header_and_slots + bytes((compressor, signal, clip)) + b"\x10\x03")


def handshake(responses=RESPONSES):
    return [(request, [reply]) for request, reply in zip(REQUESTS, responses, strict=True)]


if __name__ == "__main__":
    unittest.main()
