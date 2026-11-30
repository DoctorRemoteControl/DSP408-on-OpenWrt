from decimal import Decimal
import fcntl
from io import BytesIO
import json
import os
from pathlib import Path
import shlex
import socket
import socketserver
import struct
import subprocess
import tarfile
import tempfile
import threading
import unittest
from urllib.parse import urlencode

from api_contract import (API_PATH, DOCUMENT, operation, query_schema, reject_non_json_number,
                          request_schema, validate, validate_response)
from run_web_live import live_archive
from run_web_service import cgi_wrapper
from test_info import (ACK, MATRIX_BLOCK_INDICES, COMPACT_TONE_PROFILES, compact_tone_frame, compact_tone_request, ACTIVE_SLOT_REQUEST, BLOCKS, FIR_IMPORT_TAPS, FIR_IMPORT_TEXT, FIR_OUT8_METADATA_REQUESTS,
                       FIR_OUT8_WINDOW_REQUESTS, GAIN_REQUEST, METER_REQUEST, METER_RESPONSE,
                       OUT8_BLOCK_REQUEST, PRESET_FLAGS_REQUEST, REQUESTS, RESPONSES, RUNNER, SESSION_CONFIRM_REQUEST,
                       STATUS_BLOCK_INDICES, V0104_BLOCKS, V0104_METER_RESPONSE, V0104_RESPONSES,
                       V0104_CROSSOVER_INDICES, V0104_STATUS_BLOCK_INDICES, block_changed, block_fields, block_request,
                       fir_import_requests, fir_out8_metadata, fir_out8_readback,
                       fir_window_request, fir_window_response,
                       preset_flags_response, preset_rename_request, preset_request, preset_response,
                       compact_crossover_data, compact_crossover_frames, compact_scalar_data, compact_scalar_request,
                       compact_dynamics_data, compact_dynamics_request,
                       compact_matrix_data, matrix_request, compact_peq_data, compact_peq_request,
                       compact_status_indices, compact_v0104_handshake,
                       preset_write_request, v0104_crossover_blocks, v0104_crossover_edit_exchange,
                       COMPACT_LINK_PROFILES, FIR_OUTPUT_LINK_BLOCKS, FIR408_LINK_HANDSHAKES,
                       compact_link_exchanges, configuration_frame,
                       fir408_link_exchanges, v0104_link_exchanges,
                       v0104_matrix_blocks, v0104_preset_catalog, v0104_preset_requests,
                       v0104_status_blocks, v0104p_settings_exchanges, V0104P_SETTINGS_INDICES,
                       DSP408_TONE_BLOCK, V0104_TONE_READING, V0104P_TONE_HANDSHAKE, V0104P_TONE_READING,
                       dsp408_tone_frame, with_checksum)
from web_mock import make_server


HOST = "127.0.0.1"
ORIGIN = "http://192.168.1.1:8080"
CHANNELS = ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4",
            "Out5", "Out6", "Out7", "Out8"]
GAIN_FORM = "op=gain&channel=Out8&value=-14.12"
MUTE_FORM = "op=mute&channel=Out8&value=on"
MUTE_REQUEST = bytes.fromhex("10 02 00 01 03 35 0B 01 10 03 3C")
FIR_UPLOAD_QUERY = "op=fir-upload&channel=InA&value=WebTest"

# Representative typed requests for the ordinary DSP control forms.
DSP_WRITES = (
    ("gain", "Out8", -14.12),
    ("mute", "InB", "on"),
    ("delay", "InA", 12.5),
    ("phase", "Out1", "inverted"),
    ("name", "Out2", 'A+B&"= 1'),
    ("route", "Out1", "InA+InD"),
    ("matrix-gain", "Out3", "InD", -7.5),
    ("limiter", "Out6", -9.4, 4, 300, 2000, 6),
    ("gate", "InC", -9.4, 300, 2000, 999),
    ("input-compressor", "InD", -9.4, 4, 300, 2000, 6, 1000, 7),
    ("peq", "Out8", 9, 20160, 128, 12, "allpass2", "on"),
    ("crossover", "Out2", "hp", 40, "bs48"),
    ("crossover", "Out2", "lp", 20160, "lr48"),
    ("fir-generator", "Out2", "highpass", "sinc", 250, 20160, 512),
    ("fir-mode", "Out7", "fir"),
)


def control_form(channel, value, *arguments):
    return dict(channel=channel, value=value,
                **{f"arg{index}": item for index, item in enumerate(arguments, 1)})


class WebTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.lock = Path(temporary.name) / "dsp408.lock"

    def cgi(self, server, *, method="GET", query="", body="", origin=ORIGIN,
            content_type="application/x-www-form-urlencoded", content_length=None,
            path_info="", meter_socket=None, runner=RUNNER, configured_origin=ORIGIN, readback=False):
        env = dict(os.environ, REQUEST_METHOD=method, QUERY_STRING=query, PATH_INFO=path_info)
        env.pop("HTTP_ORIGIN", None)
        env.pop("CONTENT_TYPE", None)
        env.pop("CONTENT_LENGTH", None)
        env.pop("HTTP_X_DSP408_READBACK", None)
        if readback:
            env["HTTP_X_DSP408_READBACK"] = "1"
        if origin is not None:
            env["HTTP_ORIGIN"] = origin
        if method == "POST":
            env["CONTENT_TYPE"] = content_type
            if content_length is None:
                content_length = len(body.encode())
            env["CONTENT_LENGTH"] = str(content_length)
        args = [*runner, "--cgi", HOST, str(server.getsockname()[1]), configured_origin, str(self.lock)]
        if meter_socket is not None:
            args.append(str(meter_socket))
        return subprocess.run(
            args,
            input=body, env=env, text=True, capture_output=True, timeout=8,
        )

    def assert_response(self, result, expected_status):
        headers, separator, body = result.stdout.partition("\n\n")
        self.assertTrue(separator, f"Missing CGI response headers: {result.stderr}")
        fields = dict(line.split(": ", 1) for line in headers.splitlines())
        self.assertEqual(fields["Status"].split()[0], str(expected_status), result.stdout)
        self.assertEqual(fields["Content-Type"].split(";")[0], "application/json")
        self.assertIn("no-store", fields["Cache-Control"].split(", "))
        decoded = json.loads(body, parse_constant=reject_non_json_number)
        self.assertIsInstance(decoded, dict)
        return decoded

    def assert_api_response(self, method, operation_name, result, expected_status):
        payload = self.assert_response(result, expected_status)
        validate_response(method, operation_name, expected_status, payload)
        return payload

    def request(self, exchange=(), **cgi_request):
        with socket.socket() as server:
            server.bind((HOST, 0))
            server.listen(1)
            server.settimeout(6)
            errors = []

            def reply():
                try:
                    with server.accept()[0] as client:
                        client.settimeout(5)
                        with client.makefile("rb") as stream:
                            for expected, response in exchange:
                                received = stream.read(len(expected))
                                if received != expected:
                                    raise ValueError(f"Expected {expected.hex(' ')}, received "
                                                     f"{received.hex(' ')}")
                                client.sendall(response)
                            client.shutdown(socket.SHUT_WR)
                            if stream.read(1):
                                raise ValueError("Unexpected additional DSP command")
                except (OSError, ValueError) as exc:
                    errors.append(exc)

            thread = None
            if exchange:
                thread = threading.Thread(target=reply, daemon=True)
                thread.start()
            result = self.cgi(server, **cgi_request)
            if thread is not None:
                thread.join(timeout=7)
                self.assertFalse(thread.is_alive(), "Test connection did not close")
                self.assertFalse(errors, f"{errors}: {result.stdout}{result.stderr}")
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()
            return result

    def test_capabilities_reports_supported_channels_without_connecting(self):
        result = self.request(query="op=capabilities", origin=None)
        reply = self.assert_response(result, 200)
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        self.assertIs(reply["preset_write"], True)
        self.assertEqual(reply["fir_import_channels"], ["InA", "InB", "Out8"])
        self.assertEqual(reply["write_channels"]["--set-gain"], CHANNELS)
        self.assertEqual(reply["write_channels"]["--set-mute"], CHANNELS)

    def test_meter_endpoints_reject_incomplete_json_after_a_success_byte(self):
        socket_path = self.lock.parent / "meter.sock"
        commands = []

        class MeterReply(socketserver.BaseRequestHandler):
            def handle(self):
                commands.append(self.request.recv(1))
                self.request.sendall(b"\x00" + payload)

        partial_replies = (
            b'{"firmware":"FIR408 V0113P","channels":[{"id":"InA","level_db":-8.0}',
            b'{"channels":[{"id":"InA","name":"Incomplete }',
            b'{"channels":[{"id":"InA"}}',
            b'{"channels":[]}{"channels":[]}',
        )
        with socketserver.UnixStreamServer(str(socket_path), MeterReply) as meter:
            thread = threading.Thread(target=meter.serve_forever,
                                      kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            try:
                for operation, command in (("live-meters", b"M"), ("status", b"S")):
                    for payload in partial_replies:
                        with self.subTest(operation=operation, payload=payload):
                            result = self.request(path_info=f"/v1/{operation}", meter_socket=socket_path)
                            response = self.assert_api_response("get", operation, result, 503)
                            self.assertFalse(response["ok"])
                            self.assertEqual(commands[-1], command)

                status = {"firmware": "FIR408 V0113P", "preset_name": 'Test } [ "', "channels": [
                    {"id": channel, "name": 'A{}["\\]', "gain_db": 0, "delay_ms": 0, "phase": "normal",
                     "muted": False, "level_db": -8, "limiter_active": False if channel.startswith("Out") else None,
                     "clip": None if channel in ("InC", "InD") else False}
                    for channel in CHANNELS
                ]}
                payload = json.dumps(status).encode() + b"\n"
                result = self.request(path_info="/v1/status", meter_socket=socket_path)
                self.assertEqual(self.assert_api_response("get", "status", result, 200), status)
            finally:
                meter.shutdown()
                thread.join(timeout=3)

    def test_api_discovery_describes_operations_without_connecting(self):
        api = self.assert_response(self.request(path_info="/v1", origin=None), 200)
        self.assertEqual(api["version"], 1)
        self.assertEqual(api["openapi"], "/openapi.json")
        self.assertIs(api["write_enabled"], True)
        self.assertNotIn("live-meters", api["read"])
        self.assertNotIn("mini-links", api["read"])
        self.assertNotIn("mini-links-json", api["read"])
        self.assertEqual(api["read"]["status"], {"query": [], "response": "json"})
        self.assertEqual(api["read"]["peq"], {"query": ["channel"], "response": "text"})
        for operation in ("gain", "mute", "delay", "phase", "name"):
            self.assertEqual(api["write"][operation], {
                "form": ["channel", "value"], "optional_form": ["settings_version", "readback"],
            })
        self.assertEqual(api["write"]["preset-recall"], {
            "form": ["value"], "optional_form": ["arg1", "settings_version"],
        })
        self.assertEqual(api["write"]["preset-store"], {
            "form": ["value", "arg1", "arg2"], "optional_form": ["settings_version"],
        })
        self.assertEqual(api["write"]["fir-upload"], {
            "query": ["channel", "value"], "optional_query": ["settings_version"], "content_type": "text/plain",
        })

    def test_configuration_dump_matches_each_firmware_block_count(self):
        fir_blocks = [BLOCKS[index] for index in range(32)]
        for handshake, blocks, other_count in ((RESPONSES, fir_blocks, 29), (V0104_RESPONSES, V0104_BLOCKS, 32)):
            with self.subTest(blocks=len(blocks)):
                requests = (*REQUESTS, *(block_request(index) for index in range(len(blocks))))
                result = self.request(tuple(zip(requests, (*handshake, *blocks), strict=True)),
                                      path_info="/v1/dump")
                dump = self.assert_api_response("get", "dump", result, 200)
                self.assertEqual(dump["summary"]["blocks_total"], len(blocks))
                self.assertEqual(len(dump["blocks"]), len(blocks))
                self.assertEqual(bytes.fromhex(dump["blocks"][-1]["raw_hex"]), blocks[-1])

                inconsistent = dump | {"summary": {"blocks_total": other_count}}
                with self.assertRaises(AssertionError):
                    validate_response("get", "dump", 200, inconsistent)

    def test_wlan_operations_use_the_local_helper_and_send_wifi_credentials_over_stdin(self):
        origin = "https://192.168.1.1:8443"
        binary = self.lock.parent / "dsp408-info"
        binary.symlink_to(Path(RUNNER[0]).resolve())
        helper = self.lock.parent / "dsp408-wlan.sh"
        helper.write_text('''#!/bin/sh
set -eu
case "$1" in
    status) printf '{"ok":true,"phase":"idle"}\\n';;
    scan)
        printf '%s\\n' '{"ok":true,"networks":[{"ssid":"Test","band":"5g","channel":36,"signal":-43,"secure":true}]}';;
    connect)
        [ "$#" -eq 1 ]
        IFS= read -r band
        IFS= read -r ssid
        IFS= read -r secret
        IFS= read -r channel
        [ "$band" = 5g ]
        [ "$ssid" = "A '\\$ \\\" B" ]
        [ "$secret" = "test secret#9" ]
        [ "$channel" = 36 ]
        printf '{"ok":true,"phase":"connecting"}\\n';;
    *) exit 1;;
esac
''')
        helper.chmod(0o700)
        request = {"runner": [str(binary)], "configured_origin": origin, "origin": origin}
        with self.lock.open("wb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            for name in ("wlan-status", "wlan-scan"):
                self.assert_api_response("get", name, self.request(path_info=f"/v1/{name}", **request), 200)
            form = {"channel": "5g", "value": 'A \'$ " B', "arg1": "test secret#9", "arg2": 36}
            validate(request_schema("wlan-connect"), form, "wlan-connect")
            result = self.request(path_info="/v1/wlan-connect", method="POST", body=urlencode(form), **request)
            self.assertEqual(self.assert_api_response("post", "wlan-connect", result, 202)["phase"], "connecting")
            self.assertNotIn("test secret#9", result.stdout + result.stderr)

    def test_wlan_operations_require_https_and_validate_channel_and_credentials(self):
        origin = "https://192.168.1.1:8443"
        binary = self.lock.parent / "dsp408-info"
        binary.symlink_to(Path(RUNNER[0]).resolve())
        request = {"runner": [str(binary)], "configured_origin": origin, "origin": origin}
        base = {"channel": "2g", "value": "Network", "arg1": "", "arg2": 11}
        for status, options in ((403, {"configured_origin": "", "origin": None}),
                                (503, {"configured_origin": origin})):
            result = self.request(path_info="/v1/wlan-status", **(request | options))
            self.assert_api_response("get", "wlan-status", result, status)
        self.assert_response(self.request(path_info="/v1/wlan-connect", **request), 405)
        schema = request_schema("wlan-connect")
        valid_channels = {"2g": (1, 14), "5g": (32, 177)}
        for band, (first, last) in valid_channels.items():
            for channel, expected in ((first - 1, 400), (first, 503), (last, 503), (last + 1, 400)):
                with self.subTest(band=band, channel=channel):
                    form = base | {"channel": band, "arg2": channel}
                    if expected == 503:  # Valid settings reach the unavailable helper.
                        validate(schema, form, "wlan-connect")
                    else:
                        with self.assertRaisesRegex(AssertionError, "wlan-connect"):
                            validate(schema, form, "wlan-connect")
                    result = self.request(path_info="/v1/wlan-connect", method="POST", body=urlencode(form), **request)
                    self.assert_api_response("post", "wlan-connect", result, expected)
        for changed in ({"arg1": "kurz"}, {"channel": "6g"}, {"value": "x" * 33}):
            with self.subTest(changed=changed):
                with self.assertRaisesRegex(AssertionError, "wlan-connect"):
                    validate(schema, base | changed, "wlan-connect")
                result = self.request(path_info="/v1/wlan-connect", method="POST",
                                      body=urlencode(base | changed), **request)
                self.assert_api_response("post", "wlan-connect", result, 400)
        result = self.request(path_info="/v1/wlan-connect", method="POST", configured_origin=origin,
                              origin="https://different.example:8443", body=urlencode(base))
        self.assert_api_response("post", "wlan-connect", result, 403)

    def test_unsupported_api_paths_do_not_dispatch(self):
        for path in ("/v2", "/v1/", "/v1/extra"):
            with self.subTest(path=path):
                self.assert_response(self.request(path_info=path, query="op=capabilities"), 404)
        self.assert_response(self.request(), 400)

    def test_mini_link_reads_do_not_contact_the_lan_broker(self):
        socket_path = self.lock.with_suffix(".sock")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as broker:
            broker.bind(str(socket_path))
            broker.listen()
            with self.lock.open("wb") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                for operation in ("mini-links", "mini-links-json"):
                    self.assert_api_response("get", operation, self.request(
                        path_info=f"/v1/{operation}", meter_socket=socket_path), 404)
                    self.assert_api_response("get", operation, self.request(
                        query=f"op={operation}", meter_socket=socket_path), 404)
                    result = subprocess.run([*RUNNER, "--control", str(self.lock), str(socket_path), "get", operation],
                                            text=True, capture_output=True, timeout=3)
                    self.assert_response(result, 404)
            broker.setblocking(False)
            with self.assertRaises(BlockingIOError):
                broker.accept()

    def test_named_operations_reject_conflicting_or_misplaced_arguments(self):
        for status, request in (
            (400, {"path_info": "/v1/status", "query": "op=meters"}),
            (400, {"path_info": "/v1/peq"}),
            (404, {"path_info": "/v1/gain"}),
            (403, {"path_info": "/v1/gain", "method": "POST", "origin": None}),
            (400, {"path_info": "/v1/gain", "method": "POST", "body": GAIN_FORM}),
            (400, {"path_info": "/v1/gain", "query": "value=-1", "method": "POST",
                   "body": "channel=Out8&value=-14.12"}),
            (400, {"path_info": "/v1/gain", "method": "POST",
                   "body": "channel=Out8&value=-14.12&readback=0"}),
            (400, {"path_info": "/v1/gain", "method": "POST",
                   "body": "channel=Out8&value=-14.12&readback=1&readback=1"}),
            (400, {"path_info": "/v1/route", "method": "POST",
                   "body": "channel=Out8&value=InA&readback=1"}),
            (403, {"path_info": "/v1/gain", "method": "POST", "origin": None,
                   "body": "channel=Out8&value=-14.12&readback=1"}),
        ):
            with self.subTest(request=request):
                self.assert_response(self.request(**request), status)

    def test_openapi_covers_the_discovered_operations_and_their_parameters(self):
        index = self.assert_response(self.request(path_info="/v1", meter_socket=self.lock), 200)
        capabilities = self.assert_response(self.request(path_info="/v1/capabilities"), 200)
        document = DOCUMENT
        paths = document["paths"]
        self.assertIn("get", paths[API_PATH])
        operations = {(path.removeprefix(API_PATH + "/"), method)
                      for path, methods in paths.items() if path.startswith(API_PATH + "/")
                      for method, operation in methods.items() if not operation.get("x-dsp408-usb-only")}
        self.assertEqual(operations, {(op, "get") for op in index["read"]} |
                         {(op, "post") for op in index["write"]})
        for group, method in (("read", "get"), ("write", "post")):
            for name, discovered in index[group].items():
                with self.subTest(method=method, operation=name):
                    operation = paths[f"{API_PATH}/{name}"][method]
                    parameters = [parameter for parameter in operation["parameters"] if parameter.get("in") == "query"]
                    self.assertEqual({parameter["name"] for parameter in parameters if parameter.get("required")},
                                     set(discovered.get("query", [])))
                    self.assertEqual({parameter["name"] for parameter in parameters if not parameter.get("required")},
                                     set(discovered.get("optional_query", [])))
                    if "form" in discovered:
                        schema = operation["requestBody"]["content"]["application/x-www-form-urlencoded"]["schema"]
                        self.assertEqual(set(schema["required"]), set(discovered["form"]))
                        self.assertEqual({name for name, field in schema["properties"].items()
                                          if not field.get("x-dsp408-usb-only")},
                                         set(discovered["form"]) | set(discovered.get("optional_form", [])))
                        channels = capabilities["write_channels"].get(f"--set-{name}")
                        if channels:
                            if name == "crossover":
                                # Capabilities describe the persistent FIR408 console. The direct V0104 path also writes inputs.
                                channels = [*CHANNELS[:4], *channels]
                            channel = schema["properties"]["channel"]
                            if "$ref" in channel:
                                channel = document["components"]["schemas"][channel["$ref"].rsplit("/", 1)[1]]
                            self.assertEqual(channel["enum"], channels)
                    if "content_type" in discovered:
                        self.assertIn(discovered["content_type"], operation["requestBody"]["content"])
                    if name in ("fir-windows", "fir-backup", "fir-upload"):
                        channel = next(item["schema"] for item in operation["parameters"]
                                       if item.get("name") == "channel")
                        self.assertEqual(channel["enum"], capabilities["fir_import_channels"])

    def test_dsp_read_responses_match_openapi(self):
        server = self.start_preview_dsp()
        queries = {
            "peq": {"channel": "InA"}, "peq-json": {"channel": "Out8"},
            "fir-mode": {"channel": "Out8"}, "fir-mode-json": {"channel": "Out8"},
            "fir-windows": {"channel": "InA"},
            "fir-backup": {"channel": "InA"},
            "fir-file-name": {"channel": "Out8"},
            "fir-window": {"channel": "InA", "value": 39},
            "preset-name": {"value": "active"}, "preset-name-json": {"value": "U19"},
        }
        for path, methods in DOCUMENT["paths"].items():
            name = path[len(API_PATH):].lstrip("/")
            if "get" not in methods or name.startswith("wlan-") or name in (
                    "live-meters", "cached-status", "refresh-status", "output-compressors", "output-compressors-json"):
                continue
            with self.subTest(operation=name):
                query = queries.get(name, {})
                parameters = {item["name"]: item["schema"] for item in operation("get", name)["parameters"]
                              if item.get("in") == "query"}
                self.assertEqual(set(query), set(parameters))
                for key, value in query.items():
                    validate(parameters[key], value, f"{name}.{key}")
                result = self.cgi(server, path_info="/v1" + path.removeprefix(API_PATH), query=urlencode(query))
                # The preview fixture uses the FIR408 LAN API.
                status = 404 if methods["get"].get("x-dsp408-usb-only") else (
                    409 if name in ("test-tone", "link-edit-capabilities") else 200)
                self.assert_api_response("get", name, result, status)

    def test_dsp_numeric_boundaries_match_openapi(self):
        server = self.start_preview_dsp()
        for name, channel, *values in DSP_WRITES:
            form = control_form(channel, *values)
            schema = request_schema(name)
            for key, field in schema["properties"].items():
                for keyword, sign in (("minimum", -1), ("maximum", 1)):
                    if keyword not in field:
                        continue
                    bound = field[keyword]
                    with self.subTest(operation=name, channel=channel, field=key, limit=keyword, value=bound):
                        accepted = form | {key: bound}
                        validate(schema, accepted, f"{name}.{key} {keyword}")
                        result = self.cgi(server, method="POST", path_info=f"/v1/{name}", body=urlencode(accepted))
                        self.assert_api_response("post", name, result, 200)

                        step = Decimal(1) if field["type"] == "integer" else Decimal("0.0001")
                        rejected = form | {key: Decimal(str(bound)) + sign * step}
                        result = self.request(method="POST", path_info=f"/v1/{name}", body=urlencode(rejected))
                        self.assert_api_response("post", name, result, 400)

    def test_dsp_additional_constraints_match_openapi(self):
        server = self.start_preview_dsp()
        forms = {name: control_form(channel, *values) for name, channel, *values in DSP_WRITES}
        for name, accepted, rejected in (
            ("peq", forms["peq"] | {"channel": "InA", "value": 8},
                    forms["peq"] | {"channel": "InA", "value": 9}),
            ("fir-generator", forms["fir-generator"], forms["fir-generator"] | {"arg4": 257}),
            ("name", forms["name"] | {"value": "x" * 8}, forms["name"] | {"value": "x" * 9}),
        ):
            with self.subTest(operation=name):
                schema = request_schema(name)
                validate(schema, accepted, name)
                with self.assertRaisesRegex(AssertionError, name):
                    validate(schema, rejected, name)
                path = f"/v1/{name}"
                result = self.cgi(server, method="POST", path_info=path, body=urlencode(accepted))
                self.assert_api_response("post", name, result, 200)
                result = self.request(method="POST", path_info=path, body=urlencode(rejected))
                self.assert_api_response("post", name, result, 400)

        bounds = query_schema("get", "fir-window", "value")
        for bound, direction in ((bounds["minimum"], -1), (bounds["maximum"], 1)):
            with self.subTest(operation="fir-window", bound=bound):
                query = urlencode({"channel": "InA", "value": bound})
                result = self.cgi(server, path_info="/v1/fir-window", query=query)
                self.assert_api_response("get", "fir-window", result, 200)
                query = urlencode({"channel": "InA", "value": bound + direction})
                result = self.request(path_info="/v1/fir-window", query=query)
                self.assert_api_response("get", "fir-window", result, 400)

    def test_persistent_api_applies_listener_access_rules_to_versioned_requests(self):
        base = self.lock.parent
        binary = base / "dsp408-info"
        binary.write_text(f'#!/bin/sh\nexec {shlex.join(RUNNER)} "$@"\n')
        binary.chmod(0o700)
        wrapper = cgi_wrapper(str(base), "127.0.0.1", 9761, "192.168.0.2", 8080, 8443)
        http = dict(os.environ, PATH_INFO="/v1", QUERY_STRING="", REQUEST_METHOD="GET",
                    HTTP_X_HTTP_METHOD_OVERRIDE="GET", HTTP_HOST="dsp408.lan:8080",
                    HTTPS="", REMOTE_USER="")
        https = dict(http, HTTPS="on", HTTP_HOST="dsp408.lan:8443", REMOTE_USER="dsp")

        def invoke(env):
            return subprocess.run(["sh", "-c", wrapper], env=env, input="", text=True,
                                  capture_output=True, timeout=8)

        reader = self.assert_response(invoke(http), 200)
        self.assertIs(reader["write_enabled"], False)
        self.assertEqual(reader["write"], {})
        self.assertIn("live-meters", reader["read"])
        self.assert_response(invoke(dict(http, REQUEST_METHOD="POST")), 405)
        self.assert_response(invoke(dict(http, HTTP_X_HTTP_METHOD_OVERRIDE="")), 403)
        self.assert_response(invoke(dict(https, REMOTE_USER="")), 403)
        self.assert_response(invoke(dict(https, HTTP_HOST="invalid.lan:8443")), 403)
        editor = self.assert_response(invoke(https), 200)
        self.assertIs(editor["write_enabled"], True)
        self.assertIn("gain", editor["write"])

    def test_fir_upload_accepts_plain_text_and_returns_success_after_readback(self):
        server = self.start_preview_dsp()
        name = "A+B&= 12"
        query = dict(channel="InA", value=name)
        for key, value in query.items():
            validate(query_schema("post", "fir-upload", key), value, f"fir-upload.{key}")
        schema = request_schema("fir-upload", "text/plain")
        body = FIR_IMPORT_TEXT.ljust(schema["maxLength"])
        validate(schema, body, "fir-upload")
        result = self.cgi(server, path_info="/v1/fir-upload", method="POST", query=urlencode(query), body=body,
                          content_type='text/plain; charset="UTF-8"')
        self.assert_api_response("post", "fir-upload", result, 200)
        oversized = self.request(path_info="/v1/fir-upload", method="POST", query=urlencode(query),
                                 body=body + " ", content_type="text/plain")
        self.assert_api_response("post", "fir-upload", oversized, 400)
        reply = self.assert_response(self.cgi(server, query="op=fir-windows&channel=InA"), 200)
        self.assertEqual(struct.pack("<512f", *reply["coefficients"]),
                         struct.pack("<512f", *FIR_IMPORT_TAPS))
        saved = self.cgi(server, path_info="/v1/fir-file-name", query="channel=InA")
        self.assertEqual(self.assert_response(saved, 200),
                         {"firmware": "FIR408 V0113P", "channel": "InA", "name": name})

    def test_inb_fir_upload_and_stored_filename_readback(self):
        server = self.start_preview_dsp()
        upload = self.cgi(server, path_info="/v1/fir-upload", method="POST",
                          query="channel=InB&value=InputB", body=FIR_IMPORT_TEXT, content_type="text/plain")
        self.assert_api_response("post", "fir-upload", upload, 200)
        coefficients = self.cgi(server, path_info="/v1/fir-windows", query="channel=InB")
        reply = self.assert_api_response("get", "fir-windows", coefficients, 200)
        self.assertEqual(reply["channel"], "InB")
        self.assertEqual(struct.pack("<512f", *reply["coefficients"]), struct.pack("<512f", *FIR_IMPORT_TAPS))
        saved = self.cgi(server, path_info="/v1/fir-file-name", query="channel=InB")
        self.assertEqual(self.assert_api_response("get", "fir-file-name", saved, 200)["name"], "InputB")

    def test_fir_backup_returns_the_name_and_bit_exact_coefficients(self):
        server = self.start_preview_dsp()
        upload = self.cgi(server, path_info="/v1/fir-upload", method="POST",
                          query="channel=Out8&value=Original", body=FIR_IMPORT_TEXT, content_type="text/plain")
        self.assert_api_response("post", "fir-upload", upload, 200)
        result = self.cgi(server, path_info="/v1/fir-backup", query="channel=Out8",
                          origin=None, configured_origin="")
        backup = self.assert_api_response("get", "fir-backup", result, 200)
        self.assertEqual((backup["firmware"], backup["channel"], backup["name"]),
                         ("FIR408 V0113P", "Out8", "Original"))
        self.assertEqual(struct.pack("<512f", *backup["coefficients"]), struct.pack("<512f", *FIR_IMPORT_TAPS))

    def test_fir_backup_rejects_an_unsupported_channel_before_connecting(self):
        result = self.request(path_info="/v1/fir-backup", query="channel=Out1",
                              origin=None, configured_origin="")
        self.assert_api_response("get", "fir-backup", result, 400)

    def test_fir_backup_reports_unavailable_coefficients(self):
        with self.subTest(channel="InB", source="preview"):
            result = self.cgi(self.start_preview_dsp(), path_info="/v1/fir-backup", query="channel=InB")
            error = self.assert_api_response("get", "fir-backup", result, 409)
            self.assertEqual(error, {"ok": False, "error": "The DSP has no readable FIR coefficients for this channel."})

        with self.subTest(channel="InB", source="shared window"):
            result = self.request([
                *zip(REQUESTS, RESPONSES),
                (block_request(0x1D), BLOCKS[0x1D]),
                (fir_window_request(157), fir_window_response(157, bytes(28))),
            ], path_info="/v1/fir-backup", query="channel=InB")
            self.assert_api_response("get", "fir-backup", result, 409)

    def test_fir_backup_does_not_treat_corrupt_or_incomplete_data_as_empty(self):
        first_window = bytes(52)
        infinity = struct.pack("<f", float("inf"))
        for case, windows in (
            ("nonfinite tap", (fir_window_response(0, infinity + first_window[4:]),)),
            ("mixed empty and valid taps", (fir_window_response(0, b"\xff" * 4 + first_window[4:]),)),
            ("missing later window", (fir_window_response(0, first_window), fir_window_response(1, b""))),
            ("connection closed without a window", (b"",)),
        ):
            with self.subTest(case=case):
                result = self.request([
                    *zip(REQUESTS, RESPONSES),
                    (block_request(0x1D), BLOCKS[0x1D]),
                    *zip((fir_window_request(index) for index in range(len(windows))), windows),
                ], path_info="/v1/fir-backup", query="channel=InA")
                self.assert_api_response("get", "fir-backup", result, 502)

    def test_fir_filenames_are_available_on_the_read_only_api(self):
        for channel, block, offset in (("InC", 0x1D, 26), ("Out1", 0x1D, 42), ("Out2", 0x1E, 0)):
            with self.subTest(channel=channel):
                name = channel + "File"
                recorded = name.encode("ascii").ljust(8, b"\x00")
                result = self.request([
                    *zip(REQUESTS, RESPONSES),
                    (block_request(block), block_fields(block, (offset, recorded))),
                ], path_info="/v1/fir-file-name", query=f"channel={channel}", origin=None, configured_origin="")
                saved = self.assert_api_response("get", "fir-file-name", result, 200)
                self.assertEqual(saved, {"firmware": "FIR408 V0113P", "channel": channel, "name": name})

    def test_out8_fir_upload_returns_success_after_verified_dsp_readback(self):
        name = "Out8 +?"
        query = urlencode(dict(channel="Out8", value=name))
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name, channel="Out8"))
        result = self.request([
            *zip(REQUESTS, RESPONSES), *((write, ACK) for write in writes),
            *zip(FIR_OUT8_WINDOW_REQUESTS, fir_out8_readback(FIR_IMPORT_TAPS)),
            *zip(FIR_OUT8_METADATA_REQUESTS, fir_out8_metadata(name)),
        ], path_info="/v1/fir-upload", method="POST", query=query, body=FIR_IMPORT_TEXT,
           content_type="text/plain; charset=UTF-8")
        self.assertIs(self.assert_response(result, 200)["ok"], True)

    def test_out8_fir_windows_returns_the_out8_taps(self):
        result = self.request([
            *zip(REQUESTS, RESPONSES),
            *zip(FIR_OUT8_WINDOW_REQUESTS, fir_out8_readback(FIR_IMPORT_TAPS)),
        ], path_info="/v1/fir-windows", query="channel=Out8")
        reply = self.assert_api_response("get", "fir-windows", result, 200)
        self.assertEqual(reply["channel"], "Out8")
        self.assertEqual(struct.pack("<512f", *reply["coefficients"]),
                         struct.pack("<512f", *FIR_IMPORT_TAPS))

    def test_preview_keeps_ina_coefficients_when_importing_out8(self):
        server = self.start_preview_dsp()
        ina_query = "op=fir-windows&channel=InA"
        ina_before = self.assert_response(self.cgi(server, query=ina_query), 200)

        upload = self.cgi(server, path_info="/v1/fir-upload", method="POST",
                          query="channel=Out8&value=Preview8", body=FIR_IMPORT_TEXT,
                          content_type="text/plain")
        self.assertIs(self.assert_response(upload, 200)["ok"], True)

        out8 = self.assert_response(self.cgi(server, query="op=fir-windows&channel=Out8"), 200)
        self.assertEqual(struct.pack("<512f", *out8["coefficients"]),
                         struct.pack("<512f", *FIR_IMPORT_TAPS))
        saved = self.cgi(server, path_info="/v1/fir-file-name", query="channel=Out8")
        self.assertEqual(self.assert_response(saved, 200),
                         {"firmware": "FIR408 V0113P", "channel": "Out8", "name": "Preview8"})
        self.assertEqual(self.assert_response(self.cgi(server, query=ina_query), 200), ina_before)

    def test_fir_upload_rejects_invalid_http_requests_before_connecting(self):
        valid_request = dict(method="POST", query=FIR_UPLOAD_QUERY, body=FIR_IMPORT_TEXT,
                             content_type="text/plain")
        simple_taps = "0 " * 512
        for fault, status, arguments in (
            ("get", 404, {"method": "GET"}),
            ("missing origin", 403, {"origin": None}),
            ("different origin", 403, {"origin": ORIGIN + ".test"}),
            ("wrong content type", 400, {"content_type": "application/x-www-form-urlencoded"}),
            ("missing name", 400, {"query": "op=fir-upload&channel=InA"}),
            ("extra argument", 400, {"query": FIR_UPLOAD_QUERY + "&arg1=extra"}),
            ("duplicate name", 400, {"query": FIR_UPLOAD_QUERY + "&%76alue=Other"}),
            ("unsupported channel", 400, {"query": FIR_UPLOAD_QUERY.replace("InA", "Out7")}),
            ("invalid name", 400, {"query": FIR_UPLOAD_QUERY.replace("WebTest", "W%C3%A9b")}),
            ("empty content", 400, {"body": ""}),
            ("invalid coefficient", 400, {"body": simple_taps[:-2] + "nan"}),
            ("short body", 400, {"content_length": len(FIR_IMPORT_TEXT) + 1}),
            ("short content length", 400, {"body": simple_taps, "content_length": 1022}),
            ("oversized content", 400, {"body": " " * 32769}),
        ):
            with self.subTest(fault=fault):
                reply = self.assert_response(self.request(**(valid_request | arguments)), status)
                self.assertIs(reply["ok"], False)

    def test_v0104_http_presets_expose_slot_twenty_and_availability(self):
        exchanges = tuple(zip(v0104_preset_requests(), v0104_preset_catalog(), strict=True))
        directory = self.assert_api_response("get", "presets-json",
                                             self.request(exchanges, path_info="/v1/presets-json"), 200)
        self.assertIs(directory["slots"][0]["available"], True)
        self.assertIs(directory["slots"][1]["available"], False)
        self.assertEqual(directory["slots"][-1], {"slot": "U20", "name": "Last saved", "available": True})

        name = self.assert_api_response("get", "preset-name-json", self.request(
            (*exchanges[:3], exchanges[-2]), path_info="/v1/preset-name-json", query="value=U20"), 200)
        self.assertEqual(name, {"slot": "U20", "name": "Last saved", "firmware": "DSP408 V0104"})

        reply = with_checksum(bytes.fromhex("10 02 01 00 02 14 14 10 03"))
        active = self.assert_api_response("get", "active-preset-slot", self.request(
            (*exchanges[:3], (ACTIVE_SLOT_REQUEST, reply)), path_info="/v1/active-preset-slot"), 200)
        self.assertEqual(active, {"slot": "U20", "firmware": "DSP408 V0104"})
        fir = self.request(tuple(zip(REQUESTS, RESPONSES, strict=True)),
                           path_info="/v1/preset-name-json", query="value=U20")
        self.assert_api_response("get", "preset-name-json", fir, 400)

    def test_fir_upload_reports_an_invalid_write_ack_as_gateway_error(self):
        name = "WebTest"
        begin = next(fir_import_requests(FIR_IMPORT_TAPS, name))
        bad_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        result = self.request([*zip(REQUESTS, RESPONSES), (begin, bad_ack)],
                              method="POST", query=FIR_UPLOAD_QUERY, body=FIR_IMPORT_TEXT,
                              content_type="text/plain")
        self.assert_api_response("post", "fir-upload", result, 502)

    def test_fir_upload_rejects_incomplete_body_before_trying_to_lock_the_dsp(self):
        with self.lock.open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.request(method="POST", query=FIR_UPLOAD_QUERY, body=FIR_IMPORT_TEXT,
                                  content_type="text/plain", content_length=len(FIR_IMPORT_TEXT) + 1)
        self.assertIs(self.assert_response(result, 400)["ok"], False)

    def test_channel_status_reads_settings_without_a_meter_request(self):
        blocks = [(block_request(index), BLOCKS[index]) for index in STATUS_BLOCK_INDICES]
        result = self.request([*zip(REQUESTS, RESPONSES), *blocks], path_info="/v1/channel-status",
                              origin=None, configured_origin="")
        status = self.assert_api_response("get", "channel-status", result, 200)
        self.assertEqual(status["firmware"], "FIR408 V0113P")
        self.assertEqual([channel["id"] for channel in status["channels"]], CHANNELS)
        for channel in status["channels"]:
            self.assertEqual(set(channel), {"id", "name", "gain_db", "delay_ms", "phase", "muted"})

    def test_status_reads_channel_state_in_one_read_only_session(self):
        blocks = [(block_request(index), BLOCKS[index]) for index in STATUS_BLOCK_INDICES]
        reply = self.assert_response(self.request([
            *zip(REQUESTS, RESPONSES), *blocks, (METER_REQUEST, METER_RESPONSE),
        ], path_info="/v1/status"), 200)
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        self.assertIsInstance(reply["preset_name"], str)
        self.assertEqual([channel["id"] for channel in reply["channels"]], CHANNELS)
        out8 = reply["channels"][-1]
        self.assertEqual(out8["name"], "Test 8")
        self.assertEqual(out8["gain_db"], -14.0)
        self.assertIs(out8["muted"], False)

    def test_v0104_http_status_and_channel_status_match_their_schemas(self):
        frames = v0104_status_blocks()
        exchanges = [*zip(REQUESTS, V0104_RESPONSES, strict=True),
                     *((block_request(index), frames[index]) for index in V0104_STATUS_BLOCK_INDICES)]
        for operation_name, extra in (("channel-status", []), ("status", [(METER_REQUEST, V0104_METER_RESPONSE), (block_request(27), frames[27])])):
            with self.subTest(operation=operation_name):
                reply = self.assert_api_response("get", operation_name, self.request(
                    [*exchanges, *extra], path_info=f"/v1/{operation_name}"), 200)
                self.assertEqual(reply["firmware"], "DSP408 V0104")
                self.assertEqual(reply["channels"][2]["name"], 'IC"?\\mix')
                self.assertEqual(reply["channels"][10]["delay_ms"], 10.010417)
                if extra:
                    self.assertIsNone(reply["channels"][2]["level_db"])
                    self.assertIs(reply["channels"][-1]["output_dynamics"]["overview_indicator"], True)
                else:
                    self.assertNotIn("level_db", reply["channels"][2])

    def test_meters_reads_only_levels_and_reports_clip_and_limiter_states(self):
        inb_ind_clip = bytes.fromhex("36 3F 43 35 3F 00 35 3F A0")
        out8_clip = bytes.fromhex("BC 3F 92")
        meter = with_checksum(METER_RESPONSE[:9] + inb_ind_clip + METER_RESPONSE[18:39] +
                              out8_clip + METER_RESPONSE[42:-1])
        reply = self.assert_response(self.request([
            *zip(REQUESTS, RESPONSES), (METER_REQUEST, meter),
        ], query="op=meters", origin=None), 200)
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        channels = reply["channels"]
        self.assertEqual([channel["id"] for channel in channels], CHANNELS)
        self.assertEqual(channels[0], {"id": "InA", "level_db": 0.05,
                                       "editor_level_db": -39.86,
                                       "limiter_active": None, "clip": False})
        self.assertIs(channels[1]["clip"], True)
        self.assertIs(channels[2]["clip"], None)
        self.assertIs(channels[3]["clip"], True)
        self.assertTrue(all(channel["limiter_active"] is None for channel in channels[:4]))
        self.assertEqual(channels[4], {"id": "Out1", "level_db": -6.09,
                                       "editor_level_db": -45.99,
                                       "limiter_active": True, "clip": False})
        self.assertIs(channels[5]["limiter_active"], False)
        self.assertIs(channels[11]["clip"], True)

    def test_each_write_succeeds_with_matching_readback(self):
        for form, write, confirmed in (
            (GAIN_FORM, GAIN_REQUEST, block_changed(0x1C, 24, 139)),
            (MUTE_FORM, MUTE_REQUEST, block_changed(0x1C, 34, 0x88)),
        ):
            with self.subTest(form=form):
                reply = self.assert_response(self.request([
                    *zip(REQUESTS, RESPONSES), (write, ACK), (OUT8_BLOCK_REQUEST, confirmed),
                ], path_info="/v1", method="POST", body=form), 200)
                self.assertEqual(reply, {"ok": True})

    def test_gain_and_mute_can_return_the_existing_verified_readback(self):
        for op, value, write, block, patch in (
            ("gain", "-14.12", GAIN_REQUEST, block_changed(0x1C, 24, 139), {"gain_db": -14.1}),
            ("gain", "-1.412e1", GAIN_REQUEST, block_changed(0x1C, 24, 139), {"gain_db": -14.1}),
            ("mute", "on", MUTE_REQUEST, block_changed(0x1C, 34, 0x88), {"muted": True}),
        ):
            with self.subTest(operation=op):
                result = self.request([
                    *zip(REQUESTS, RESPONSES), (write, ACK), (OUT8_BLOCK_REQUEST, block),
                ], path_info=f"/v1/{op}", method="POST", body=f"channel=Out8&value={value}", readback=True)
                reply = self.assert_api_response("post", op, result, 200)
                self.assertEqual(reply, {"ok": True, "readback": {"id": "Out8", **patch}})

    def test_other_basic_controls_return_the_verified_channel_value(self):
        server = self.start_preview_dsp()
        for op, value, channel, patch in (
            ("delay", "11.903", "InA", {"delay_ms": 11.895834}),
            ("phase", "inverted", "Out1", {"phase": "inverted"}),
            ("name", 'L&" R', "InB", {"name": 'L&" R'}),
        ):
            with self.subTest(operation=op):
                result = self.cgi(server, path_info=f"/v1/{op}", method="POST",
                                  body=urlencode({"channel": channel, "value": value}), readback=True)
                reply = self.assert_api_response("post", op, result, 200)
                self.assertEqual(reply, {"ok": True, "readback": {"id": channel, **patch}})

    def test_delay_status_value_round_trips_without_changing_the_raw_step(self):
        server = self.start_preview_dsp()

        def save(value):
            result = self.cgi(server, path_info="/v1/delay", method="POST",
                              body=urlencode(dict(channel="InA", value=value, readback="1")))
            return self.assert_api_response("post", "delay", result, 200)["readback"]["delay_ms"]

        self.assertEqual(save("0.053"), 0.052084)  # Raw 5 is 0.052083333… ms.
        result = self.cgi(server, path_info="/v1/channel-status")
        reported = self.assert_api_response("get", "channel-status", result, 200)["channels"][0]["delay_ms"]
        self.assertEqual(reported, 0.052084)
        self.assertEqual(save(reported), reported)

    def test_delay_accepts_exponents_with_the_same_readback_as_decimal_values(self):
        server = self.start_preview_dsp()
        for value, expected in (("1e-7", 0), ("0.0000001", 0), ("1.1903E+1", 11.895834),
                                ("11.903", 11.895834)):
            with self.subTest(value=value):
                result = self.cgi(server, path_info="/v1/delay", method="POST",
                                  body=urlencode(dict(channel="InA", value=value, readback="1")))
                reply = self.assert_api_response("post", "delay", result, 200)
                self.assertEqual(reply["readback"], {"id": "InA", "delay_ms": expected})

    def test_gain_rejects_inexact_ack_before_requesting_readback(self):
        oversized_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        reply = self.assert_response(self.request([
            *zip(REQUESTS, RESPONSES), (GAIN_REQUEST, oversized_ack),
        ], method="POST", body=GAIN_FORM), 502)
        self.assertIs(reply["ok"], False)

    def test_mute_rejects_readback_that_does_not_match_the_write(self):
        reply = self.assert_response(self.request([
            *zip(REQUESTS, RESPONSES), (MUTE_REQUEST, ACK), (OUT8_BLOCK_REQUEST, BLOCKS[0x1C]),
        ], method="POST", body=MUTE_FORM, readback=True), 502)
        self.assertIs(reply["ok"], False)

    def test_preset_cgi_requires_post_origin_and_valid_store_arguments(self):
        recall = "op=preset-recall&value=U19"
        store = "op=preset-store&value=U01&arg1=Name&arg2="
        for status, request in (
            (404, {"query": recall}),
            (403, {"method": "POST", "body": recall, "origin": None}),
            (403, {"method": "POST", "body": store, "origin": ORIGIN + ".test"}),
            (400, {"method": "POST", "body": "op=preset-recall&value=U20"}),
            (400, {"method": "POST", "body": recall + "&channel=Out1"}),
            (400, {"method": "POST", "body": "op=preset-recall&value=F00&arg1=Default+Preset"}),
            (400, {"method": "POST", "body": recall + "&arg1=123456789012345"}),
            (400, {"method": "POST", "body": store.replace("U01", "F00")}),
            (400, {"method": "POST", "body": store.removesuffix("&arg2=")}),
            (400, {"method": "POST", "body": store.replace("Name", "+")}),
            (400, {"method": "POST", "body": store.replace("Name", "123456789012345")}),
            (400, {"method": "POST", "body": store.replace("Name", "%C3%A4")}),
        ):
            with self.subTest(request=request):
                self.assert_response(self.request(**request), status)

    def test_preset_store_reports_stale_target_without_sending_any_write(self):
        body = urlencode(dict(value="U19", arg1="New", arg2="User19"))
        result = self.request([
            *zip(REQUESTS, RESPONSES), (preset_request(0x12), preset_response(0x12, b"Demo Preset 19")),
        ], path_info="/v1/preset-store", method="POST", body=body)
        self.assert_api_response("post", "preset-store", result, 409)

    def test_preset_store_rejects_an_ack_without_fresh_matching_slot_and_active_names(self):
        body = "op=preset-store&value=U19&arg1=New+preset&arg2=Old+preset"
        target = preset_request(0x12)
        previous = preset_response(0x12, b"Old preset    ")
        new = b"New preset    "
        saved = preset_response(0x12, new)
        active = block_fields(0x00, (2, new))
        wrong_active = block_fields(0x00, (2, b"Old preset    "))
        write = preset_write_request(0x21, 0x13)
        oversized_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        prefix = [*zip(REQUESTS, RESPONSES), (target, previous), (preset_rename_request(new), ACK)]
        store_ack = [(target, previous), (write, ACK), (SESSION_CONFIRM_REQUEST, ACK)]
        occupied = [*store_ack, (PRESET_FLAGS_REQUEST, preset_flags_response(bytes(18) + b"\xff"))]
        for fault, tail in (
            ("invalid store ACK", [(target, previous), (write, oversized_ack)]),
            ("unexpected V0104 availability size", [*store_ack, (PRESET_FLAGS_REQUEST, preset_flags_response(b"\xff" * 20))]),
            ("stale saved name", [*occupied, (target, previous), (block_request(0x00), active)]),
            ("wrong active name", [*occupied, (target, saved), (block_request(0x00), wrong_active)]),
            ("unattributable duplicate rename ACK", [(target, ACK + previous), (write, b"")]),
        ):
            with self.subTest(fault=fault):
                reply = self.assert_response(self.request(
                    [*prefix, *tail], method="POST", body=body,
                ), 502)
                self.assertIs(reply["ok"], False)

    def test_preset_store_distinguishes_a_literal_question_mark_from_an_unprintable_byte(self):
        target = preset_request(18)
        old = preset_response(18, b"Old".ljust(14))
        wanted = b"Mix?".ljust(14)
        other = b"Mix\x80".ljust(14)
        for stored_name, active_name in ((other, wanted), (wanted, other)):
            with self.subTest(stored=stored_name, active=active_name):
                operations = [*zip(REQUESTS, RESPONSES), (target, old), (preset_rename_request(wanted), ACK),
                              (target, old), (preset_write_request(0x21, 19), ACK), (SESSION_CONFIRM_REQUEST, ACK),
                              (PRESET_FLAGS_REQUEST, preset_flags_response(b"\xff" * 19)),
                              (target, preset_response(18, stored_name)), (block_request(0), block_fields(0, (2, active_name)))]
                # A correct implementation stops before looking up the active slot.
                result = self.request(operations, method="POST", body="op=preset-store&value=U19&arg1=Mix%3F&arg2=Old")
                self.assert_response(result, 502)

    def test_short_dsp_meter_frame_yields_gateway_error_without_partial_data(self):
        short_meter = bytes.fromhex("10 02 01 00 01 40 10 03 41")
        reply = self.assert_response(self.request([
            *zip(REQUESTS, RESPONSES), (METER_REQUEST, short_meter),
        ], query="op=meters"), 502)
        self.assertIs(reply["ok"], False)
        self.assertNotIn("channels", reply)

    def test_post_requires_exact_configured_origin_before_connecting(self):
        for origin in (None, "null", ORIGIN + ".test", ORIGIN + "/"):
            with self.subTest(origin=origin):
                self.assert_response(self.request(method="POST", body=GAIN_FORM,
                                                  origin=origin), 403)

    def test_bad_or_unsupported_requests_never_connect(self):
        for status, request in (
            (400, {"query": "op=meters&op=status"}),
            (404, {"query": "op=gain"}),
            (405, {"method": "PUT"}),
            (400, {"method": "POST", "body": GAIN_FORM, "query": "op=meters"}),
            (400, {"method": "POST", "body": GAIN_FORM, "content_type": "text/plain"}),
            (400, {"method": "POST", "body": GAIN_FORM, "content_length": len(GAIN_FORM) + 1}),
            (400, {"method": "POST", "body": GAIN_FORM + "&value=-13"}),
            (400, {"method": "POST", "body": GAIN_FORM + "&%76alue=-13"}),
            (400, {"method": "POST", "body": GAIN_FORM + "%00"}),
            (400, {"method": "POST", "body": "op=gain&channel=Out8&value=999"}),
            (400, {"method": "POST", "body": "op=mute&channel=InE&value=on"}),
            (404, {"method": "POST", "body": "op=unknown&channel=Out8&value=10"}),
            (400, {"method": "POST", "body": "op=gate&channel=InA&value=-30&arg1=9"}),
            (400, {"method": "POST", "body": "op=gate&channel=Out1&value=-30&arg1=9&arg2=20&arg3=30"}),
            (400, {"method": "POST", "body": "op=delay&channel=Out8&value=10&arg1=1"}),
            (400, {"method": "POST", "body": "op=name&channel=Out8&value=A%F0"}),
            (400, {"method": "POST", "body": "op=name&channel=Out8&value=A%Q3"}),
            (400, {"method": "POST", "body": "op=route&channel=Out1&value=InA+InD"}),
            (400, {"query": "op=peq"}),
            (400, {"query": "op=presets&channel=Out8"}),
            (400, {"query": "op=fir-window&channel=InA&value=40"}),
        ):
            with self.subTest(request=request):
                self.assert_response(self.request(**request), status)

    def test_held_lock_prevents_read_or_write_connection(self):
        with self.lock.open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assert_response(self.request(query="op=meters"), 503)
            self.assert_response(self.request(method="POST", body=MUTE_FORM), 503)
            self.assert_response(self.request(method="POST", body="op=preset-recall&value=F00"), 503)
            self.assert_response(self.request(method="POST", query=FIR_UPLOAD_QUERY,
                                              body=FIR_IMPORT_TEXT, content_type="text/plain"), 503)

    def test_lock_file_creation_error_prevents_connection(self):
        self.lock = self.lock.parent / "missing" / "dsp408.lock"
        self.assert_response(self.request(query="op=status"), 503)

    def start_preview_dsp(self):
        server = make_server(HOST)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02},
                                  daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        return server.socket

    def test_all_preview_writes_receive_ack_and_readback(self):
        server = self.start_preview_dsp()
        post_operations = {path.rsplit("/", 1)[-1] for path, methods in DOCUMENT["paths"].items()
                           if "post" in methods}
        self.assertEqual(post_operations, {entry[0] for entry in DSP_WRITES} |
                         {"fir-upload", "preset-store", "preset-recall", "wlan-connect", "output-compressor",
                          "test-tone-source", "test-tone-sine", "link-edit-preview", "link-edit-apply"})
        for op, channel, *values in DSP_WRITES:
            with self.subTest(op=op, channel=channel):
                arguments = control_form(channel, *values)
                validate(request_schema(op), arguments, op)
                result = self.cgi(
                    server, path_info=f"/v1/{op}", method="POST", body=urlencode(arguments),
                    content_type="application/x-www-form-urlencoded;charset=UTF-8",
                )
                self.assert_api_response("post", op, result, 200)

        name = next(value for op, _, value, *_ in DSP_WRITES if op == "name")
        status = self.assert_response(self.cgi(server, query="op=status"), 200)
        self.assertEqual(status["channels"][5]["name"], name)
        text = self.assert_response(self.cgi(server, query="op=names"), 200)["text"]
        self.assertIn(f"Out2 Name {name}\n", text)
        matrix = self.assert_response(self.cgi(server, query="op=matrix"), 200)["text"]
        self.assertIn("Out1 Route InA+InD", matrix)
        self.assertIn("InD -7.5 dB", matrix)
        result = self.cgi(server, method="POST", body="op=name&channel=Out2&value=")
        self.assertIs(self.assert_response(result, 200)["ok"], True)
        status = self.assert_response(self.cgi(server, query="op=status"), 200)
        self.assertEqual(status["channels"][5]["name"], "")

    def test_form_content_type_accepts_quoted_utf8_and_rejects_invalid_parameters(self):
        server = self.start_preview_dsp()
        form = {"path_info": "/v1/gain", "method": "POST", "body": "channel=Out8&value=-14.12&readback=1"}
        media_type = "application/x-www-form-urlencoded"
        for content_type in (f'{media_type}; charset="UTF-8"',
                             f'\t{media_type.upper()} \t;\tCharset="utf-8"\t'):
            with self.subTest(content_type=content_type):
                result = self.cgi(server, content_type=content_type, **form)
                response = self.assert_api_response("post", "gain", result, 200)
                self.assertEqual(response["readback"]["gain_db"], -14.1)
        for suffix in ('; charset="UTF-16"', '; charset="UTF-8', '; charset="UTF-8"foo',
                       '; charset=UTF-8; charset=UTF-16', '; other=UTF-8', 'garbage'):
            with self.subTest(suffix=suffix):
                result = self.request(content_type=media_type + suffix, **form)
                self.assert_api_response("post", "gain", result, 400)

    def test_input_compressor_can_be_written_through_the_api_for_inb_and_inc(self):
        server = self.start_preview_dsp()
        for channel, values, expected in (
            ("InB", (20, 15, 999, 3000, 12, 20160, 9),
             "InB Compressor Threshold 20.0 dB Ratio 15 Attack 999 ms Release 3000 ms "
             "Knee 12 dB Frequency 20158.74 Hz Type 9"),
            ("InC", (-90, 0, 1, 10, 0, 19.6875, 0),
             "InC Compressor Threshold -90.0 dB Ratio 0 Attack 1 ms Release 10 ms "
             "Knee 0 dB Frequency 19.69 Hz Type 0"),
        ):
            with self.subTest(channel=channel):
                arguments = control_form(channel, *values)
                validate(request_schema("input-compressor"), arguments, "input-compressor")
                result = self.cgi(server, path_info="/v1/input-compressor", method="POST", body=urlencode(arguments))
                self.assert_api_response("post", "input-compressor", result, 200)
                result = self.cgi(server, path_info="/v1/input-compressors")
                self.assertIn(expected, self.assert_api_response("get", "input-compressors", result, 200)["text"].splitlines())

    def test_idle_preview_has_no_test_signal(self):
        server = self.start_preview_dsp()
        for operation in ("status", "meters", "meters"):
            reply = self.assert_response(self.cgi(server, query=f"op={operation}"), 200)
            self.assertEqual([channel["id"] for channel in reply["channels"]], CHANNELS)
            for channel in reply["channels"]:
                with self.subTest(operation=operation, channel=channel["id"]):
                    self.assertEqual(channel["level_db"], -60.0)
                    self.assertIsNot(channel["limiter_active"], True)
                    if operation == "meters":
                        self.assertIsNot(channel["clip"], True)

    def test_preview_diagnostics_delivers_full_exports(self):
        server = self.start_preview_dsp()
        dump = self.assert_response(self.cgi(server, query="op=dump"), 200)
        self.assertEqual(len(dump["blocks"]), 32)
        fir = self.assert_response(self.cgi(server, query="op=fir-windows&channel=InA"), 200)
        self.assertEqual(len(fir["coefficients"]), 512)
        tail = self.assert_response(self.cgi(server, query="op=fir-window&channel=InA&value=39"), 200)
        self.assertEqual(tail["coefficients"], fir["coefficients"][-5:])
        presets = self.assert_response(self.cgi(server, query="op=presets"), 200)["text"]
        self.assertEqual(len([line for line in presets.splitlines() if line.startswith("U")]), 19)
        slot = self.assert_response(self.cgi(server, query="op=preset-name&value=U19"), 200)["text"]
        self.assertIn(f"U19 {slot.strip()}", presets)

    def test_compact_peq_http_reads_and_confirms_only_the_selected_band(self):
        firmware = "DSP206 V0104P"
        setup = list(zip(REQUESTS, compact_v0104_handshake(firmware), strict=True))
        before = compact_peq_data(6)
        indices = (16, 17, 18)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(before, indices), strict=True)]
        reply = self.assert_api_response("get", "peq-json", self.request(
            frames, path_info="/v1/peq-json", query="channel=Out6"), 200)
        self.assertEqual(reply["firmware"], firmware)
        self.assertTrue(reply["global_bypass"])
        self.assertFalse(reply["bands"][-1]["bypass"])
        self.assertNotIn("settings_version", reply)
        after = bytearray(before)
        struct.pack_into("<HHBB", after, 864, 240, 170, 10, 8)
        struct.pack_into("<H", after, 914, 0x5102)
        indices = (7, 9, 11, 13, 15, 17, 16, 17, 18)
        reads = tuple(map(block_request, indices))
        command = compact_peq_request(7, 8, 240, 170, 10, 8, 1)
        frames = [*setup, *zip(reads, compact_crossover_frames(before, indices), strict=True),
                  (command, ACK), *zip(reads, compact_crossover_frames(after, indices), strict=True)]
        form = urlencode(control_form("Out6", 9, 1000, 0.71, 12, "allpass2", "on"))
        self.assert_api_response("post", "peq", self.request(
            frames, path_info="/v1/peq", method="POST", body=form), 200)

    def test_peq_json_returns_typed_values_and_the_right_number_of_bands(self):
        server = self.start_preview_dsp()
        options = "channel=Out8&value=9&arg1=20160&arg2=128&arg3=12&arg4=allpass2&arg5=on"
        self.assert_response(self.cgi(server, path_info="/v1/peq", method="POST", body=options), 200)
        for channel, count in (("InA", 8), ("Out8", 9)):
            result = self.cgi(server, path_info="/v1/peq-json", query=f"channel={channel}")
            reply = self.assert_api_response("get", "peq-json", result, 200)
            self.assertEqual(reply["firmware"], "FIR408 V0113P")
            self.assertEqual(reply["channel"], channel)
            self.assertEqual([band["band"] for band in reply["bands"]], list(range(1, count + 1)))
        band = reply["bands"][-1]
        self.assertEqual(band, {"band": 9, "frequency_hz": 20158.736798, "q": 128,
                               "gain_db": 12, "type": "allpass2", "bypass": True})
        self.assertIs(band["bypass"], True)
        self.assertIn("text", self.assert_response(
            self.cgi(server, path_info="/v1/peq", query="channel=Out8"), 200))

        settings = control_form("Out8", 9, 19.686266, 1.30, 0, "peak", "off")
        validate(request_schema("peq"), settings, "peq")
        written = self.cgi(server, path_info="/v1/peq", method="POST", body=urlencode(settings))
        self.assert_api_response("post", "peq", written, 200)
        result = self.cgi(server, path_info="/v1/peq-json", query="channel=Out8")
        band = self.assert_api_response("get", "peq-json", result, 200)["bands"][-1]
        self.assertEqual(band, {"band": 9, "frequency_hz": 19.686266, "q": 1.3,
                               "gain_db": 0, "type": "peak", "bypass": False})

    def test_v0104_crossover_http_schema_reports_inputs_and_outputs(self):
        blocks = v0104_crossover_blocks()
        frames = [*zip(REQUESTS, V0104_RESPONSES, strict=True),
                  *((block_request(index), blocks[index]) for index in V0104_CROSSOVER_INDICES)]
        reply = self.assert_api_response("get", "crossovers-json",
                                         self.request(frames, path_info="/v1/crossovers-json"), 200)
        self.assertEqual([row["channel"] for row in reply["inputs"] + reply["outputs"]], CHANNELS)
        self.assertEqual(reply["inputs"][0]["hp"], {"frequency_hz": 19.69, "mode": "bypass"})
        self.assertEqual(reply["outputs"][1]["hp"], {"frequency_hz": 1000.00, "mode": "lr24"})

    def test_direct_fir_crossover_post_denies_linked_target_without_readback_option(self):
        replies = [BLOCKS[index] for index in FIR_OUTPUT_LINK_BLOCKS]
        replies[0] = block_fields(13, (24, b"\x03\x00"))
        replies[1] = block_fields(15, (32, b"\x00\x00"))
        frames = [*zip(REQUESTS, RESPONSES, strict=True),
                  *zip(map(block_request, FIR_OUTPUT_LINK_BLOCKS), replies, strict=True)]
        reply = self.assert_api_response("post", "crossover", self.request(
            frames, path_info="/v1/crossover", method="POST",
            body=urlencode(control_form("Out2", "hp", 40, "bs48"))), 409)
        self.assertIn("independent channel", reply["error"])

    def test_v0104_crossover_http_write_checks_the_pair_and_link_bank(self):
        form = control_form("InD", "hp", 2000, "bw18") | {"readback": "1"}
        reply = self.assert_api_response("post", "crossover", self.request(
            v0104_crossover_edit_exchange(3, 0, 200, 6),
            path_info="/v1/crossover", method="POST", body=urlencode(form)), 200)
        validate(request_schema("crossover"), form, "crossover")
        self.assertEqual(reply["readback"]["hp"], {"frequency_hz": 2000, "mode": "bw18"})
        self.assertEqual(reply["readback"]["lp"]["mode"], "bs18")

        form = control_form("Out2", "lp", 2000, "lr36") | {"readback": "1"}
        for failure, status in (("linked", 409), ("changed-bank", 502), ("companion", 502)):
            with self.subTest(failure=failure):
                self.assert_api_response("post", "crossover", self.request(
                    v0104_crossover_edit_exchange(5, 1, 200, 15, failure),
                    path_info="/v1/crossover", method="POST", body=urlencode(form)), status)

    def test_v0104_link_group_http_schema_and_statuses(self):
        path = "/v1/links-json"
        for firmware in ("DSP408 V0104", "DSP408 V0104P"):
            with self.subTest(firmware=firmware):
                result = self.request(v0104_link_exchanges(firmware=firmware), path_info=path)
                reply = self.assert_api_response("get", "links-json", result, 200)
                self.assertEqual(reply["firmware"], firmware)
                self.assertEqual(reply["inputs"][-1], {"channel": "InD", "state": "linked", "owner": "InA",
                                                      "members": ["InA", "InD"]})
                self.assertEqual(reply["outputs"][-1], {"channel": "Out8", "state": "linked", "owner": "Out2",
                                                       "members": ["Out2", "Out8"]})
                result = self.request(v0104_link_exchanges(short_final=True, firmware=firmware), path_info=path)
                self.assert_api_response("get", "links-json", result, 502)
        other = list(zip(REQUESTS, compact_v0104_handshake("DSP408 V0104PX"), strict=True))
        self.assert_api_response("get", "links-json", self.request(other, path_info=path), 409)

    def test_fir408_link_group_http_schema_and_statuses(self):
        path = "/v1/links-json"
        for firmware in FIR408_LINK_HANDSHAKES:
            with self.subTest(firmware=firmware):
                frames = fir408_link_exchanges(firmware)
                result = self.request(frames, path_info=path)
                reply = self.assert_api_response("get", "links-json", result, 200)
                self.assertEqual(reply["firmware"], firmware)
                self.assertEqual(reply["inputs"][-1]["members"], ["InA", "InD"])
                self.assertEqual(reply["outputs"][-1]["members"], ["Out2", "Out8"])
                invalid = [*frames[:-1], (frames[-1][0], configuration_frame(0x1C, bytes(48)))]
                self.assert_api_response("get", "links-json", self.request(invalid, path_info=path), 502)

    def test_compact_link_group_http_schema_and_statuses(self):
        path = "/v1/links-json"
        for firmware, count in COMPACT_LINK_PROFILES.items():
            with self.subTest(firmware=firmware):
                frames = compact_link_exchanges(firmware)
                reply = self.assert_api_response("get", "links-json", self.request(frames, path_info=path), 200)
                self.assertEqual(reply["firmware"], firmware)
                self.assertEqual(reply["inputs"][-1]["members"], ["InA", "InB"])
                self.assertEqual(reply["outputs"][-1]["members"], ["Out2", f"Out{count}"])
                with self.assertRaises(AssertionError):
                    validate_response("get", "links-json", 200, {**reply, "outputs": reply["outputs"][:-1]})
                final_index = 13 if count == 4 else 17
                malformed = [*frames[:-1], (frames[-1][0], configuration_frame(final_index, bytes(49)))]
                self.assert_api_response("get", "links-json", self.request(malformed, path_info=path), 502)

    def test_v0104p_http_settings_return_the_exact_profile_and_channel_banks(self):
        groups = {"crossovers": ["inputs", "outputs"], "gates": ["inputs"],
                  "output-compressors": ["outputs"], "limiters": ["outputs"]}
        for operation, banks in groups.items():
            with self.subTest(operation=operation):
                exchange = v0104p_settings_exchanges(operation)
                op_json = operation + "-json"
                data = self.assert_api_response("get", op_json, self.request(exchange, path_info=f"/v1/{op_json}"), 200)
                self.assertEqual(data["firmware"], "DSP408 V0104P")
                self.assertNotIn("settings_version", data)
                self.assertEqual([row["channel"] for bank in banks for row in data[bank]],
                                 [id for bank in banks for id in (CHANNELS[:4] if bank == "inputs" else CHANNELS[4:])])
                text = self.assert_api_response("get", operation, self.request(exchange, path_info=f"/v1/{operation}"), 200)
                self.assertTrue(text["text"].startswith("DSP: DSP408 V0104P\n"))
        for operation in V0104P_SETTINGS_INDICES:
            setup = zip(REQUESTS, compact_v0104_handshake("DSP408 V0104PX"), strict=True)
            self.assert_response(self.request(list(setup), path_info=f"/v1/{operation}-json"), 502)

    def test_compact_scalar_http_status_and_delay_write_use_physical_channels(self):
        name = "DSP206 V0104P"
        setup = list(zip(REQUESTS, compact_v0104_handshake(name), strict=True))
        before = compact_scalar_data(6)
        indices = compact_status_indices(6)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(before, indices), strict=True)]
        result = self.assert_api_response("get", "channel-status",
                                          self.request(frames, path_info="/v1/channel-status"), 200)
        self.assertEqual(result["firmware"], name)
        self.assertEqual([row["id"] for row in result["channels"]], [*CHANNELS[:2], *CHANNELS[4:10]])
        after = bytearray(before)
        struct.pack_into("<H", after, 892, 96)
        indices = (7, 9, 11, 13, 15, 17)
        reads = tuple(map(block_request, indices))
        command = compact_scalar_request(0x38, 7, 96)
        frames = [*setup, *zip(reads, compact_crossover_frames(before, indices), strict=True),
                  (command, ACK), *zip(reads, compact_crossover_frames(after, indices), strict=True)]
        form = urlencode(control_form("Out6", "1.01") | {"readback": "1"})
        result = self.assert_api_response("post", "delay", self.request(
            frames, path_info="/v1/delay", method="POST", body=form), 200)
        self.assertEqual(result["readback"], {"id": "Out6", "delay_ms": 1.0})

    def test_compact_scalar_http_reports_link_conflict_without_a_write(self):
        setup = list(zip(REQUESTS, compact_v0104_handshake("DSP204 V0104"), strict=True))
        data = compact_scalar_data(4)
        struct.pack_into("<H", data, 394, 3)
        struct.pack_into("<H", data, 494, 0)
        indices = (7, 9, 11, 13)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(data, indices), strict=True)]
        result = self.assert_api_response("post", "mute", self.request(
            frames, path_info="/v1/mute", method="POST", body=urlencode(control_form("Out2", "on"))), 409)
        self.assertIn("independent", result["error"])

    def test_compact_crossover_http_schema_reports_physical_channels(self):
        for identity, count in (("DSP204 V0104P", 4), ("DSP206 V0104", 6)):
            with self.subTest(firmware=identity):
                indices = (2, 5, *range(6, 6 + 2 * count, 2))
                frames = [*zip(REQUESTS, compact_v0104_handshake(identity), strict=True),
                          *zip(map(block_request, indices),
                               compact_crossover_frames(compact_crossover_data(count), indices), strict=True)]
                reply = self.assert_api_response("get", "crossovers-json",
                                                 self.request(frames, path_info="/v1/crossovers-json"), 200)
                self.assertEqual(reply["firmware"], identity)
                self.assertEqual([row["channel"] for row in reply["inputs"] + reply["outputs"]],
                                 [*CHANNELS[:2], *CHANNELS[4:4 + count]])
                self.assertNotIn("settings_version", reply)

    def test_compact_crossover_http_write_confirms_pair_and_rejects_linked_channel(self):
        identity = compact_v0104_handshake("DSP204 V0104P")
        before = compact_crossover_data(4)
        indices = (3, 5, 2)
        reads = tuple(map(block_request, indices))
        setup = list(zip(REQUESTS, identity, strict=True))
        data = bytearray(before)
        data[146] = 20
        command = with_checksum(bytes.fromhex("10 02 00 01 05 32 00 AA 00 14 10 03"))
        frames = [*setup, *zip(reads, compact_crossover_frames(before, indices), strict=True),
                  (command, ACK), *zip(reads, compact_crossover_frames(data, indices), strict=True)]
        form = control_form("InA", "hp", 1000, "lr48") | {"readback": "1"}
        validate(request_schema("crossover"), form, "crossover")
        reply = self.assert_api_response("post", "crossover", self.request(
            frames, path_info="/v1/crossover", method="POST", body=urlencode(form)), 200)
        self.assertEqual(reply["readback"], {"channel": "InA", "hp": {"frequency_hz": 1000, "mode": "lr48"},
                                             "lp": {"frequency_hz": 20158.74, "mode": "lr48"}})
        before[154] = 3
        before[294] = 0
        frames = [*setup, *zip(reads[:2], compact_crossover_frames(before, indices[:2]), strict=True)]
        reply = self.assert_api_response("post", "crossover", self.request(
            frames, path_info="/v1/crossover", method="POST", body=urlencode(form)), 409)
        self.assertIn("independent channel", reply["error"])

    def test_matrix_json_includes_gain_for_disabled_crosspoints(self):
        server = self.start_preview_dsp()
        route = urlencode(dict(channel="Out1", value="InA+InD"))
        self.assert_response(self.cgi(server, path_info="/v1/route", method="POST", body=route), 200)
        self.assert_response(self.cgi(server, path_info="/v1/matrix-gain", method="POST",
                                      body="channel=Out1&value=InC&arg1=-7.5"), 200)
        reply = self.assert_response(self.cgi(server, path_info="/v1/matrix-json"), 200)
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        self.assertEqual([row["channel"] for row in reply["outputs"]], CHANNELS[4:])
        points = reply["outputs"][0]["inputs"]
        self.assertEqual([point["channel"] for point in points], CHANNELS[:4])
        self.assertEqual([point["enabled"] for point in points], [True, False, False, True])
        self.assertEqual(points[2]["gain_db"], -7.5)

    def test_fir_http_matrix_keeps_gains_for_an_unknown_route_and_blocks_the_edit(self):
        frames = dict(BLOCKS)
        frames[0x0B] = block_fields(0x0B, (26, bytes.fromhex("03 01")))
        setup = list(zip(REQUESTS, RESPONSES, strict=True))
        reply = self.assert_api_response("get", "matrix-json", self.request(
            [*setup, *((block_request(i), frames[i]) for i in MATRIX_BLOCK_INDICES)], path_info="/v1/matrix-json"), 200)
        self.assertEqual(reply["outputs"][0]["inputs"][0], {"channel": "InA", "enabled": None, "gain_db": 0.0})
        self.assert_api_response("post", "route", self.request(
            [*setup, (block_request(0x0B), frames[0x0B])], method="POST", path_info="/v1/route",
            body=urlencode(control_form("Out1", "off"))), 409)

    def test_compact_http_matrix_reads_and_writes_physical_crosspoints(self):
        firmware = "DSP206 V0104P"
        setup = list(zip(REQUESTS, compact_v0104_handshake(firmware), strict=True))
        data = compact_matrix_data(6)
        indices = (6, 8, 10, 12, 14, 16)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(data, indices), strict=True)]
        reply = self.assert_api_response("get", "matrix-json", self.request(frames, path_info="/v1/matrix-json"), 200)
        self.assertEqual(reply["firmware"], firmware)
        self.assertEqual([row["channel"] for row in reply["outputs"]], CHANNELS[4:10])
        self.assertNotIn("settings_version", reply)
        self.assertEqual(reply["outputs"][-1]["inputs"][-1], {"channel": "InB", "enabled": False, "gain_db": -5.7})
        indices = (7, 9, 11, 13, 15, 17, 16)
        reads = tuple(map(block_request, indices))
        changed = bytearray(data)
        struct.pack_into("<H", changed, 804, 3)
        frames = [*setup, *zip(reads, compact_crossover_frames(data, indices), strict=True),
                  (matrix_request(0x3A, 7, 3), ACK),
                  *zip(reads, compact_crossover_frames(changed, indices), strict=True)]
        self.assert_api_response("post", "route", self.request(frames, path_info="/v1/route", method="POST",
                                 body=urlencode(control_form("Out6", "InA+InB"))), 200)

    def test_compact_http_matrix_rejects_unknown_route_state_without_a_write(self):
        firmware = "DSP204 V0104"
        setup = list(zip(REQUESTS, compact_v0104_handshake(firmware), strict=True))
        data = compact_matrix_data(4)
        struct.pack_into("<H", data, 604, 0x8001)
        indices = (7, 9, 11, 13, 12)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(data, indices), strict=True)]
        reply = self.assert_api_response("post", "matrix-gain", self.request(
            frames, path_info="/v1/matrix-gain", method="POST",
            body=urlencode(control_form("Out4", "InA", "-6.29"))), 409)
        self.assertIn("outside the supported range", reply["error"])

    def test_compact_http_test_tone_read_and_checked_writes(self):
        for profile in COMPACT_TONE_PROFILES:
            firmware = profile[0]
            setup = list(zip(REQUESTS, compact_v0104_handshake(firmware), strict=True))
            read = block_request(profile[1])
            before = compact_tone_frame(profile, 0, 16)
            with self.subTest(firmware=firmware):
                result = self.request([*setup, (read, before)], path_info="/v1/test-tone")
                reply = self.assert_api_response("get", "test-tone", result, 200)
                self.assertEqual(reply["sine_frequency_hz"], 800)
                for operation, value, inputs, source, selector in (
                    ("test-tone-source", "white", [(read, before)], 2, 16),
                    ("test-tone-sine", 30, [], 3, 30),
                ):
                    validate(request_schema(operation), {"value": value}, operation)
                    after = compact_tone_frame(profile, source, selector)
                    result = self.request([*setup, *inputs, (compact_tone_request(source, selector), ACK), (read, after)],
                                          method="POST", body=f"value={value}", path_info=f"/v1/{operation}")
                    reply = self.assert_api_response("post", operation, result, 200)["readback"]
                    self.assertEqual((reply["firmware"], reply["source_raw"], reply["sine_selector_raw"]),
                                     (firmware, source, selector))

    def test_compact_http_test_tone_guards_transport_input_and_readback(self):
        for operation, body in (("test-tone-source", "value=5"), ("test-tone-sine", "value=31"),
                                ("test-tone-sine", "channel=InA&value=5")):
            with self.subTest(operation=operation, body=body):
                result = self.request(method="POST", body=body, path_info=f"/v1/{operation}")
                self.assert_response(result, 400)
        result = self.request(method="POST", body="value=analog", path_info="/v1/test-tone-source", origin=None)
        self.assert_response(result, 403)
        profile = COMPACT_TONE_PROFILES[0]
        setup = list(zip(REQUESTS, compact_v0104_handshake(profile[0]), strict=True))
        read = block_request(profile[1])
        result = self.request([*setup, (read, compact_tone_frame(profile, 0, 300))],
                              method="POST", body="value=pink", path_info="/v1/test-tone-source")
        self.assert_response(result, 409)
        result = self.request([*setup, (compact_tone_request(3, 1), ACK), (read, compact_tone_frame(profile, 3, 0))],
                              method="POST", body="value=1", path_info="/v1/test-tone-sine")
        self.assert_response(result, 502)
        result = self.request(list(zip(REQUESTS, RESPONSES, strict=True)), path_info="/v1/test-tone")
        self.assert_response(result, 409)
        with self.lock.open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.assert_response(self.request(path_info="/v1/test-tone"), 503)
            result = self.request(method="POST", body="value=analog", path_info="/v1/test-tone-source")
            self.assert_response(result, 503)

    def test_v0104_http_test_tone_read_and_checked_writes(self):
        setup = list(zip(REQUESTS, V0104_RESPONSES, strict=True))
        read = block_request(0x1C)
        result = self.request([*setup, (read, DSP408_TONE_BLOCK)], path_info="/v1/test-tone")
        self.assertEqual(self.assert_api_response("get", "test-tone", result, 200), V0104_TONE_READING)

        before, after = dsp408_tone_frame(3, 30), dsp408_tone_frame(2, 30)
        result = self.request([*setup, (read, before), (compact_tone_request(2, 30), ACK), (read, after)],
                              method="POST", body="value=white", path_info="/v1/test-tone-source")
        self.assertEqual(self.assert_api_response("post", "test-tone-source", result, 200)["readback"],
                         V0104_TONE_READING | {"source": "white", "source_raw": 2,
                                              "sine_selector_raw": 30, "sine_frequency_hz": 20000})

        write = compact_tone_request(3, 17)
        result = self.request([*setup, (write, ACK), (read, DSP408_TONE_BLOCK)],
                              method="POST", body="value=17", path_info="/v1/test-tone-sine")
        self.assertEqual(self.assert_api_response("post", "test-tone-sine", result, 200)["readback"],
                         V0104_TONE_READING)

        result = self.request([*setup, (write, ACK), (read, before)],
                              method="POST", body="value=17", path_info="/v1/test-tone-sine")
        self.assertIn("may have changed", self.assert_response(result, 502)["error"])

    def test_v0104p_http_test_tone_is_read_only(self):
        setup = list(zip(REQUESTS, V0104P_TONE_HANDSHAKE, strict=True))
        result = self.request([*setup, (block_request(0x1C), DSP408_TONE_BLOCK)], path_info="/v1/test-tone")
        self.assertEqual(self.assert_api_response("get", "test-tone", result, 200), V0104P_TONE_READING)

        for operation, body in (("test-tone-source", "value=analog"), ("test-tone-source", "value=white"),
                                ("test-tone-sine", "value=17")):
            with self.subTest(operation=operation, body=body):
                result = self.request(setup, method="POST", body=body, path_info=f"/v1/{operation}")
                self.assert_api_response("post", operation, result, 409)

    def test_standalone_live_meter_wrapper_allows_the_test_tone_and_link_group_gets(self):
        binary = br'''#!/bin/sh
printf 'Status: 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n\r\n'
printf '{"operation":"%s"}\n' "$PATH_INFO"
'''
        # Use the same alphanumeric path template as the router's mktemp.
        directory = Path(subprocess.check_output(["mktemp", "-d", "/tmp/dsp408-live.XXXXXXXX"], text=True).strip())
        self.addCleanup(directory.rmdir)
        host = "dsp408.lan:8080"
        package = live_archive(binary, str(directory), HOST, 9761, (host,), b'{"channels":[{}]}')
        with tarfile.open(fileobj=BytesIO(package)) as bundle:
            wrapper = bundle.extractfile("www/cgi-bin/dsp").read().decode()
            executable = directory / "dsp408-info"
            self.addCleanup(executable.unlink, missing_ok=True)
            executable.write_bytes(bundle.extractfile("dsp408-info").read())
            executable.chmod(0o700)
            self.assertIn("www/control-icons.css", bundle.getnames())
            self.assertIn("www/test-tone.js", bundle.getnames())
            self.assertIn("www/settings-fields.js", bundle.getnames())
            self.assertIn("www/db-steps.js", bundle.getnames())

        env = dict(os.environ, HTTP_HOST=host, PATH_INFO="/v1/test-tone", QUERY_STRING="",
                   REQUEST_METHOD="GET", HTTP_X_HTTP_METHOD_OVERRIDE="GET")

        def invoke(**overrides):
            return subprocess.run(["sh", "-c", wrapper], env=dict(env, **overrides),
                                  capture_output=True, text=True, timeout=2)

        self.assertEqual(self.assert_response(invoke(), 200), {"operation": "/v1/test-tone"})
        self.assertEqual(self.assert_response(invoke(PATH_INFO="/v1/links-json"), 200), {"operation": "/v1/links-json"})
        self.assert_response(invoke(REQUEST_METHOD="POST", PATH_INFO="/v1/links-json"), 405)
        self.assert_response(invoke(REQUEST_METHOD="POST", PATH_INFO="/v1/test-tone-source"), 405)
        self.assert_response(invoke(PATH_INFO="/v1/test-tone-sine"), 404)

    def test_live_mini_workspace_packages_usb_transport_and_physical_output_peq(self):
        directory = "/tmp/dsp408-live.miniTEST"
        host = "dsp408.lan:8080"
        def wrapper_for(device, preset_writes=False):
            payload = live_archive(b"test", directory, HOST, 9761, (host,), b'{"channels":[{}]}',
                                   usb_device=device, usb_preset_writes=preset_writes)
            with tarfile.open(fileobj=BytesIO(payload)) as bundle:
                self.assertIn("www/mini-settings.js", bundle.getnames())
                self.assertIn("www/workspace-fullscreen.js", bundle.getnames())
                document = bundle.extractfile("www/index.html").read()
                self.assertEqual(b'data-usb-presets="true"' in document, device is not None)
                return bundle.extractfile("www/cgi-bin/dsp").read().decode()
        wrapper = wrapper_for("/dev/hidraw6")
        self.assertIn("--cgi --usb-device /dev/hidraw6", wrapper)
        self.assertIn("channel=Out[1-4]", wrapper)
        self.assertIn("/v1/capabilities:", wrapper)
        self.assertNotIn("mini-links-json", wrapper_for(None))
        self.assertNotIn("/v1/preset-store", wrapper)
        self.assertIn("/v1/preset-store", wrapper_for("/dev/hidraw6", preset_writes=True))
        with self.assertRaises(ValueError):
            wrapper_for("hidraw6")
        with self.assertRaises(ValueError):
            wrapper_for(None, preset_writes=True)

    def test_live_usb_preset_wrapper_only_dispatches_named_preset_posts(self):
        binary = br'''#!/bin/sh
printf 'Status: 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n\r\n'
printf '{"operation":"%s","origin":"%s"}\n' "$PATH_INFO" "$4"
'''
        directory = Path(subprocess.check_output(["mktemp", "-d", "/tmp/dsp408-live.XXXXXXXX"], text=True).strip())
        self.addCleanup(directory.rmdir)
        host = "dsp408.lan:8080"
        package = live_archive(binary, str(directory), HOST, 9761, (host,), b'{"channels":[{}]}',
                               usb_device="/dev/hidraw6", usb_preset_writes=True)
        with tarfile.open(fileobj=BytesIO(package)) as bundle:
            wrapper = bundle.extractfile("www/cgi-bin/dsp").read().decode()
            executable = directory / "dsp408-info"
            self.addCleanup(executable.unlink, missing_ok=True)
            executable.write_bytes(bundle.extractfile("dsp408-info").read())
            executable.chmod(0o700)

        env = dict(os.environ, HTTP_HOST=host, PATH_INFO="/v1/preset-store", QUERY_STRING="",
                   REQUEST_METHOD="POST", HTTP_X_HTTP_METHOD_OVERRIDE="POST")

        def invoke(**overrides):
            return subprocess.run(["sh", "-c", wrapper], env=env | overrides,
                                  capture_output=True, text=True, timeout=2)

        self.assertEqual(self.assert_response(invoke(), 200), {"operation": "/v1/preset-store", "origin": "http://" + host})
        self.assert_response(invoke(PATH_INFO="/v1/gain"), 403)
        self.assert_response(invoke(HTTP_X_HTTP_METHOD_OVERRIDE="GET"), 403)
        self.assert_response(invoke(HTTP_HOST="unlisted.example"), 403)

    def test_compact_http_test_tone_pauses_meters_and_uses_the_direct_settings_lock(self):
        profile = COMPACT_TONE_PROFILES[0]
        setup = list(zip(REQUESTS, compact_v0104_handshake(profile[0]), strict=True))
        read = block_request(profile[1])
        socket_path = self.lock.parent / "meter.sock"
        commands = []

        class PauseMeter(socketserver.BaseRequestHandler):
            def handle(self):
                command = self.request.recv(1)
                commands.append(command)
                if command == b"P":
                    fcntl.flock(settings_lock, fcntl.LOCK_UN)
                    self.request.sendall(b"\x00")
                else:
                    self.request.sendall(b"\x02")

        with self.lock.open("w") as settings_lock, socketserver.UnixStreamServer(str(socket_path), PauseMeter) as meter:
            fcntl.flock(settings_lock, fcntl.LOCK_EX)
            thread = threading.Thread(target=meter.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            try:
                result = self.request([*setup, (compact_tone_request(3, 30), ACK),
                                       (read, compact_tone_frame(profile, 3, 30))],
                                      method="POST", path_info="/v1/test-tone-sine",
                                      body="value=30", meter_socket=socket_path)
                self.assert_api_response("post", "test-tone-sine", result, 200)
                self.assertEqual(commands, [b"P"])
            finally:
                meter.shutdown()
                thread.join(timeout=3)

    def test_compact_http_dynamics_reads_physical_rows(self):
        firmware = "DSP206 V0104"
        setup = list(zip(REQUESTS, compact_v0104_handshake(firmware), strict=True))
        data = compact_dynamics_data(6)
        struct.pack_into("<H", data, 870, 0x1005)
        for operation, indices, bank, final_row, expected in (
            ("gates-json", (0, 3), "inputs", "InB", {"hold_ms": 200}),
            ("output-compressors-json", (7, 9, 11, 13, 15, 17), "outputs", "Out6", {"ratio": 0x1005, "knee_db": 2}),
            ("limiters-json", (7, 9, 11, 13, 15, 17), "outputs", "Out6", {"ratio": 15, "knee_db": 3}),
        ):
            with self.subTest(operation=operation):
                frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(data, indices), strict=True)]
                reply = self.assert_api_response("get", operation, self.request(frames, path_info=f"/v1/{operation}"), 200)
                self.assertEqual(reply["firmware"], firmware)
                self.assertNotIn("settings_version", reply)
                self.assertEqual(reply[bank][-1]["channel"], final_row)
                for key, value in expected.items():
                    self.assertEqual(reply[bank][-1][key], value)
        indices = (7, 9, 11, 13, 15, 17)
        frames = [*setup, *zip(map(block_request, indices), compact_crossover_frames(data, indices), strict=True)]
        reply = self.assert_api_response("get", "output-compressors", self.request(frames, path_info="/v1/output-compressors"), 200)
        self.assertIn("Out6 Output Compressor", reply["text"])

    def test_compact_http_dynamics_confirms_edits_and_rejects_unknown_stored_values(self):
        setup = list(zip(REQUESTS, compact_v0104_handshake("DSP204 V0104P"), strict=True))
        data = compact_dynamics_data(4)
        indices = (7, 9, 11, 13, 13)
        reads = tuple(map(block_request, indices))
        args = control_form("Out4", -12.5, 9, 62, 527, 4)
        validate(request_schema("output-compressor"), args, "output-compressor")
        changed = bytearray(data)
        values = (9, 61, 526, 4, 155)
        struct.pack_into("<5H", changed, 670, *values)
        command = compact_dynamics_request(0x30, 5, *values)
        frames = [*setup, *zip(reads, compact_crossover_frames(data, indices), strict=True),
                  (command, ACK), *zip(reads, compact_crossover_frames(changed, indices), strict=True)]
        self.assert_api_response("post", "output-compressor", self.request(
            frames, path_info="/v1/output-compressor", method="POST", body=urlencode(args)), 200)

        struct.pack_into("<H", data, 670, 0x1005)
        frames = [*setup, *zip(reads, compact_crossover_frames(data, indices), strict=True)]
        reply = self.assert_api_response("post", "output-compressor", self.request(
            frames, path_info="/v1/output-compressor", method="POST", body=urlencode(args)), 409)
        self.assertIn("outside the supported range", reply["error"])

    def test_v0104_http_matrix_returns_stored_gain_for_inactive_crosspoints(self):
        blocks = v0104_matrix_blocks()
        last = bytearray(blocks[0x1A][7:-3])
        struct.pack_into("<H", last, 20, 0xFFFF)
        blocks[0x1A] = configuration_frame(0x1A, last)
        result = self.request([*zip(REQUESTS, V0104_RESPONSES, strict=True),
                               *((block_request(index), frame) for index, frame in blocks.items())],
                              path_info="/v1/matrix-json")
        reply = self.assert_api_response("get", "matrix-json", result, 200)
        self.assertEqual(reply["firmware"], "DSP408 V0104")
        self.assertEqual([row["channel"] for row in reply["outputs"]], CHANNELS[4:])
        self.assertEqual(reply["outputs"][0]["inputs"][1],
                         {"channel": "InB", "enabled": False, "gain_db": -20.5})
        self.assertEqual(reply["outputs"][3]["inputs"][1],
                         {"channel": "InB", "enabled": True, "gain_db": -3.9})

        self.assertEqual(reply["outputs"][-1]["inputs"][-1],
                         {"channel": "InD", "enabled": True, "gain_db": None})

    def test_presets_json_preserves_names_and_normalizes_slot_selectors(self):
        server = self.start_preview_dsp()
        name = 'A+B"\\ & Mix408'
        store = dict(value="U19", arg1=name, arg2="Test Preset 19")
        validate(request_schema("preset-store"), store, "preset-store")
        result = self.cgi(server, path_info="/v1/preset-store", method="POST", body=urlencode(store))
        self.assert_api_response("post", "preset-store", result, 200)
        reply = self.assert_response(self.cgi(server, path_info="/v1/presets-json"), 200)
        self.assertEqual(reply["firmware"], "FIR408 V0113P")
        self.assertEqual(reply["active_name"], name)
        self.assertEqual([item["slot"] for item in reply["slots"]], [f"U{slot:02}" for slot in range(1, 20)])
        self.assertEqual(reply["slots"][-1], {"slot": "U19", "name": name})
        for selector, slot in (("ACTIVE", "active"), ("u19", "U19")):
            result = self.cgi(server, path_info="/v1/preset-name-json", query=f"value={selector}")
            self.assertEqual(self.assert_response(result, 200),
                             {"firmware": "FIR408 V0113P", "slot": slot, "name": name})
        for path, query in (("/v1/preset-name-json", "value=F00"), ("/v1/matrix-json", "channel=Out8"),
                            ("/v1/peq-json", "channel=Out9")):
            self.assert_response(self.request(path_info=path, query=query), 400)

    def test_active_preset_slot_uses_the_device_slot_number(self):
        server = self.start_preview_dsp()
        for slot in ("F00", "U19"):
            response = self.cgi(server, path_info="/v1/preset-recall", method="POST", body=f"value={slot}")
            self.assert_api_response("post", "preset-recall", response, 200)
            response = self.cgi(server, path_info="/v1/active-preset-slot")
            self.assertEqual(self.assert_api_response("get", "active-preset-slot", response, 200),
                             {"firmware": "FIR408 V0113P", "slot": slot})

    def test_structured_crossover_and_fir_mode_reads(self):
        server = self.start_preview_dsp()
        response = self.cgi(server, path_info="/v1/crossovers-json")
        crossovers = self.assert_api_response("get", "crossovers-json", response, 200)
        self.assertEqual([output["channel"] for output in crossovers["outputs"]], CHANNELS[4:])
        self.assertEqual(crossovers["outputs"][1], {
            "channel": "Out2", "hp": {"frequency_hz": 30.54, "mode": "bw48"},
            "lp": {"frequency_hz": 111.36, "mode": "lr24"},
        })
        response = self.cgi(server, path_info="/v1/fir-mode-json", query="channel=Out8")
        mode = self.assert_api_response("get", "fir-mode-json", response, 200)
        self.assertEqual(mode, {"firmware": "FIR408 V0113P", "channel": "Out8", "mode": "iir"})

    def test_structured_dynamics_reads_return_current_saved_values(self):
        server = self.start_preview_dsp()
        cases = (
            ("gate", "gates-json", "inputs", CHANNELS[:4], "InD", (-9.4, 300, 2000, 999),
             {"threshold_db": -9.0, "attack_ms": 300, "release_ms": 2000, "hold_ms": 999}),
            ("input-compressor", "input-compressors-json", "inputs", CHANNELS[:4],
             "InD", (-9.4, 4, 300, 2000, 6, 19.6875, 7),
             {"threshold_db": -9.0, "ratio": 4, "attack_ms": 300, "release_ms": 2000, "knee_db": 6,
              "frequency_hz": 19.686266, "type": 7}),
            ("limiter", "limiters-json", "outputs", CHANNELS[4:], "Out6", ("9.999999999999999999", 4, 300, 2000, 6),
             {"threshold_db": 9.5, "ratio": 4, "attack_ms": 300, "release_ms": 2000, "knee_db": 6}),
        )
        for write, read, group, channels, channel, values, expected in cases:
            with self.subTest(operation=read):
                result = self.cgi(server, path_info=f"/v1/{write}", method="POST",
                                  body=urlencode(control_form(channel, *values)))
                self.assert_api_response("post", write, result, 200)
                result = self.cgi(server, path_info=f"/v1/{read}")
                data = self.assert_api_response("get", read, result, 200)
                self.assertEqual(data["firmware"], "FIR408 V0113P")
                self.assertEqual([row["channel"] for row in data[group]], channels)
                self.assertEqual(data[group][channels.index(channel)], {"channel": channel, **expected})

    def test_preview_recall_restores_configuration_saved_to_a_user_slot(self):
        server = self.start_preview_dsp()
        name = 'A+B&"= 1'
        store = urlencode(dict(value="U19", arg1=name + " ", arg2="Test Preset 19"))
        self.assert_response(self.cgi(server, method="POST", body=GAIN_FORM), 200)
        result = self.cgi(server, path_info="/v1/preset-store", method="POST", body=store)
        self.assertIs(self.assert_response(result, 200)["ok"], True)
        directory = self.cgi(server, query="op=preset-name&value=U19")
        self.assertEqual(self.assert_response(directory, 200)["text"], name + "\n")

        validate(request_schema("preset-recall"), {"value": "F00"}, "preset-recall")
        factory = self.cgi(server, path_info="/v1/preset-recall", method="POST", body="value=F00")
        self.assert_api_response("post", "preset-recall", factory, 200)
        factory_status = self.assert_response(self.cgi(server, query="op=status"), 200)
        self.assertEqual(factory_status["preset_name"], "Default Preset")
        self.assertEqual(factory_status["channels"][-1]["gain_db"], -14.0)

        recall = self.cgi(server, path_info="/v1/preset-recall", method="POST", body="value=U19")
        self.assert_api_response("post", "preset-recall", recall, 200)
        user_status = self.assert_response(self.cgi(server, query="op=status"), 200)
        self.assertEqual(user_status["preset_name"], name)
        self.assertEqual(user_status["channels"][-1]["gain_db"], -14.1)


if __name__ == "__main__":
    unittest.main()
