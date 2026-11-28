"""Stateful FIR408 protocol fixture for the browser preview."""

import socketserver
from struct import pack, unpack

from test_info import (ACK, BLOCKS, METER_REQUEST, METER_RESPONSE, REQUESTS, RESPONSES,
                       active_slot_response, fir_window_response, preset_details_ack, preset_flags_response,
                       preset_response, with_checksum)


# FIR408 V0113P block numbers and offsets after the response's 7-byte prefix.
GAIN_LOCATIONS = (
    (0x02, 46), (0x05, 34), (0x08, 22), (0x0B, 10),
    (0x0D, 18), (0x0F, 26), (0x11, 34), (0x13, 42),
    (0x16, 0), (0x18, 8), (0x1A, 16), (0x1C, 24),
)
MUTE_BLOCK = 0x1C
BLOCK_PREFIX = 7
BLOCK_SIZE = 50
PRESET_NAME = slice(BLOCK_PREFIX + 2, BLOCK_PREFIX + 16)
ROUTE_LOCATIONS = (
    (0x0B, 26), (0x0D, 34), (0x0F, 42), (0x12, 0),
    (0x14, 8), (0x16, 16), (0x18, 24), (0x1A, 32),
)
LIMITER_LOCATIONS = (
    (0x0D, 8), (0x0F, 16), (0x11, 24), (0x13, 32),
    (0x15, 40), (0x17, 48), (0x1A, 6), (0x1C, 14),
)
FIR_INPUT_NAME = 1460
FIR_OUT8_RECORD = 1352
FIR_OUT8_NAME = 1548
FIR_SHARED_FIRST_WINDOWS = {0x01: 157, 0x0B: 1181}
FIR_SHARED_WINDOW_PREFIX = b"\xff" * 28
FIR_STARTUP_WINDOWS = (0, 157, 315, 472, 630, 708, 787, 866, 945, 1024, 1102, 1181)
HANDSHAKE_RESPONSES = dict(zip(REQUESTS, RESPONSES))


def address(location):
    block, offset = location
    return block * BLOCK_SIZE + offset


class PreviewConnection(socketserver.StreamRequestHandler):
    timeout = 2.0

    def upload_fir(self, body):
        if body in (b"\x4f\x00\x00", b"\x4f\x01\x00"):
            self.fir_chunks[body[1]] = []
            return ACK
        if len(body) < 2:
            return None
        channel = body[1]
        if body[0] == 0x4e and channel == 0x0B:
            self.fir_chunks.setdefault(channel, [])
        chunks = self.fir_chunks.get(channel)
        if chunks is None:
            return None

        if body[0] == 0x4e:
            if len(chunks) == 43:
                return None
            chunk = 42 - len(chunks) if channel in (0x00, 0x01) else len(chunks)
            count = 8 if chunk == 42 else 12
            if body[2:5] != bytes([chunk, 0, 2]) or len(body) != 5 + 4 * count:
                return None
            coefficients = unpack(f">{count}f", body[5:])
            chunks.append(pack(f"<{count}f", *coefficients))
            return ACK

        if body[0] == 0x5b and len(chunks) == 43 and len(body) == 10:
            ordered = reversed(chunks) if channel in (0x00, 0x01) else chunks
            self.server.store_fir_import(channel, b"".join(ordered), body[2:])
            del self.fir_chunks[channel]
            return ACK
        return None

    def read_frame(self):
        header = self.rfile.read(5)
        if len(header) != 5 or header[:4] != b"\x10\x02\x00\x01" or not header[4]:
            return None
        tail = self.rfile.read(header[4] + 3)
        if len(tail) != header[4] + 3 or tail[-3:-1] != b"\x10\x03":
            return None
        frame = header + tail
        return frame if frame == with_checksum(frame[:-1]) else None

    def handle(self):
        self.fir_chunks = {}
        handshake = 0
        try:
            while (frame := self.read_frame()) is not None:
                if handshake < 2 and frame != REQUESTS[handshake]:
                    return
                body = frame[5:-3]
                if body[0] in (0x4f, 0x4e, 0x5b):
                    response = self.upload_fir(body)
                else:
                    response = self.server.reply(frame)
                # None closes the connection. Empty bytes leave it open without answering.
                if response is None:
                    return
                if response:
                    self.wfile.write(response)
                    if handshake < 2:
                        handshake += 1
        except OSError:
            return


