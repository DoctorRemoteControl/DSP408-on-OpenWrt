"""Serve Live Meters with two independent in-memory Mini devices on localhost."""

import argparse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import socket
import subprocess
from tempfile import TemporaryFile
from threading import Lock
from urllib.parse import urlsplit

from run_web_live import LIVE_ASSETS, PROJECT
from test_info import (
    ACTIVE_SLOT_REQUEST, METER_REQUEST, PRESET_FLAGS_REQUEST, REQUESTS,
    block_request, configuration_frame, preset_flags_response, preset_request, preset_response, with_checksum,
)
from test_usb_transport import DEVICE, mini_meter


MODELS = {'mini': '4x4MINI V010', 'mini-pro': '4x4MINIPRO V010'}
READS = {'meters', 'channel-status', 'active-preset-slot', 'presets-json', 'matrix-json',
         'mini-links-json', 'crossovers-json', 'gates-json', 'output-compressors-json', 'test-tone'}
FIXTURE_RUNNER = Path(os.environ.get('MINI_PREVIEW_BUILD_DIR', PROJECT / 'build/usb')) / 'test-dsp408-hidraw'
WEB = PROJECT / 'web'


class MiniDevice:
    def __init__(self, firmware):
        # Preset records and the live tail from the two emulated V010 recall runs.
        source = json.loads(Path(__file__).with_name('mini-preset-records.json').read_bytes())
        self.startup = tuple(map(bytes.fromhex, source.pop('startup')[firmware]))
        records = {slot: bytes.fromhex(''.join(blocks)) for slot, blocks in source.items()}
        self.factory = records['F00']
        self.slots = {slot: records[slot] + bytes(1) for slot in ('U01', 'U30')}
        self.active = 'U07'
        self.live = bytearray(self.factory + records['working_tail'])
        self.live[2:16] = b'Unsaved Live  '
        self.revision = 0
        self.lock = Lock()

    def change(self, operation, body):
        slot = body.get('slot')
        if not isinstance(slot, str) or not re.fullmatch(r'F00|U(?:0[1-9]|[12][0-9]|30)', slot):
            raise ValueError('Invalid preset slot or name.')
        if type(body.get('revision')) is not int or body['revision'] != self.revision:
            raise RuntimeError('Preset settings changed. Read settings again.')
        if operation == 'recall':
            if slot != 'F00' and slot not in self.slots:
                raise ValueError('This slot is empty.')
            self.live[:420] = self.factory if slot == 'F00' else self.slots[slot][:420]
            for offset in (420, 422, 428):
                self.live[offset:offset + 2] = bytes(2)
        elif operation == 'store':
            if slot == 'F00':
                raise ValueError('Choose a user slot.')
            name = body.get('name')
            if not isinstance(name, str) or len(name) > 14:
                raise ValueError('Use up to 14 Windows-1252 characters.')
            try:
                encoded = name.encode('cp1252')
            except UnicodeEncodeError as exc:
                raise ValueError('Use up to 14 Windows-1252 characters.') from exc
            self.live[2:16] = encoded.partition(b'\0')[0].ljust(14)
            record = bytearray(self.slots.get(slot, bytes(421)))
            record[0] = 0xff
            record[2:421] = self.live[2:421]
            self.slots[slot] = bytes(record)
        else:
            raise ValueError('Invalid preset operation')
        self.active = slot
        self.revision += 1

    def reports(self):
        replies = dict(zip(REQUESTS, self.startup, strict=True))
        replies[METER_REQUEST] = mini_meter(0x8b, 1, 0)
        replies[ACTIVE_SLOT_REQUEST] = with_checksum(bytes.fromhex('100201000214') +
                                                    bytes([int(self.active[1:])]) + b'\x10\x03')
        user_slots = [f'U{i:02d}' for i in range(1, 31)]
        replies[PRESET_FLAGS_REQUEST] = preset_flags_response(bytes(255 if slot in self.slots else 0
                                                                    for slot in user_slots))
        for index, slot in enumerate(user_slots):
            replies[preset_request(index)] = preset_response(index, self.slots.get(slot, self.factory)[2:16])
        for index, start in enumerate(range(0, len(self.live), 50)):
            replies[block_request(index)] = configuration_frame(index, self.live[start:start + 50])
        return {b'\0' + req.ljust(64, b'\0'): reply.ljust(64, b'\0') for req, reply in replies.items()}

    def read(self, operation, query=''):
        if operation == 'peq-json' and re.fullmatch('channel=Out[1-4]', query):
            args = ['--peq-json', query.split('=')[1]]
        elif operation in READS and not query:
            args = ['--' + {'meters': 'meters-json', 'test-tone': 'test-tone-json'}.get(operation, operation)]
        else:
            raise KeyError(operation)
        replies = self.reports()
        # The test runner opens only the inherited socket for this reserved device path.
        local, remote = socket.socketpair(type=socket.SOCK_SEQPACKET)
        with local, remote, TemporaryFile() as output:
            remote.settimeout(4)
            env = dict(os.environ, DSP408_TEST_HIDRAW_FD=str(local.fileno()))
            with subprocess.Popen([FIXTURE_RUNNER, *args, '--usb-device', DEVICE], env=env,
                                  pass_fds=(local.fileno(),), stdout=output, stderr=subprocess.PIPE) as proc:
                local.close()
                try:
                    while report := remote.recv(256):
                        remote.sendall(replies[report])
                    _, error = proc.communicate(timeout=2)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                if proc.returncode:
                    raise OSError(error.decode().strip() or 'Mini simulation read failed')
                output.seek(0)
                data = json.load(output)
        # The hardware reader substitutes '?' for extended bytes. The simulator
        # owns the original records, so it can display the editor's Windows names.
        if operation in ('channel-status', 'presets-json'):
            active_name = self.live[2:16].partition(b'\0')[0].rstrip(b' ').decode('cp1252')
            if operation == 'channel-status':
                data['preset_name'] = active_name
            else:
                data['active_name'] = active_name
                for row in data['slots']:
                    record = self.slots.get(row['slot'], self.factory)
                    row['name'] = record[2:16].replace(b'\0', b' ').rstrip(b' ').decode('cp1252')
        if operation in ('presets-json', 'active-preset-slot'):
            data['simulation_revision'] = self.revision
        return data