class PreviewDSP(socketserver.TCPServer):
    allow_reuse_address = True

    def __init__(self, address):
        self.blocks = {index: bytearray(frame[:-1]) for index, frame in BLOCKS.items()}
        self.fir_coefficients = {
            0x00: pack("<2f", 1, 0.5) + bytes(510 * 4),
            0x01: FIR_SHARED_WINDOW_PREFIX + b"\xff" * (512 * 4),
            0x0B: FIR_SHARED_WINDOW_PREFIX + b"\xff" * (512 * 4),
        }
        self.active_slot = 0
        self.presets = {}
        for slot in range(20):
            snapshot = {index: frame.copy() for index, frame in self.blocks.items()}
            snapshot[0][PRESET_NAME] = b"Default Preset" if slot == 0 else f"Test Preset {slot:02d}".encode()
            self.presets[slot] = snapshot
        super().__init__(address, PreviewConnection)

    def write_record(self, start, data):
        # The wire exposes configuration in 50-byte blocks, including records that span two.
        for index, byte in enumerate(data, start):
            block, offset = divmod(index, BLOCK_SIZE)
            self.blocks[block][BLOCK_PREFIX + offset] = byte

    def store_fir_import(self, channel, coefficients, name):
        prefix = b"" if channel == 0x00 else FIR_SHARED_WINDOW_PREFIX
        self.fir_coefficients[channel] = prefix + coefficients
        if channel in (0x00, 0x01):
            self.write_record(FIR_INPUT_NAME + 8 * channel, name)
        else:
            self.write_record(FIR_OUT8_RECORD, b"\x04")
            self.write_record(FIR_OUT8_RECORD + 6, b"\x00\x02")
            self.write_record(FIR_OUT8_NAME, name)

    def update_flag(self, index, mask, enabled):
        block, offset = divmod(index, BLOCK_SIZE)
        data = self.blocks[block]
        position = BLOCK_PREFIX + offset
        data[position] = (data[position] & ~mask) | (mask if enabled else 0)

    def write_channel(self, command, channel, data):
        gain = address(GAIN_LOCATIONS[channel])
        output = channel - 4
        if command == 0x34 and len(data) == 2 and int.from_bytes(data, "little") <= 400:
            self.write_record(gain, data)
        elif command == 0x35 and data in (b"\x00", b"\x01"):
            offset, bit = (32, channel) if output < 0 else (34, output)
            self.update_flag(address((MUTE_BLOCK, offset)), 1 << bit, data[0])
        elif command == 0x36 and data in (b"\x00", b"\x01"):
            self.write_record(gain + 2, data)
        elif command == 0x38 and len(data) == 2:
            self.write_record(address((0x03, 0)) if channel == 0 else gain + 4, data)
        elif command == 0x3D and len(data) == 8:
            self.write_record(16 + 138 * channel if output < 0 else 568 + 108 * output, data)
        elif command == 0x3A and output >= 0 and len(data) == 1:
            self.write_record(address(ROUTE_LOCATIONS[output]), data)
        elif command == 0x41 and output >= 0 and len(data) == 3 and data[0] < 4:
            self.write_record(address(ROUTE_LOCATIONS[output]) + 2 + 2 * data[0], data[1:])
        elif command == 0x3F and output >= 0 and len(data) == 10:
            self.write_record(address(LIMITER_LOCATIONS[output]), data)
        elif command == 0x3E and output < 0 and len(data) == 8:
            self.write_record(24 + 138 * channel, data)
        elif command == 0x30 and output < 0 and len(data) == 14:
            self.write_record(128 + 138 * channel, data)
        elif command == 0x33 and len(data) == 8 and data[0] < (8 if output < 0 else 9):
            band = data[0]
            base = 80 + 138 * channel if output < 0 else 604 + 108 * output
            self.write_record(base + 6 * band, data[1:7])
            self.update_flag(1436 + 2 * channel + band // 8, 1 << (band % 8), data[7])
        elif command in (0x31, 0x32) and output >= 0 and len(data) == 4:
            base = 588 + 108 * output
            pass_index = int(command == 0x31)
            self.write_record(base + 2 * pass_index, data[:2])
            self.write_record(base + 4 + pass_index, data[2:3])
            self.write_record(base + 6 + pass_index, data[3:4])
        elif command == 0x4B and output >= 0 and len(data) == 8:
            self.write_record(596 + 108 * output, data)
        elif command == 0x4C and output >= 0 and data in (b"\x00", b"\x01"):
            self.write_record(586 + 108 * output, data)
        else:
            return None
        return ACK

    def reply(self, frame):
        if frame in HANDSHAKE_RESPONSES:
            return HANDSHAKE_RESPONSES[frame]
        if frame == METER_REQUEST:
            reply = bytearray(METER_RESPONSE[:-1])
            # The idle preview has no signal on any input or output.
            level_bytes = 3 * len(GAIN_LOCATIONS)
            reply[6:6 + level_bytes] = bytes(level_bytes)
            reply[43] = 0  # No output limiters are active.
            return with_checksum(reply)
        body = frame[5:-3]
        command = body[0]
        if body == b"\x12":
            return ACK
        if body == b"\x22":
            return preset_flags_response(bytes(0xff if slot in self.presets else 0 for slot in range(1, 20)))
        if body == b"\x14":
            return active_slot_response(self.active_slot)
        if command == 0x27 and len(body) == 2:
            block = self.blocks.get(body[1])
            return with_checksum(block) if block is not None else None
        if command == 0x29 and len(body) == 2 and body[1] < 19:
            return preset_response(body[1], self.presets[body[1] + 1][0][PRESET_NAME])
        if command == 0x20 and len(body) == 2 and body[1] in self.presets:
            self.blocks = {index: frame.copy() for index, frame in self.presets[body[1]].items()}
            self.active_slot = body[1]
            return ACK
        if command == 0x21 and len(body) == 2 and 1 <= body[1] <= 19:
            self.presets[body[1]] = {index: frame.copy() for index, frame in self.blocks.items()}
            self.active_slot = body[1]
            return ACK
        if command == 0x26 and len(body) == 15 and all(0x20 <= byte <= 0x7e for byte in body[1:]):
            self.blocks[0][PRESET_NAME] = body[1:]
            return preset_details_ack(self.active_slot, body[1:])
        if command == 0x56 and len(body) == 4 and body[1] == 0:
            window = int.from_bytes(body[2:], "little")
            if window <= 39:
                offset = window * 52
                taps = self.fir_coefficients[0x00]
                return fir_window_response(window, taps[offset:offset + 52])
            for target, first_window in FIR_SHARED_FIRST_WINDOWS.items():
                if first_window <= window < first_window + 40:
                    offset = (window - first_window) * 52
                    taps = self.fir_coefficients[target]
                    return fir_window_response(window, taps[offset:offset + 52])
            if window in FIR_STARTUP_WINDOWS:
                return fir_window_response(window, b"")
        if len(body) >= 3 and body[1] < len(GAIN_LOCATIONS):
            return self.write_channel(command, body[1], body[2:])
        return None


def make_server(address, port=0):
    return PreviewDSP((address, port))