class Handler(BaseHTTPRequestHandler):
    def respond(self, status, data, kind='application/json'):
        body = json.dumps(data).encode() if kind == 'application/json' else data
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def route(self):
        url = urlsplit(self.path)
        _, model, path = (url.path.split('/', 2) + [''])[:3]
        return self.server.devices[model], path, url.query

    def do_GET(self):
        if urlsplit(self.path).path == '/':
            self.send_response(302)
            self.send_header('Location', '/mini/')
            self.end_headers()
            return
        try:
            device, path, query = self.route()
            if not path and not urlsplit(self.path).path.endswith('/'):
                self.send_response(302)
                self.send_header('Location', urlsplit(self.path).path + '/')
                self.end_headers()
                return
            if path in ('', 'index.html', 'live.html'):
                page = (WEB / 'live.html').read_bytes().replace(b'<body>', b'<body data-mini-simulation="true">')
                self.respond(200, page, 'text/html; charset=utf-8')
            elif path == 'initial-meters.json':
                with device.lock:
                    sample = device.read('meters')
                sample['recorded_at'] = datetime.now(timezone.utc).isoformat()
                self.respond(200, sample)
            elif path in LIVE_ASSETS:
                self.respond(200, (WEB / path).read_bytes(), mimetypes.guess_type(path)[0])
            elif path.startswith('cgi-bin/dsp/v1/'):
                with device.lock:
                    data = device.read(path.removeprefix('cgi-bin/dsp/v1/'), query)
                self.respond(200, data)
            else:
                raise KeyError(path)
        except KeyError:
            self.respond(404, {'error': 'Unknown simulation resource'})
        except (OSError, subprocess.SubprocessError) as exc:
            self.respond(500, {'error': str(exc)})

    def do_POST(self):
        try:
            device, path, query = self.route()
            if path not in ('simulation/store', 'simulation/recall') or query:
                raise KeyError(path)
            size = int(self.headers.get('Content-Length', 0))
            if self.headers.get_content_type() != 'application/json' or not 1 <= size <= 512:
                raise ValueError('Invalid simulation request')
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError('Invalid simulation request')
            with device.lock:
                device.change(path.split('/')[1], body)
            self.respond(200, {'ok': True})
        except KeyError:
            self.respond(404, {'error': 'Unknown simulation resource'})
        except ValueError as exc:
            self.respond(400, {'error': str(exc)})
        except RuntimeError as exc:
            self.respond(409, {'error': str(exc)})


def make_server(port):
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.devices = {model: MiniDevice(firmware) for model, firmware in MODELS.items()}
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8080)
    args = parser.parse_args()
    if not FIXTURE_RUNNER.is_file():
        parser.error('Build the simulated hidraw runner with make mini-preview.')
    with make_server(args.port) as server:
        print(f'Mini and Mini Pro simulation: http://127.0.0.1:{server.server_port}/mini/', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
