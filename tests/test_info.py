import json
import os
from decimal import Decimal
import shlex
import socket
import struct
import subprocess
import threading
import time
import unittest

from fir408_fixture import configuration_bytes


REQUESTS = tuple(bytes.fromhex(frame) for frame in (
    "10 02 00 01 01 10 10 03 11",
    "10 02 00 01 01 13 10 03 12",
    "10 02 00 01 01 2C 10 03 2D",
))
# Recorded FIR408 V0113P handshake, see README.md.
RESPONSES = tuple(bytes.fromhex(frame) for frame in (
    "10 02 01 00 02 10 33 10 03 21",
    "10 02 01 00 0E 13 46 49 52 34 30 38 20 56 30 31 31 33 50 10 03 59",
    "10 02 01 00 08 2C 00 27 0F 00 00 00 00 10 03 0C",
))
METER_REQUEST = bytes.fromhex("10 02 00 01 01 40 10 03 41")
ACTIVE_SLOT_REQUEST = bytes.fromhex("10 02 00 01 01 14 10 03 15")
SESSION_CONFIRM_REQUEST = bytes.fromhex("10 02 00 01 01 12 10 03 13")
PRESET_FLAGS_REQUEST = bytes.fromhex("10 02 00 01 01 22 10 03 23")
METER_RESPONSE = bytes.fromhex(
    "10 02 01 00 2B 40 26 3C 91 00 00 00 00 00 00 00 00 00 A4 3B 76 "
    "00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 22 3D DD "
    "0B 81 11 22 33 44 10 03 05"
)
# Recorded write and DSP ACK from the Raider live validation (see README).
GAIN_REQUEST = bytes.fromhex("10 02 00 01 04 34 0B 8B 00 10 03 B0")
ACK = bytes.fromhex("10 02 01 00 01 01 10 03 00")
OUT8_BLOCK_REQUEST = bytes.fromhex("10 02 00 01 02 27 1C 10 03 39")
NAME_BLOCK_INDICES = (0x00, 0x03, 0x05, 0x08, 0x0B, 0x0D, 0x0F, 0x11, 0x14, 0x16, 0x18, 0x1A)
STATUS_BLOCK_INDICES = (0x00, 0x02, 0x03, 0x05, 0x08, 0x0B, 0x0D, 0x0F,
                        0x11, 0x13, 0x14, 0x16, 0x18, 0x1A, 0x1C)
MATRIX_BLOCK_INDICES = (0x0B, 0x0D, 0x0F, 0x10, 0x12, 0x14, 0x16, 0x18, 0x1A)
LIMITER_BLOCK_INDICES = (0x0D, 0x0F, 0x11, 0x13, 0x15, 0x17, 0x18, 0x1A, 0x1C)
GATE_BLOCK_INDICES = (0x00, 0x03, 0x06, 0x08)
INPUT_COMPRESSOR_BLOCK_INDICES = (0x02, 0x05, 0x08, 0x0A, 0x0B)
CROSSOVER_BLOCK_INDICES = (0x0B, 0x0D, 0x0E, 0x10, 0x12, 0x14, 0x16, 0x18, 0x1A, 0x1B)
FIR_BLOCK_INDICES = (0x0B, 0x0C, 0x0E, 0x10, 0x12, 0x14, 0x16, 0x18, 0x19, 0x1B)
FIR_FILENAME_BLOCK_INDICES = (0x1D, 0x1E, 0x1F)
# Recorded command 56 exchanges in fir408-probe-cmd56-boundary, offsets 0 and 39.
FIR_WINDOW_0_REQUEST = bytes.fromhex("10 02 00 01 04 56 00 00 00 10 03 52")
FIR_WINDOW_0_RESPONSE = bytes.fromhex(
    "10 02 01 00 38 56 00 00 00 00 00 80 3F 00 00 00 3F 00 00 00 "
    "00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 "
    "00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 "
    "00 10 03 EE"
)
FIR_WINDOW_39_REQUEST = bytes.fromhex("10 02 00 01 04 56 00 27 00 10 03 75")
FIR_WINDOW_39_RESPONSE = bytes.fromhex(
    "10 02 01 00 38 56 00 00 27 00 00 00 00 00 00 00 00 00 00 00 "
    "00 00 00 00 00 00 00 00 00 FF FF FF FF FF FF FF FF FF FF FF "
    "FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF FF "
    "FF 10 03 49"
)
# Recorded write in fir408-probe-4b-out2/summary.md (highpass, window-raw-6).
OUT2_FIR_OPTIONS = ("--set-fir-generator", "Out2", "highpass", "sinc", "250", "20160", "512")
OUT2_FIR_REQUEST = bytes.fromhex("10 02 00 01 0A 4B 05 02 06 6E 00 2C 01 08 00 10 03 0B")
OUT1_FIR_OPTIONS = ("--set-fir-generator", "Out1", "bandpass", "0x01", "19.6875", "20160", "1024")
OUT1_FIR_REQUEST = bytes.fromhex("10 02 00 01 0A 4B 04 03 01 00 00 2C 01 18 00 10 03 72")
OUT1_FIR_MODE_REQUEST = bytes.fromhex("10 02 00 01 03 4C 04 01 10 03 4A")
OUT8_IIR_MODE_REQUEST = bytes.fromhex("10 02 00 01 03 4C 0B 00 10 03 44")
OUT2_HP_OPTIONS = ("--set-crossover", "Out2", "hp", "40", "bs48")
OUT2_HP_REQUEST = bytes.fromhex("10 02 00 01 06 32 05 1F 00 13 10 10 03 2D")
OUT8_LP_OPTIONS = ("--set-crossover", "Out8", "lp", "20160", "bypass")
OUT8_LP_REQUEST = bytes.fromhex("10 02 00 01 06 31 0B 2C 01 00 12 10 03 03")
OUT6_LIMITER_OPTIONS = ("--set-limiter", "Out6", "-9.8", "4", "300", "2000", "6.000")
OUT6_LIMITER_REQUEST = bytes.fromhex("10 02 00 01 0C 3F 09 04 00 2B 01 CF 07 06 00 A1 00 10 03 7B")
IND_GATE_OPTIONS = ("--set-gate", "InD", "-9.8", "300", "2000", "999")
IND_GATE_REQUEST = bytes.fromhex("10 02 00 01 0A 3E 03 2B 01 CF 07 E6 03 A1 00 10 03 91")
IND_GATE_RECORD = bytes.fromhex("2B 01 CF 07 E6 03 A1 00")
IND_COMPRESSOR_OPTIONS = ("--set-input-compressor", "InD", "-9.8", "4", "300", "2000", "6", "1000", "7")
IND_COMPRESSOR_REQUEST = bytes.fromhex("10 02 00 01 10 30 03 04 00 2B 01 CF 07 06 00 A1 00 AA 00 7B 07 10 03 B4")
IND_COMPRESSOR_RECORD = bytes.fromhex("04 00 2B 01 CF 07 06 00 A1 00 AA 00 7B 07")
INA_PEQ4_OPTIONS = ("--set-peq", "InA", "4", "8000", "1.2", "-3.19", "low-shelf", "off")
INA_PEQ4_REQUEST = bytes.fromhex("10 02 00 01 0A 33 00 03 59 00 04 01 13 01 00 10 03 74")
OUT8_PEQ9_OPTIONS = ("--set-peq", "Out8", "9", "20160", "128", "12", "allpass2", "on")
OUT8_PEQ9_REQUEST = bytes.fromhex("10 02 00 01 0A 33 0B 08 F0 00 2C 01 64 08 01 10 03 8A")
OUT1_ROUTE_REQUEST = bytes.fromhex("10 02 00 01 03 3A 04 09 10 03 34")
OUT3_IND_MATRIX_GAIN_REQUEST = bytes.fromhex("10 02 00 01 05 41 06 03 17 01 10 03 57")
RUNNER = shlex.split(os.environ.get("DSP408_TEST_RUNNER", "./build/dsp408-info"))
BIND = os.environ.get("DSP408_TEST_BIND", "127.0.0.1")


def with_checksum(frame):
    checksum = 0
    for byte in frame:
        checksum ^= byte
    return bytes(frame) + bytes([checksum])


V0115P_RESPONSES = (RESPONSES[0],
                    with_checksum(RESPONSES[1][:6] + b"FIR408 V0115P" + RESPONSES[1][-3:-1]),
                    RESPONSES[2])
# Exact transition slots with the preceding and following packed words.
V0115P_METERS = with_checksum(METER_RESPONSE[:6] + bytes.fromhex(
    "35 3F 3A 35 3F 3B 35 3F 3C 00 FF 00 "
    "B4 3F CD B4 3F CE B4 3F CF 80 3F 00 00 3F 00 00 00 00 80 7F 00 00 BF 00"
) + bytes.fromhex("00 81 00 00 00 00 10 03"))


def fir_meter_response(outputs, limiter_mask=0):
    return with_checksum(METER_RESPONSE[:18] + bytes.fromhex(outputs) +
                         bytes([METER_RESPONSE[42], limiter_mask]) + METER_RESPONSE[44:-1])


V0104_RESPONSES = (
    with_checksum(bytes.fromhex("10 02 01 00 02 10 13 10 03")),
    with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"DSP408 V0104 \x10\x03"),
    with_checksum(bytes.fromhex("10 02 01 00 07 2C 00 27 0F 00 00 00 10 03")),
)
# Captured V0104 slot, zero, negative amplitude, infinity, full scale and seven silent slots.
V0104_SLOTS = bytes.fromhex("D0 3C C1 00 00 00 D0 BC C1 80 7F 00 80 3F 00") + bytes(21)
V0104_METER_RESPONSE = with_checksum(bytes.fromhex("10 02 01 00 27 40") + V0104_SLOTS + b"\x00\x80\x10\x03")


def block_request(index):
    return with_checksum(bytes.fromhex("10 02 00 01 02 27") + bytes([index, 0x10, 0x03]))


def v0104_block_response(index, size):
    return configuration_frame(index, bytes(range(index, index + size)))


def configuration_frame(index, data):
    body = bytes([len(data) + 2, 0x24, index]) + data
    return with_checksum(b"\x10\x02\x01\x00" + body + b"\x10\x03")


def fir408_blocks():
    config = configuration_bytes()
    return {index: configuration_frame(index, config[start:start + 50])
            for index, start in enumerate(range(0, len(config), 50))}


BLOCKS = fir408_blocks()


COMPACT_TONE_PROFILES = (
    ("DSP204 V0104", 0x0E, 24, 12),
    ("DSP204 V0104P", 0x0E, 24, 12),
    ("DSP206 V0104", 0x12, 28, 16),
    ("DSP206 V0104P", 0x12, 28, 16),
)


def compact_tone_frame(profile, source, selector):
    _, index, size, offset = profile
    data = bytearray([0xA5] * size)
    struct.pack_into("<HH", data, offset, source, selector)
    return configuration_frame(index, data)


def compact_tone_request(source, selector):
    return with_checksum(bytes.fromhex("10 02 00 01 03 39") + bytes([source, selector, 0x10, 0x03]))


def compact_v0104_handshake(name):
    encoded = name.encode("ascii") + b" "
    identity = with_checksum(bytes.fromhex("10 02 01 00") + bytes([1 + len(encoded), 0x13]) +
                             encoded + b"\x10\x03")
    return (V0104_RESPONSES[0], identity, V0104_RESPONSES[2])


# Both original DSP408 V0104 and V0104P firmware images returned these
# block bytes with source 3 and selector 17.
V0104P_TONE_HANDSHAKE = (
    V0104_RESPONSES[0],
    with_checksum(bytes.fromhex("10 02 01 00 0E 13 44 53 50 34 30 38 20 56 30 31 30 34 50 10 03")),
    V0104_RESPONSES[2],
)
DSP408_TONE_BLOCK = with_checksum(bytes.fromhex(
    "10 02 01 00 32 24 1C 18 01 00 00 00 00 80 00 00 00 00 00 00 00 00 00 00 00 "
    "00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 03 00 11 00 00 00 00 "
    "00 00 00 00 00 10 03"
))
V0104P_TONE_READING = {
    "firmware": "DSP408 V0104P", "source_raw": 3, "source": "sine",
    "sine_selector_raw": 17, "sine_frequency_hz": 1000,
}
V0104_TONE_READING = V0104P_TONE_READING | {"firmware": "DSP408 V0104"}


def dsp408_tone_frame(source, selector):
    data = bytearray(DSP408_TONE_BLOCK[7:-3])
    struct.pack_into("<HH", data, 36, source, selector)
    return configuration_frame(0x1C, data)


V0104_BLOCKS = tuple(v0104_block_response(index, 48 if index == 0x1C else 50) for index in range(29))


V0104_CHANNEL_BLOCK_INDICES = (0x02, 0x03, 0x05, 0x08, 0x0B, 0x0D, 0x0F,
                               0x11, 0x13, 0x15, 0x17, 0x19, 0x1A, 0x1C)
V0104_STATUS_BLOCK_INDICES = (0, 2, 3, 5, 6, 8, 11, 13, 15, 17, 19, 21, 22, 23, 24, 25, 26, 28)
V0104_STATUS_LABELS = ("In A", "In B", 'IC"?\\mix', "In D", "Woofer", "Mid", "High",
                       "Main R", "Sub", "Out6Name", "Delay", "Spare")
V0104_STATUS_GAINS = ("-20.5", "-20.0", "-19.9", "0.0", "0.1", "0.2",
                      "0.3", "0.4", "0.5", "0.6", "0.7", "12.0")
V0104_STATUS_MUTED = (False, True, False, True, True, False, True, False, True, False, True, False)


def v0104_status_blocks():
    data = bytearray([0xA5]) * 1448
    data[2:16] = b"Preset V0104  "
    name_starts = (16, 156, 296, 436, 576, 680, 784, 888, 992, 1096, 1200, 1304)
    gain_starts = (148, 288, 428, 568, 672, 776, 880, 984, 1088, 1192, 1296, 1400)
    raw_gains = (79, 80, 81, 280, 281, 282, 283, 284, 285, 286, 287, 400)
    for index, (label, name_at, gain_at, raw) in enumerate(
            zip(V0104_STATUS_LABELS, name_starts, gain_starts, raw_gains, strict=True)):
        data[name_at:name_at + 8] = label.encode().ljust(8, b" ")
        data[gain_at:gain_at + 6] = struct.pack("<HHH", raw, (index % 2) << 8, 96 * index + 1)
    data[1408:1412] = bytes.fromhex("FA 01 55 FF")
    return tuple(configuration_frame(index, data[start:start + 50])
                 for index, start in enumerate(range(0, len(data), 50)))


V0104_MATRIX_BLOCK_INDICES = (0x0B, 0x0D, 0x0F, 0x10, 0x11, 0x12, 0x14, 0x16, 0x18, 0x1A)
V0104_MATRIX_MASKS = (0x8015, 0x8000, 0x02, 0x0F, 0x08, 0x04, 0x03, 0x0A)
V0104_MATRIX_GAINS = (
    (0, 79, 80, 81), (120, 121, 122, 123), (220, 221, 222, 223), (240, 241, 242, 243),
    (250, 251, 252, 253), (260, 261, 262, 263), (270, 271, 272, 273), (277, 278, 279, 280),
)


V0104_CROSSOVER_INDICES = (0x02, 0x05, 0x08, 0x0B, 0x0B, 0x0D, 0x0E,
                          0x10, 0x12, 0x14, 0x16, 0x18, 0x1A)
CROSSOVER_MODE_LABELS = (
    "bypass", "bw6", "bs6", "bw12", "bs12", "lr12", "bw18", "bs18", "bw24", "bs24", "lr24",
    "bw30", "bs30", "bw36", "bs36", "lr36", "bw42", "bs42", "bw48", "bs48", "lr48",
)


V0104_CROSSOVER_POSITIONS = (142, 282, 422, 562, 594, 698, 802, 906, 1010, 1114, 1218, 1322)
V0104_LINK_POSITIONS = (154, 294, 434, 574, 678, 782, 886, 990, 1094, 1198, 1302, 1406)
FIR408_LINK_POSITIONS = (152, 290, 428, 566, 674, 782, 890, 998, 1106, 1214, 1322, 1430)
FIR_OUTPUT_LINK_BLOCKS = tuple(address // 50 for address in FIR408_LINK_POSITIONS[4:])
FIR_OUTPUT_LINK_REQUESTS = tuple(map(block_request, FIR_OUTPUT_LINK_BLOCKS))
FIR_OUTPUT_LINK_REPLIES = tuple(BLOCKS[index] for index in FIR_OUTPUT_LINK_BLOCKS)
LINK_WORDS = (9, 2, 4, 0, 1, 130, 4, 8, 16, 32, 64, 0)
FIR408_LINK_HANDSHAKES = {"FIR408 V0113P": RESPONSES, "FIR408 V0115P": V0115P_RESPONSES}


def v0104_crossover_data():
    data = bytearray([0xA5]) * 1448
    for channel, position in enumerate(V0104_CROSSOVER_POSITIONS):
        hp = 170 if channel == 5 else 13 * channel
        struct.pack_into("<HHBB", data, position, hp, 300 - 11 * channel,
                         (2 * channel) % 21, (2 * channel + 1) % 21)
        struct.pack_into("<H", data, V0104_LINK_POSITIONS[channel], 1 << (channel - 4 if channel >= 4 else channel))
    return data


def v0104_crossover_blocks():
    data = v0104_crossover_data()
    return {index: configuration_frame(index, data[50 * index:50 * (index + 1)])
            for index in V0104_CROSSOVER_INDICES}


def link_exchanges(handshake, data, positions, words):
    for address, word in zip(positions, words, strict=True):
        struct.pack_into("<H", data, address, word)
    indices = [address // 50 for address in positions]
    return [*zip(REQUESTS, handshake, strict=True),
            *((block_request(index), configuration_frame(index, data[index * 50:(index + 1) * 50]))
              for index in indices)]


def v0104_link_exchanges(words=LINK_WORDS, *, short_final=False, firmware="DSP408 V0104"):
    data = v0104_crossover_data()
    if short_final:
        del data[-1]
    handshake = V0104P_TONE_HANDSHAKE if firmware == "DSP408 V0104P" else V0104_RESPONSES
    return link_exchanges(handshake, data, V0104_LINK_POSITIONS, words)


def fir408_link_exchanges(firmware, words=LINK_WORDS):
    return link_exchanges(FIR408_LINK_HANDSHAKES[firmware], configuration_bytes(), FIR408_LINK_POSITIONS, words)


COMPACT_LINK_PROFILES = {
    "DSP204 V0104": 4, "DSP204 V0104P": 4, "DSP206 V0104": 6, "DSP206 V0104P": 6,
}


def compact_link_exchanges(firmware, inputs=(3, 0), outputs=None):
    count = COMPACT_LINK_PROFILES[firmware]
    if outputs is None:
        outputs = (1, 10, 4, 0) if count == 4 else (1, 34, 4, 8, 16, 0)
    positions = (154, 294, 394, 494, 594, 694, 794, 894)[:2 + count]
    data = bytearray([0xA5]) * (724 if count == 4 else 928)
    return link_exchanges(compact_v0104_handshake(firmware), data, positions, inputs + outputs)


def v0104_crossover_edit_exchange(channel, pass_index, frequency, mode, failure=None):
    before = v0104_crossover_data()
    bank = V0104_LINK_POSITIONS[:4] if channel < 4 else V0104_LINK_POSITIONS[4:]
    position = V0104_CROSSOVER_POSITIONS[channel]
    link_blocks = [address // 50 for address in bank]
    pair_blocks = list(range(position // 50, (position + 5) // 50 + 1))

    def exchange_blocks(data, indices, short_block=None):
        return [(block_request(index), configuration_frame(
            index, data[index * 50:min(len(data), (index + 1) * 50 - (index == short_block))]))
            for index in indices]

    frames = list(zip(REQUESTS, V0104_RESPONSES, strict=True))
    if failure == "linked":
        struct.pack_into("<H", before, bank[0], 0x0003)
        struct.pack_into("<H", before, bank[1], 0)
    elif failure == "invalid-bank":
        struct.pack_into("<H", before, bank[-1], 0)
    frames.extend(exchange_blocks(before, link_blocks))
    if failure in ("linked", "invalid-bank"):
        return frames

    frames.extend(exchange_blocks(before, pair_blocks))
    after = bytearray(before)
    struct.pack_into("<H", after, position + 2 * pass_index, frequency)
    after[position + 4 + pass_index] = mode
    command = bytes((0x31 if pass_index else 0x32, channel)) + struct.pack("<HB", frequency, mode)
    command = with_checksum(b"\x10\x02\x00\x01\x05" + command + b"\x10\x03")
    if failure == "foreign-ack":
        return [*frames, (command, with_checksum(bytes.fromhex("10 02 02 00 01 01 10 03")))]
    frames.append((command, ACK))
    if failure == "changed-bank":
        struct.pack_into("<H", after, bank[-1], 0)
    frames.extend(exchange_blocks(after, link_blocks))
    if failure == "changed-bank":
        return frames
    if failure == "companion":
        after[position + 4 + (1 - pass_index)] = 20
    frames.extend(exchange_blocks(after, pair_blocks, pair_blocks[-1] if failure == "short-block" else None))
    return frames


V0104P_SETTINGS_INDICES = {
    "crossovers": V0104_CROSSOVER_INDICES,
    "gates": (0, 3, 6, 8, 9),
    "output-compressors": (13, 15, 17, 19, 21, 23, 25, 27),
    "limiters": (13, 15, 17, 19, 21, 23, 25, 27),
}


def v0104p_settings_data():
    data = bytearray([0xA5]) * 1448
    for index, frame in v0104_crossover_blocks().items():
        data[50 * index:50 * (index + 1)] = frame[7:-3]
    for index, offset in enumerate((24, 164, 304, 444)):
        struct.pack_into("<HHHH", data, offset, 290 + index, 200 + index, 480 + index, 7 + index)
    for index, offset in enumerate((654, 758, 862, 966, 1070, 1174, 1278, 1382)):
        struct.pack_into("<HHHHH", data, offset, 9 + index, 341 + index, 650 + index, 258 + index, 199 + index)
        struct.pack_into("<HHHH", data, offset + 10, 509 + index, 1810 + index, 290 + index, 213 + index)
    return data


def v0104p_settings_exchanges(operation):
    data = v0104p_settings_data()
    setup = zip(REQUESTS, compact_v0104_handshake("DSP408 V0104P"), strict=True)
    return [*setup, *((block_request(index), configuration_frame(index, data[50 * index:50 * (index + 1)]))
                     for index in V0104P_SETTINGS_INDICES[operation])]


def compact_crossover_data(output_count):
    size = 724 if output_count == 4 else 928
    data = bytearray([0xA5]) * size
    records = (142, 282, *(310 + 100 * i for i in range(output_count)))
    link_words = (154, 294, *(394 + 100 * i for i in range(output_count)))
    for selector, (record, link) in enumerate(zip(records, link_words, strict=True)):
        struct.pack_into("<HHBB", data, record, 170 + selector, 300 - selector, selector, 20 - selector)
        struct.pack_into("<H", data, link, 1 << (selector if selector < 2 else selector - 2))
    return data


def compact_crossover_frames(data, indices):
    return tuple(configuration_frame(index, data[50 * index:50 * (index + 1)]) for index in indices)


def compact_scalar_data(count):
    data = compact_crossover_data(count)
    data[2:16] = b"Compact Preset"
    gains = (148, 288, *(388 + 100 * i for i in range(count)))
    names = (16, 156, *(296 + 100 * i for i in range(count)))
    for index, (gain, name) in enumerate(zip(gains, names, strict=True)):
        struct.pack_into("<HHH", data, gain, 280 + index, index % 2, 96 * index + 1)
        data[name:name + 8] = f"Ch{index + 1}".encode().ljust(8, b" ")
    struct.pack_into("<HH", data, 696 + 100 * (count - 4), 0xA582, 0x5A92)
    return data


def compact_status_indices(count, names=True):
    return (0, 2, 3, *range(5, 6 + 2 * count)) if names else (2, 3, *range(5, 6 + 2 * count, 2))


def compact_scalar_request(command, selector, target):
    value = bytes((target,)) if command == 0x35 else struct.pack("<H", target)
    return with_checksum(bytes((0x10, 2, 0, 1, 2 + len(value), command, selector)) + value + b"\x10\x03")


def compact_peq_data(output_count):
    data = compact_scalar_data(output_count)
    for selector in range(2 + output_count):
        base = 94 + 140 * selector if selector < 2 else 316 + 100 * (selector - 2)
        count = 8 if selector < 2 else 9
        for band in range(count):
            struct.pack_into("<HHBB", data, base + 6 * band, 120 + band, 170 + band, 10 + band, band)
        struct.pack_into("<H", data, 700 + 100 * (output_count - 4) + 2 * selector,
                         0xA080 if selector < 2 else 0x5002)
    global_address = 718 if output_count == 4 else 922
    struct.pack_into("<HH", data, global_address, 0xA501, 0x5A20)
    return data


def compact_peq_request(selector, band, gain, frequency, q, kind, bypass):
    return with_checksum(bytes((0x10, 2, 0, 1, 10, 0x33, selector, band)) +
                         struct.pack("<HHBBB", gain, frequency, q, kind, bypass) + b"\x10\x03")


def compact_matrix_data(outputs):
    data = compact_scalar_data(outputs)
    for output in range(outputs):
        struct.pack_into("<HHH", data, 304 + 100 * output, output % 4, 80 + output, 218 + output)
    return data


def matrix_request(opcode, selector, *values):
    return with_checksum(bytes((0x10, 2, 0, 1, 2 + len(values), opcode, selector, *values, 0x10, 3)))


def compact_dynamics_data(outputs):
    data = compact_scalar_data(outputs)
    for channel in range(2):
        struct.pack_into("<4H", data, 24 + 140 * channel, 0, 99, 199, 90 + 2 * channel)
    for channel in range(outputs):
        struct.pack_into("<9H", data, 370 + 100 * channel, channel, 49, 499, 2, 220 - channel,
                         59, 599, 3, 180 - channel)
    return data


def compact_dynamics_request(opcode, selector, *values):
    records = struct.pack(f"<{len(values)}H", *values)
    return with_checksum(bytes((0x10, 2, 0, 1, 2 + len(records), opcode, selector)) + records + b"\x10\x03")


def v0104_matrix_blocks():
    data = bytearray([0xA5]) * 1448
    routes = (584, 688, 792, 896, 1000, 1104, 1208, 1312)
    for offset, mask, gains in zip(routes, V0104_MATRIX_MASKS, V0104_MATRIX_GAINS, strict=True):
        struct.pack_into("<5H", data, offset, mask, *gains)
    return {index: configuration_frame(index, data[50 * index:50 * (index + 1)])
            for index in V0104_MATRIX_BLOCK_INDICES}


def fir_window_request(index):
    return with_checksum(FIR_WINDOW_0_REQUEST[:7] + struct.pack("<H", index) + FIR_WINDOW_0_REQUEST[9:-1])


def fir_window_response(index, data):
    return with_checksum(FIR_WINDOW_0_RESPONSE[:7] + struct.pack(">H", index) + data.ljust(52, b"\xff") +
                         FIR_WINDOW_0_RESPONSE[-3:-1])


FIR_IMPORT_TOKENS = [str(((-1) ** tap * (tap + 0.125)) / 1021) for tap in range(512)]
FIR_IMPORT_TOKENS[239:243] = ["-0.0", "1.401298464324817e-45", "+1.23456789E-7", ".25"]
FIR_IMPORT_TEXT = " \t\r\n" + ",; \r\n\t".join(FIR_IMPORT_TOKENS) + "\n"
FIR_IMPORT_TAPS = tuple(map(float, FIR_IMPORT_TOKENS))
FIR_IMPORT_NAME_REQUEST = block_request(0x1D)
FIR_IMPORT_READ_REQUESTS = tuple(fir_window_request(index) for index in range(40))
FIR_OUT8_WINDOW_REQUESTS = tuple(fir_window_request(index) for index in range(1181, 1221))
FIR_OUT8_METADATA_REQUESTS = tuple(block_request(index) for index in (0x1B, 0x1E, 0x1F))


def fir_import_requests(taps, name, *, channel="InA"):
    def request(body):
        return with_checksum(b"\x10\x02\x00\x01" + bytes([len(body)]) + body + b"\x10\x03")

    if channel in ("InA", "InB"):
        selector, indices = ("InA", "InB").index(channel), range(42, -1, -1)
        yield request(bytes([0x4F, selector, 0]))
    else:
        assert channel == "Out8"
        selector, indices = 0x0B, range(43)
    for index in indices:
        offset = index * 12
        chunk = taps[offset:offset + 12]
        yield request(bytes([0x4E, selector, index, 0, 2]) + struct.pack(f">{len(chunk)}f", *chunk))
    yield request(bytes([0x5B, selector]) + name.encode("ascii").ljust(8, b" "))


def fir_import_readback(taps):
    data = struct.pack("<512f", *taps)
    return tuple(fir_window_response(index, data[offset:offset + 52])
                 for index, offset in enumerate(range(0, len(data), 52)))


def fir_shared_window_readback(taps, start, before, after):
    data = before + struct.pack("<512f", *taps) + after
    return tuple(fir_window_response(index, data[offset:offset + 52])
                 for index, offset in enumerate(range(0, len(data), 52), start=start))


def fir_out8_readback(taps, *, blank_neighbors=False):
    # The first seven slots and final slot belong to neighboring channels.
    if blank_neighbors:
        before, after = b"\xff" * 28, b"\xff" * 4
    else:
        before = struct.pack("<7f", 8, 9, 10, 11, 12, 13, 14)
        after = struct.pack("<f", -27)
    return fir_shared_window_readback(taps, 1181, before, after)


def preset_request(index):
    return with_checksum(bytes.fromhex("10 02 00 01 02 29") + bytes([index, 0x10, 0x03]))


def preset_response(index, name):
    return with_checksum(bytes.fromhex("10 02 01 00 10 29") + bytes([index]) + name + b"\x10\x03")


def preset_flags_response(flags):
    return with_checksum(b"\x10\x02\x01\x00" + bytes([len(flags) + 1, 0x22]) + flags + b"\x10\x03")


def v0104_preset_catalog():
    # Slot U01 uses the default name and is stored. Slot U02 has the same name but is empty.
    names = (b"Default Preset",) * 19 + (b"Last saved    ",)
    flags = bytes([0xFF, 0, 1]) + bytes(16) + bytes([0xFF])
    replies = tuple(preset_response(index, name) for index, name in enumerate(names))
    active = configuration_frame(0, b"\xFF\x00Active preset " + bytes(34))
    return (*V0104_RESPONSES, preset_flags_response(flags), *replies, active)


def v0104_preset_requests():
    return (*REQUESTS, PRESET_FLAGS_REQUEST, *(preset_request(index) for index in range(20)), block_request(0))


def preset_write_request(command, slot):
    return with_checksum(bytes.fromhex("10 02 00 01 02") + bytes([command, slot, 0x10, 0x03]))


def preset_rename_request(name):
    return with_checksum(bytes.fromhex("10 02 00 01 0F 26") + name + b"\x10\x03")


def preset_details_ack(slot, name):
    return with_checksum(bytes.fromhex("10 02 01 00 10 01") + bytes([slot]) + name + b"\x10\x03")


def active_slot_response(slot):
    return with_checksum(bytes.fromhex("10 02 01 00 02 14") + bytes([slot]) + b"\x10\x03")


def name_write_request(channel, name):
    return with_checksum(bytes.fromhex("10 02 00 01 0A 3D") + bytes([channel]) + name + b"\x10\x03")


def block_changed(index, offset, value):
    return block_fields(index, (offset, bytes([value])))


def block_fields(index, *fields):
    frame = bytearray(BLOCKS[index][:-1])
    for offset, value in fields:
        start = 7 + offset
        frame[start:start + len(value)] = value
    return with_checksum(frame)


def fir_import_name_response(name):
    return block_fields(0x1D, (10, name.encode("ascii").ljust(8, b" ")))


def fir_out8_metadata(name, *, fir_type=4, tap_count=512):
    padded_name = name.encode("ascii").ljust(8, b" ")
    return (
        block_fields(0x1B, (2, bytes([fir_type])), (8, struct.pack("<H", tap_count))),
        block_fields(0x1E, (48, padded_name[:2])),
        block_fields(0x1F, (0, padded_name[2:])),
    )


class InfoTest(unittest.TestCase):
    def exchange(self, responses, fragment=False, options=(), requests=REQUESTS, timeout=8,
                 input_text=None, shutdown_reply=True):
        with socket.socket() as server:
            server.bind((BIND, 0))
            server.listen(1)
            server.settimeout(6)
            error = []

            def reply():
                try:
                    with server.accept()[0] as client:
                        client.settimeout(5)
                        with client.makefile("rb") as stream:
                            for request, response in zip(requests, responses):
                                received = stream.read(len(request))
                                if received != request:
                                    raise ValueError(f"Request bytes: {received.hex(' ')}")
                                if isinstance(response, tuple):
                                    delay, response = response
                                    time.sleep(delay)
                                if fragment:
                                    client.sendall(response[:4])
                                    time.sleep(0.02)
                                    client.sendall(response[4:])
                                else:
                                    client.sendall(response)
                            if shutdown_reply:
                                client.shutdown(socket.SHUT_WR)
                            if stream.read(1):
                                raise ValueError("Unexpected additional DSP command")
                except OSError as exc:
                    error.append(exc)
                except ValueError as exc:
                    error.append(exc)

            port = str(server.getsockname()[1])
            thread = threading.Thread(target=reply, daemon=True)
            thread.start()
            result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                    capture_output=True, timeout=timeout, input=input_text)
            thread.join(timeout=7)
            self.assertFalse(thread.is_alive(), "Test connection did not close")
            self.assertFalse(error, f"{error}: {result.stderr}")
            server.setblocking(False)
            with self.assertRaises(BlockingIOError):
                server.accept()
            return result

    def test_capabilities_reports_the_supported_write_channels_without_an_address(self):
        result = subprocess.run(RUNNER + ["--capabilities"], text=True,
                                capture_output=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stderr)

        outputs = ["Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"]
        channels = ["InA", "InB", "InC", "InD", *outputs]
        self.assertEqual(json.loads(result.stdout), {
            "firmware": "FIR408 V0113P",
            "preset_write": True,
            "fir_import_channels": ["InA", "InB", "Out8"],
            "write_channels": {
                "--set-gain": channels,
                "--set-mute": channels,
                "--set-delay": channels,
                "--set-phase": channels,
                "--set-name": channels,
                "--set-route": outputs,
                "--set-matrix-gain": outputs,
                "--set-gate": ["InA", "InB", "InC", "InD"],
                "--set-input-compressor": channels[:4],
                "--set-limiter": outputs,
                "--set-peq": channels,
                "--set-crossover": outputs,
                "--set-fir-generator": ["Out1", "Out2", "Out8"],
                "--set-fir-mode": outputs,
            },
        })

    def test_capabilities_rejects_extra_arguments_before_connecting(self):
        with socket.socket() as server:
            server.bind((BIND, 0))
            server.listen(1)
            server.setblocking(False)
            port = str(server.getsockname()[1])
            for arguments in (
                ("--capabilities", BIND, port),
                ("--capabilities", "--capabilities"),
                ("--capabilities", "--meters", BIND, port),
                ("--meters", "--capabilities", BIND, port),
            ):
                with self.subTest(arguments=arguments):
                    result = subprocess.run(RUNNER + list(arguments), text=True,
                                            capture_output=True, timeout=8)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertEqual(result.stdout, "")
                    with self.assertRaises(BlockingIOError):
                        server.accept()

    def test_identifies_device_when_tcp_splits_a_frame(self):
        result = self.exchange(RESPONSES, fragment=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "DSP: FIR408 V0113P")

    def test_end_marker_inside_payload_is_not_a_frame_boundary(self):
        system = bytes.fromhex("10 02 01 00 08 2C 00 27 0F 00 10 03 00 10 03 1F")
        result = self.exchange(RESPONSES[:2] + (system,))
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_bad_checksum_never_produces_a_device_identity(self):
        result = self.exchange((RESPONSES[0], RESPONSES[1][:-1] + b"\x00"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("checksum", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_truncated_frame_is_rejected(self):
        result = self.exchange((RESPONSES[0], RESPONSES[1][:-3]))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_unexpected_response_is_rejected(self):
        result = self.exchange(RESPONSES[:2] + (RESPONSES[1],))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_address_announcement_can_precede_the_handshake_reply(self):
        announcement = bytes.fromhex("10 02 01 00 05 B8 C0 A8 00 A6 10 03 73")
        result = self.exchange((announcement + RESPONSES[0], *RESPONSES[1:]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "DSP: FIR408 V0113P")

    def test_duplicate_handshake_reply_does_not_hide_the_device_reply(self):
        result = self.exchange((RESPONSES[0], RESPONSES[0] + RESPONSES[1], RESPONSES[2]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "DSP: FIR408 V0113P")

    def test_waits_for_the_requested_reply_when_another_valid_frame_arrives(self):
        result = self.exchange((RESPONSES[2] + RESPONSES[0], *RESPONSES[1:]))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "DSP: FIR408 V0113P")

    def test_meter_reads_the_twelve_channels_and_the_output_limiter_bits(self):
        result = self.exchange(RESPONSES + (METER_RESPONSE,), options=["--meters"],
                               requests=REQUESTS + (METER_REQUEST,))
        self.assertEqual(result.returncode, 0, result.stderr)
        meters = result.stdout.splitlines()[1:]
        self.assertEqual(len(meters), 12)
        self.assertEqual(meters[0].split(), ["InA", "0.05", "dB"])
        self.assertEqual(meters[1].split(), ["InB", "-60.00", "dB"])
        self.assertEqual(meters[4].split(), ["Out1", "-6.09", "dB", "Limiter", "active"])
        self.assertEqual(meters[5].split(), ["Out2", "-60.00", "dB"])
        self.assertEqual(meters[-1].split(), ["Out8", "11.96", "dB", "Limiter", "active"])

    def test_v0104_meters_use_the_editor_float_scale(self):
        result = self.exchange((*V0104_RESPONSES, V0104_METER_RESPONSE, V0104_BLOCKS[27]), options=("--meters",),
                               requests=(*REQUESTS, METER_REQUEST, block_request(27)))
        self.assertEqual(result.returncode, 0, result.stderr)
        name, *channels = result.stdout.splitlines()
        self.assertEqual(name, "DSP: DSP408 V0104")
        self.assertEqual(len(channels), 12)
        for channel, expected in (
            (0, ["InA", "-31.88", "dB"]),
            (1, ["InB", "-140.00", "dB"]),
            (2, ["InC", "unavailable"]),
            (3, ["InD", "unavailable"]),
            (4, ["Out1", "0.00", "dB"]),
            (11, ["Out8", "-140.00", "dB", "LIMIT", "active"]),
        ):
            with self.subTest(channel=expected[0]):
                self.assertEqual(channels[channel].split(), expected)

    def test_v0104_meters_json_match_the_editor_and_keep_unknown_fields_null(self):
        result = self.exchange((*V0104_RESPONSES, V0104_METER_RESPONSE, V0104_BLOCKS[27]), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST, block_request(27)))
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["firmware"], "DSP408 V0104")
        channels = data["channels"]
        self.assertEqual(len(channels), 12)
        self.assertEqual([row["level_db"] for row in channels],
                         [-31.88, -140.0, None, None, 0.0] + [-140.0] * 7)
        self.assertEqual([row["clip"] for row in channels], [False, False, None, None] + [False] * 8)
        self.assertEqual([row["limiter_active"] for row in channels], [None] * 4 + [False] * 7 + [True])

    def test_classic_clip_distinguishes_adjacent_slots_for_every_physical_channel(self):
        slots = bytes.fromhex(
            "35 3F 3A 35 3F 3B 35 3F 3C 00 FF 00 "
            "B4 3F CD B4 3F CE B4 3F CF 00 BF 00 80 7F 00 00 00 00 B4 3F CD B4 3F CF"
        )
        reply = with_checksum(V0104_METER_RESPONSE[:6] + slots + b"\x00\x00\x10\x03")
        expected = [False, None, True, None, False, None, True, None, None, False, False, True]
        labels = {False: "off", True: "on", None: "unknown"}
        for model, inputs, outputs in (("DSP204", 2, 4), ("DSP206", 2, 6), ("DSP408", 4, 8)):
            for release in ("V0104", "V0104P"):
                name = f"{model} {release}"
                with self.subTest(firmware=name):
                    responses = (*compact_v0104_handshake(name), reply)
                    requests = (*REQUESTS, METER_REQUEST)
                    result = self.exchange(responses, options=("--meters-json",), requests=requests)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    rows = json.loads(result.stdout)["channels"]
                    self.assertEqual([row["clip"] for row in rows], expected[:inputs] + expected[4:4 + outputs])
                    self.assertEqual([row["editor_level_db"] for row in rows], [row["level_db"] for row in rows])
                    self.assertEqual([row["level_db"] for row in rows[:2]], [-3.0, -3.0])

                    result = self.exchange(responses, options=("--clip",), requests=requests)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.splitlines(),
                                     [f"DSP: {name}"] + [f"{row['id']} CLIP {labels[row['clip']]}" for row in rows])

                    result = self.exchange(responses, options=("--meters",), requests=requests)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    heading, *readings = result.stdout.splitlines()
                    self.assertEqual(heading, f"DSP: {name}")
                    self.assertEqual([line.split()[0] for line in readings], [row["id"] for row in rows])

    def test_classic_limit_follows_both_configuration_gates_on_physical_outputs(self):
        for model, last_output, blocks, ratio_at, threshold_at, last_ratio_at, last_threshold_at in (
            ("DSP204", 4, (7, 9, 11, 13), 20, 36, 20, 36),
            ("DSP206", 6, (7, 9, 11, 17), 20, 36, 20, 36),
            ("DSP408", 8, (13, 15, 17, 27), 4, 24, 32, 48),
        ):
            for release in ("V0104", "V0104P"):
                name = f"{model} {release}"
                with self.subTest(firmware=name):
                    last = 1 << (last_output - 1)
                    reply = with_checksum(V0104_METER_RESPONSE[:42] + bytes((0x85 | last, 0x86 | last)) +
                                          V0104_METER_RESPONSE[44:-1])
                    first_config = bytearray(50)
                    struct.pack_into("<H", first_config, ratio_at, 0x0100)
                    second_config = bytearray(50)
                    struct.pack_into("<H", second_config, threshold_at, 220)
                    last_config = bytearray(50)
                    struct.pack_into("<H", last_config, last_ratio_at, 1)
                    struct.pack_into("<H", last_config, last_threshold_at, 476)
                    replies = [configuration_frame(block, data) for block, data in
                               zip(blocks, (first_config, second_config, bytes(50), last_config), strict=True)]
                    result = self.exchange((*compact_v0104_handshake(name), reply, *replies),
                                           options=("--meters-json",),
                                           requests=(*REQUESTS, METER_REQUEST, *(block_request(block) for block in blocks)))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    rows = {row["id"]: row for row in json.loads(result.stdout)["channels"]}
                    self.assertEqual(rows["Out1"]["level_db"], 0.0)
                    self.assertNotIn("output_dynamics", rows["InA"])
                    for out, raw_limiter, compressor, comp_led, lim_led, overview in (
                        (1, False, True, True, False, True),
                        (2, True, False, False, False, False),
                        (3, True, True, False, True, True),
                        (last_output, True, True, True, True, True),
                    ):
                        row = rows[f"Out{out}"]
                        self.assertIs(row["limiter_active"], raw_limiter)
                        self.assertEqual(row["output_dynamics"], {
                            "compressor_active": compressor, "compressor_indicator": comp_led,
                            "limiter_indicator": lim_led, "overview_indicator": overview,
                        })

    def test_classic_meter_survives_missing_configuration_readback(self):
        reply = with_checksum(V0104_METER_RESPONSE[:42] + b"\x80\x01" + V0104_METER_RESPONSE[44:-1])
        result = self.exchange((*V0104_RESPONSES, reply, bytes()),
                               options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST, block_request(13)))
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = {row["id"]: row for row in json.loads(result.stdout)["channels"]}
        self.assertEqual(rows["Out1"]["level_db"], 0.0)
        self.assertIs(rows["Out1"]["clip"], False)
        self.assertIs(rows["Out1"]["limiter_active"], True)
        self.assertEqual(rows["Out1"]["output_dynamics"], {
            "compressor_active": False, "compressor_indicator": False,
            "limiter_indicator": None, "overview_indicator": None,
        })
        self.assertEqual(rows["Out8"]["output_dynamics"], {
            "compressor_active": True, "compressor_indicator": None,
            "limiter_indicator": False, "overview_indicator": None,
        })

    def test_v0104p_ignores_a_short_optional_configuration_block(self):
        reply = with_checksum(V0104_METER_RESPONSE[:42] + b"\x00\x08" + V0104_METER_RESPONSE[44:-1])
        result = self.exchange((*compact_v0104_handshake("DSP204 V0104P"), reply, v0104_block_response(13, 49)),
                               options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST, block_request(13)))
        self.assertEqual(result.returncode, 0, result.stderr)
        readings = json.loads(result.stdout)["channels"]
        self.assertEqual(readings[0]["editor_level_db"], -31.88)
        self.assertIs(readings[-1]["limiter_active"], True)
        self.assertIsNone(readings[-1]["output_dynamics"]["overview_indicator"])

    def test_meters_reject_unsupported_firmware_before_requesting_a_sample(self):
        for name in ("DSP204 V0104PX", "DSP206 V0104Q", "DSP408 V0103P", "FIR408 V0114P", "FIR408 V0115"):
            for option in ("--meters", "--meters-json", "--clip"):
                with self.subTest(firmware=name, option=option):
                    result = self.exchange(compact_v0104_handshake(name), options=(option,), shutdown_reply=False)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")

    def test_mini_identification_does_not_enable_ethernet_reads(self):
        for name in ("4x4MINI V010", "4x4MINIPRO V010"):
            for option in ("--meters", "--meters-json", "--clip", "--dump", "--channels", "--test-tone-json",
                           "--presets-json", "--active-preset-slot", "--mini-links-json", "--status",
                           "--channel-status"):
                with self.subTest(firmware=name, option=option):
                    result = self.exchange(compact_v0104_handshake(name), options=(option,), shutdown_reply=False)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")

    def test_v0104p_rejects_configuration_operations_outside_its_supported_scope(self):
        for name in ("DSP204 V0104P", "DSP206 V0104P", "DSP408 V0104P"):
            unsupported = (("--presets",), ("--set-phase", "Out1", "normal"))
            if name == "DSP408 V0104P":
                unsupported += (("--dump",), ("--status",), ("--channel-status",), ("--input-compressors",),
                                ("--set-gain", "Out1", "-14"), OUT2_HP_OPTIONS, OUT6_LIMITER_OPTIONS,
                                IND_GATE_OPTIONS, IND_COMPRESSOR_OPTIONS,
                                ("--set-output-compressor", "Out1", "-14", "9", "80", "120", "6"))
            for options in unsupported:
                with self.subTest(firmware=name, options=options):
                    result = self.exchange(compact_v0104_handshake(name), options=options, shutdown_reply=False)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")

    def test_v0104p_settings_require_the_exact_firmware_identity(self):
        for identity in ("dsp408 V0104P", "DSP408 V0104PX", "FIR408 V0104P"):
            for operation in V0104P_SETTINGS_INDICES:
                with self.subTest(identity=identity, operation=operation):
                    result = self.exchange(compact_v0104_handshake(identity), options=(f"--{operation}-json",))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")

    def test_v0104p_settings_reject_truncation_before_printing_any_rows(self):
        for operation, index, size, channel in (("crossovers", 14, 3, "Out2"), ("gates", 9, 1, "InD"),
                                                ("output-compressors", 27, 40, "Out8"), ("limiters", 27, 48, "Out8")):
            with self.subTest(operation=operation):
                exchange = v0104p_settings_exchanges(operation)
                last = next(i for i, (request, _) in enumerate(exchange) if request == block_request(index))
                exchange = exchange[:last + 1]
                exchange[last] = (block_request(index), v0104_block_response(index, size))
                requests, responses = zip(*exchange, strict=True)
                result = self.exchange(responses, options=(f"--{operation}-json",), requests=requests)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertIn(f"{channel} ", result.stderr)
                self.assertIn("unexpected block reply length", result.stderr)

    def test_v0104p_reads_crossover_gate_compressor_and_limiter_settings(self):
        by_operation = {}
        for operation in V0104P_SETTINGS_INDICES:
            with self.subTest(operation=operation):
                requests, responses = zip(*v0104p_settings_exchanges(operation), strict=True)
                result = self.exchange(responses, options=(f"--{operation}-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                payload = json.loads(result.stdout)
                self.assertEqual(payload["firmware"], "DSP408 V0104P")
                by_operation[operation] = payload
        inputs, outputs = ["InA", "InB", "InC", "InD"], [f"Out{i}" for i in range(1, 9)]
        for operation, payload in by_operation.items():
            for group, ids in (("inputs", inputs), ("outputs", outputs)):
                if group in payload:
                    self.assertEqual([row["channel"] for row in payload[group]], ids)
            if operation == "crossovers":
                self.assertEqual(payload["inputs"][0]["hp"], {"frequency_hz": 19.69, "mode": "bypass"})
                self.assertEqual(payload["outputs"][1]["hp"], {"frequency_hz": 1000.0, "mode": "lr24"})
                self.assertEqual(payload["outputs"][1]["lp"]["mode"], "bw30")
            elif operation == "gates":
                self.assertEqual(payload["inputs"][-1], {"channel": "InD", "threshold_db": -85.0,
                                                        "attack_ms": 294, "release_ms": 204, "hold_ms": 484})
            elif operation == "output-compressors":
                self.assertEqual(payload["outputs"][-1], {"channel": "Out8", "threshold_db": 13.0, "ratio": 16,
                                                         "attack_ms": 349, "release_ms": 658, "knee_db": 265})
            else:
                self.assertEqual(payload["outputs"][-1], {"channel": "Out8", "threshold_db": 20.0, "ratio": 15,
                                                         "attack_ms": 517, "release_ms": 1818, "knee_db": 297})

    def test_v0115p_meters_use_native_scale_and_isolate_the_ambiguous_clip_slot(self):
        result = self.exchange((*V0115P_RESPONSES, V0115P_METERS), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["firmware"], "FIR408 V0115P")
        channels = data["channels"]
        self.assertEqual([row["clip"] for row in channels],
                         [False, None, True, False, False, None, True, False, False, False, None, None])
        self.assertEqual([row["level_db"] for row in channels],
                         [-3.0, -3.0, -3.0, -140.0, 3.0, 3.0, 3.0, 0.0, -6.02, -140.0, None, None])
        self.assertEqual([row["editor_level_db"] for row in channels],
                         [row["level_db"] for row in channels])
        self.assertEqual([row["limiter_active"] for row in channels],
                         [None] * 4 + [True] + [False] * 6 + [True])
        for option, line in (("--meters", "DSP: FIR408 V0115P\n"),
                             ("--clip", "DSP: FIR408 V0115P\nInA CLIP off\nInB CLIP unknown\n")):
            result = self.exchange((*V0115P_RESPONSES, V0115P_METERS), options=(option,),
                                   requests=(*REQUESTS, METER_REQUEST))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(result.stdout.startswith(line))

    def test_v0115p_meter_profile_does_not_enable_configuration_operations(self):
        for options in (("--status",), ("--dump",), ("--set-gain", "Out8", "-14")):
            with self.subTest(options=options):
                result = self.exchange(V0115P_RESPONSES, options=options, shutdown_reply=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("FIR408 V0113P", result.stderr)

    def test_v0113p_exposes_editor_level_for_captured_idle_and_clip_without_changing_level_db(self):
        # The paired V0113P camera and legacy LAN meter run returned these slots.
        slots = bytes.fromhex("A5 36 8C 35 3F B1 00 FF 00 80 7F 00")
        reply = with_checksum(METER_RESPONSE[:6] + slots + METER_RESPONSE[18:-1])
        result = self.exchange((*RESPONSES, reply), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        inputs = json.loads(result.stdout)["channels"][:4]
        self.assertEqual([row["level_db"] for row in inputs], [-60.0, 37.01, -60.0, None])
        self.assertEqual([row["editor_level_db"] for row in inputs], [-106.14, -2.98, -140.0, None])

    def test_compact_v0104_meters_omit_nonexistent_wire_slots(self):
        for name, outputs in (("DSP204 V0104", 4), ("DSP206 V0104", 6)):
            with self.subTest(firmware=name):
                frame = bytearray(V0104_METER_RESPONSE[:-1])
                frame[43] = (1 << (outputs - 1)) | 0x80
                reply = with_checksum(frame)
                block = 13 if outputs == 4 else 17
                responses = (*compact_v0104_handshake(name), reply, v0104_block_response(block, 50))
                requests = (*REQUESTS, METER_REQUEST, block_request(block))
                result = self.exchange(responses, options=("--meters-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                data = json.loads(result.stdout)
                self.assertEqual(data["firmware"], name)
                channels = data["channels"]
                self.assertEqual([row["id"] for row in channels],
                                 ["InA", "InB"] + [f"Out{index}" for index in range(1, outputs + 1)])
                self.assertEqual([row["level_db"] for row in channels[:3]], [-31.88, -140.00, 0.0])
                self.assertEqual([row["limiter_active"] for row in channels], [None] * 2 + [False] * (outputs - 1) + [True])
                self.assertTrue(all(row["clip"] is False for row in channels))

                report = self.exchange(responses, options=("--meters",), requests=requests)
                self.assertEqual(report.returncode, 0, report.stderr)
                heading, *lines = report.stdout.splitlines()
                self.assertEqual(heading, f"DSP: {name}")
                self.assertEqual([line.split()[0] for line in lines], [row["id"] for row in channels])
                self.assertEqual(lines[0].split(), ["InA", "-31.88", "dB"])
                self.assertEqual(lines[-1].split()[-2:], ["LIMIT", "active"])

    def test_fir408_meter_silence_marker_clears_clip_and_preserves_limiter(self):
        frame = bytearray(METER_RESPONSE[:-1])
        frame[6:9] = bytes.fromhex("26 FF 91")  # InA
        frame[9:12] = bytes.fromhex("26 3C FF")  # InB, ordinary fraction byte
        frame[18:21] = bytes.fromhex("A4 FF 76")  # Out1, with limiter flag still set
        result = self.exchange((*RESPONSES, with_checksum(frame)), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        meters = json.loads(result.stdout)["channels"]
        for index, expected in (
            (0, {"id": "InA", "level_db": -60.0, "editor_level_db": -140.0, "limiter_active": None, "clip": False}),
            (1, {"id": "InB", "level_db": 0.07, "editor_level_db": -39.83, "limiter_active": None, "clip": False}),
            (4, {"id": "Out1", "level_db": -60.0, "editor_level_db": -140.0, "limiter_active": True, "clip": False}),
            (11, {"id": "Out8", "level_db": 11.96, "editor_level_db": -28.01, "limiter_active": True, "clip": False}),
        ):
            with self.subTest(channel=expected["id"]):
                self.assertEqual(meters[index], expected)

    def test_fir408_output_clip_uses_all_three_slot_bytes_and_preserves_unknowns(self):
        # Off and on rows come from the 2026-11-28 camera captures.
        for boundary, slots, mask, expected in (
            ("last off", "AF 3F E8 " * 6 + "B0 3F 4E B0 3F 54", 0x81, False),
            ("just above last off", "AF 3F E9 " * 6 + "B0 3F 4F B0 3F 55", 0x81, None),
            ("just below first on", "BB 3F 93 " * 6 + "BC 3F 66 BC 3F 91", 0, None),
            ("first on", "BB 3F 94 " * 6 + "BC 3F 67 BC 3F 92", 0, True),
        ):
            with self.subTest(boundary=boundary):
                meter = fir_meter_response(slots, mask)
                result = self.exchange((*RESPONSES, meter), options=("--meters-json",),
                                       requests=(*REQUESTS, METER_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)
                outputs = json.loads(result.stdout)["channels"][4:]
                self.assertEqual([output["id"] for output in outputs], [f"Out{i}" for i in range(1, 9)])
                self.assertEqual([output["clip"] for output in outputs], [expected] * 8)
                self.assertEqual([output["limiter_active"] for output in outputs],
                                 [bool(mask & (1 << index)) for index in range(8)])

    def test_fir408_output_clip_distinguishes_silence_from_invalid_amplitudes(self):
        meter = fir_meter_response(""
                                  "00 00 00 "  # Zero amplitude
                                  "BC FF 92 "  # FIR408 silence marker
                                  "80 7F 00 "  # Positive infinity
                                  "C0 7F 01 "  # NaN
                                  "BC BF 92 "  # Negative amplitude
                                  "80 3F 00 "  # Finite amplitude below all off bounds
                                  "00 40 00 "  # Finite amplitude above all on bounds
                                  "00 00 00", 0xFF)
        result = self.exchange((*RESPONSES, meter), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        outputs = json.loads(result.stdout)["channels"][4:]
        self.assertEqual([output["clip"] for output in outputs], [False, False, None, None, None, False, True, False])
        self.assertTrue(all(output["limiter_active"] is True for output in outputs))

    def test_invalid_fir408_meter_amplitudes_leave_levels_and_clip_unknown(self):
        frame = bytearray(METER_RESPONSE[:-1])
        frame[6:9] = bytes.fromhex("80 7F 00")  # InA: positive infinity
        frame[9:12] = bytes.fromhex("BC BF 92")  # InB: negative amplitude
        frame[12:15] = bytes.fromhex("C0 7F 01")  # InC: NaN
        frame[18:21] = bytes.fromhex("BC BF 92")  # Out1: LIMIT bit is still valid
        meter = with_checksum(frame)
        result = self.exchange((*RESPONSES, meter), options=("--meters-json",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        channels = json.loads(result.stdout)["channels"]
        for index in (0, 1, 2, 4):
            self.assertIsNone(channels[index]["level_db"])
            self.assertIsNone(channels[index]["editor_level_db"])
            self.assertIsNone(channels[index]["clip"])
        self.assertIsNone(channels[0]["limiter_active"])
        self.assertIs(channels[4]["limiter_active"], True)
        self.assertIsInstance(channels[11]["level_db"], float)
        self.assertIs(channels[11]["limiter_active"], True)

        result = self.exchange((*RESPONSES, meter), options=("--clip",),
                               requests=(*REQUESTS, METER_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "DSP: FIR408 V0113P\nInA CLIP unknown\nInB CLIP unknown\n")

    def test_short_meter_response_does_not_display_levels(self):
        short = bytes.fromhex("10 02 01 00 01 40 10 03 41")
        result = self.exchange(RESPONSES + (short,), options=["--meters"],
                               requests=REQUESTS + (METER_REQUEST,))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_fir408_input_clip_uses_each_channels_measured_bounds(self):
        off = (0x3F34F100, 0x3F34F100, 0x3F343100, 0x3F343100)
        on = (0x3F35A000, 0x3F364300, 0x3F35A000, 0x3F35A000)
        for label, words, expected in (
            ("last confirmed off", off, False),
            ("above confirmed off", [word + 0x100 for word in off], None),
            ("below confirmed on", [word - 0x100 for word in on], None),
            ("first confirmed on", on, True),
            ("silence", [0xFF260000] * 4, False),
        ):
            with self.subTest(label=label):
                slots = b"".join(bytes((word >> 16 & 0xff, word >> 24, word >> 8 & 0xff)) for word in words)
                meter = with_checksum(METER_RESPONSE[:6] + slots + METER_RESPONSE[18:-1])
                result = self.exchange((*RESPONSES, meter), options=("--meters-json",),
                                       requests=(*REQUESTS, METER_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)
                inputs = json.loads(result.stdout)["channels"][:4]
                self.assertEqual([reading["clip"] for reading in inputs], [expected] * 4)
                self.assertTrue(all(reading["limiter_active"] is None for reading in inputs))
                self.assertTrue(all(isinstance(reading["level_db"], float) for reading in inputs))

    def test_clip_reads_ina_and_inb_without_guessing_at_the_transition(self):
        below = bytes.fromhex("34 3F F1")
        ina_on = bytes.fromhex("35 3F A0")
        inb_on = bytes.fromhex("36 3F 43")
        for ina, inb, flags, expected in (
            (below, inb_on, b"\xFF" * 6, "InA CLIP off\nInB CLIP on\n"),
            (ina_on, below, b"\x00" * 6, "InA CLIP on\nInB CLIP off\n"),
            (ina_on, ina_on, b"\x00" * 6, "InA CLIP on\nInB CLIP unknown\n"),
        ):
            with self.subTest(ina=ina.hex(), inb=inb.hex()):
                # Drive the other ten slots past the threshold as well.
                slots = ina + inb + bytes.fromhex("00 40 00") * 10
                meter = with_checksum(METER_RESPONSE[:6] + slots + flags + METER_RESPONSE[-3:-1])
                result = self.exchange((*RESPONSES, meter), options=("--clip",),
                                       requests=(*REQUESTS, METER_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, "DSP: FIR408 V0113P\n" + expected)

    def test_clip_rejects_other_firmware_before_requesting_meters(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=("--clip",))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_clip_rejects_malformed_meter_frames_without_output(self):
        short = bytes.fromhex("10 02 01 00 01 40 10 03 41")
        bad_checksum = METER_RESPONSE[:-1] + bytes([METER_RESPONSE[-1] ^ 1])
        for fault, frame in (("short body", short), ("bad checksum", bad_checksum)):
            with self.subTest(fault=fault):
                result = self.exchange((*RESPONSES, frame), options=("--clip",),
                                       requests=(*REQUESTS, METER_REQUEST))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_status_reads_configuration_and_meters_in_one_read_only_session(self):
        changed = {
            0x00: block_fields(0x00, (2, b'Mix "\\ A\x7f \x00   '), (16, b'A"\\\x1fB \x00 ')),
            0x02: block_fields(0x02, (48, b"\x01\x00")),
            0x03: block_fields(0x03, (0, b"\x00\xff")),
            0x0D: block_fields(0x0D, (22, b"\x01\x00")),
            0x1C: block_fields(0x1C, (32, b"\x0a"), (34, b"\x08")),
        }
        blocks = BLOCKS | changed
        result = self.exchange(
            (*RESPONSES, *(blocks[index] for index in STATUS_BLOCK_INDICES), METER_RESPONSE),
            options=("--status",),
            requests=(*REQUESTS, *(block_request(index) for index in STATUS_BLOCK_INDICES),
                      METER_REQUEST),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        status = json.loads(result.stdout, parse_float=Decimal)
        self.assertEqual(set(status), {"firmware", "preset_name", "channels"})
        self.assertEqual(status["firmware"], "FIR408 V0113P")
        self.assertEqual(status["preset_name"], 'Mix "\\ A?')
        rows = status["channels"]
        expected = (
            ("InA", 'A"\\?B', "-16.0", "680.000000", "inverted", False, "0.05", None),
            ("InB", "Test B", "-16.0", "0.000000", "normal", True, "-60.00", None),
            ("InC", "Test C", "-13.5", "0.000000", "normal", False, "-60.00", None),
            ("InD", "Test D", "-13.5", "0.000000", "normal", True, "-60.00", None),
            ("Out1", "Test 1", "-1.0", "0.010417", "normal", False, "-6.09", True),
            ("Out2", "Test 2", "-6.0", "0.000000", "normal", False, "-60.00", False),
            ("Out3", "Test 3", "-6.0", "0.000000", "normal", False, "-60.00", False),
            ("Out4", "Test 4", "-6.0", "0.000000", "normal", True, "-60.00", False),
            ("Out5", "Test 5", "-14.0", "0.000000", "normal", False, "-60.00", False),
            ("Out6", "Test 6", "-14.0", "0.000000", "normal", False, "-60.00", False),
            ("Out7", "Test 7", "-14.0", "0.000000", "normal", False, "-60.00", False),
            ("Out8", "Test 8", "-14.0", "0.000000", "normal", False, "11.96", True),
        )
        self.assertIsInstance(rows, list)
        self.assertEqual([row["id"] for row in rows], [row[0] for row in expected])
        for row, (channel, name, gain, delay, phase, muted, level, limiter) in zip(rows, expected):
            with self.subTest(channel=channel):
                self.assertEqual(set(row), {"id", "name", "gain_db", "delay_ms", "phase", "muted",
                                            "level_db", "editor_level_db", "limiter_active", "clip"})
                self.assertEqual(row["name"], name)
                self.assertEqual(row["phase"], phase)
                self.assertIs(row["muted"], muted)
                self.assertIs(row["limiter_active"], limiter)
                self.assertIs(row["clip"], False)
                for field, value in (("gain_db", gain), ("delay_ms", delay), ("level_db", level)):
                    self.assertIsInstance(row[field], Decimal, field)
                    self.assertEqual(str(row[field]), value, field)

    def test_compact_channel_status_and_text_read_only_physical_channels(self):
        for count, name in ((4, "DSP204 V0104"), (4, "DSP204 V0104P"),
                            (6, "DSP206 V0104"), (6, "DSP206 V0104P")):
            data = compact_scalar_data(count)
            for option in ("--channel-status", "--status", "--channels"):
                with self.subTest(firmware=name, option=option):
                    indices = compact_status_indices(count, option != "--channels")
                    requests = (*REQUESTS, *map(block_request, indices))
                    responses = (*compact_v0104_handshake(name), *compact_crossover_frames(data, indices))
                    if option == "--status":
                        requests += (METER_REQUEST,)
                        responses += (V0104_METER_RESPONSE,)
                    result = self.exchange(responses, options=(option,), requests=requests)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    ids = ["InA", "InB", *(f"Out{i}" for i in range(1, count + 1))]
                    if option == "--channels":
                        self.assertEqual([line.split()[0] for line in result.stdout.splitlines()[1:]], ids)
                        continue
                    reply = json.loads(result.stdout)
                    self.assertEqual(reply["preset_name"], "Compact Preset")
                    self.assertEqual([row["id"] for row in reply["channels"]], ids)
                    for index, row in enumerate(reply["channels"]):
                        self.assertEqual(row["name"], f"Ch{index + 1}")
                        self.assertAlmostEqual(row["gain_db"], index / 10)
                        self.assertAlmostEqual(row["delay_ms"], index + 1 / 96, places=5)
                        self.assertEqual(row["phase"], "inverted" if index % 2 else "normal")
                        mask, bit = (0xA582, index) if index < 2 else (0x5A92, index - 2)
                        self.assertEqual(row["muted"], bool(mask & (1 << bit)))
                        self.assertEqual("level_db" in row, option == "--status")

    def test_v0104_status_reads_channel_settings_and_optional_meters(self):
        blocks = v0104_status_blocks()
        # Out1's compressor settings are already in the status block set.
        # Out8's limiter needs an additional block after the meter reply.
        meter = with_checksum(V0104_METER_RESPONSE[:42] + b"\x01\x80" + V0104_METER_RESPONSE[44:-1])
        for option, with_meters in (("--channel-status", False), ("--status", True)):
            with self.subTest(option=option):
                result = self.exchange(
                    (*V0104_RESPONSES, *(blocks[index] for index in V0104_STATUS_BLOCK_INDICES),
                     *((meter, blocks[27]) if with_meters else ())),
                    options=(option,),
                    requests=(*REQUESTS, *(block_request(index) for index in V0104_STATUS_BLOCK_INDICES),
                              *((METER_REQUEST, block_request(27)) if with_meters else ())),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                status = json.loads(result.stdout, parse_float=Decimal)
                self.assertEqual(status["firmware"], "DSP408 V0104")
                self.assertEqual(status["preset_name"], "Preset V0104")
                ids = ("InA", "InB", "InC", "InD", *(f"Out{i}" for i in range(1, 9)))
                self.assertEqual([row["id"] for row in status["channels"]], list(ids))
                for index, row in enumerate(status["channels"]):
                    self.assertEqual(row["name"], V0104_STATUS_LABELS[index])
                    self.assertEqual(row["gain_db"], Decimal(V0104_STATUS_GAINS[index]))
                    self.assertEqual(str(row["delay_ms"]), f"{index}.010417")
                    self.assertEqual(row["phase"], "inverted" if index % 2 else "normal")
                    self.assertIs(row["muted"], V0104_STATUS_MUTED[index])
                    self.assertEqual("level_db" in row, with_meters)
                    self.assertEqual("limiter_active" in row, with_meters)
                    self.assertEqual("clip" in row, with_meters)
                    self.assertEqual("output_dynamics" in row, with_meters and index >= 4)
                    if with_meters:
                        self.assertIs(row["clip"], None if index in (2, 3) else False)
                        self.assertEqual(row["editor_level_db"], row["level_db"])
                if with_meters:
                    self.assertEqual([row["level_db"] for row in status["channels"][:5]],
                                     [Decimal("-31.88"), Decimal("-140.00"), None, None, Decimal("0.00")])
                    self.assertIs(status["channels"][0]["limiter_active"], None)
                    self.assertIs(status["channels"][4]["output_dynamics"]["compressor_indicator"], True)
                    self.assertIs(status["channels"][-1]["limiter_active"], True)
                    self.assertIs(status["channels"][-1]["output_dynamics"]["overview_indicator"], True)

    def test_v0104_channels_reads_gain_delay_phase_and_mute(self):
        blocks = v0104_status_blocks()
        result = self.exchange(
            (*V0104_RESPONSES, *(blocks[index] for index in V0104_CHANNEL_BLOCK_INDICES)),
            options=("--channels",),
            requests=(*REQUESTS, *(block_request(index) for index in V0104_CHANNEL_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        header, *lines = result.stdout.splitlines()
        self.assertEqual(header, "DSP: DSP408 V0104")
        ids = ("InA", "InB", "InC", "InD", *(f"Out{i}" for i in range(1, 9)))
        self.assertEqual([" ".join(line.split()) for line in lines], [
            f"{channel} Gain {V0104_STATUS_GAINS[index]} dB Delay {index}.011 ms "
            f"Phase {'inverted' if index % 2 else 'normal'} Mute {'on' if V0104_STATUS_MUTED[index] else 'off'}"
            for index, channel in enumerate(ids)
        ])

    def test_v0104_status_rejects_an_invalid_final_block_without_printing_json(self):
        blocks = v0104_status_blocks()
        for fault, final in (("wrong length", v0104_block_response(0x1C, 50)),
                             ("invalid gain", configuration_frame(0x1C, b"\x91\x01" + blocks[-1][9:-3]))):
            with self.subTest(fault=fault):
                result = self.exchange(
                    (*V0104_RESPONSES, *(blocks[index] for index in V0104_STATUS_BLOCK_INDICES[:-1]), final),
                    options=("--status",),
                    requests=(*REQUESTS, *(block_request(index) for index in V0104_STATUS_BLOCK_INDICES)),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("DSP configuration block" if fault == "wrong length" else "Out8: invalid raw Gain value 401",
                              result.stderr)

    def test_status_rejects_other_firmware_before_reading_blocks(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=("--status",))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_status_rejects_invalid_configuration_without_partial_json(self):
        final = BLOCKS[0x1C]
        for fault, invalid in (
            ("bad checksum", final[:-1] + bytes([final[-1] ^ 1])),
            ("out-of-range phase", block_fields(0x1C, (26, b"\x02\x00"))),
        ):
            with self.subTest(fault=fault):
                result = self.exchange(
                    (*RESPONSES, *(BLOCKS[index] for index in STATUS_BLOCK_INDICES[:-1]), invalid),
                    options=("--status",),
                    requests=(*REQUESTS, *(block_request(index) for index in STATUS_BLOCK_INDICES)),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_status_rejects_short_meter_frame_without_partial_json(self):
        short = bytes.fromhex("10 02 01 00 01 40 10 03 41")
        result = self.exchange(
            (*RESPONSES, *(BLOCKS[index] for index in STATUS_BLOCK_INDICES), short),
            options=("--status",),
            requests=(*REQUESTS, *(block_request(index) for index in STATUS_BLOCK_INDICES),
                      METER_REQUEST),
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_invalid_port_is_rejected(self):
        result = subprocess.run(RUNNER + ["127.0.0.1", "65536"], text=True,
                                capture_output=True, timeout=4)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Port", result.stderr)

    def test_dump_preserves_handshake_and_all_32_frames_in_read_order(self):
        init = with_checksum(bytes.fromhex("10 02 01 00 02 10 7F 10 03"))
        system = with_checksum(bytes.fromhex("10 02 01 00 08 2C 00 27 0F 00 10 03 00 10 03"))
        handshake = (init, RESPONSES[1], system)
        blocks = [BLOCKS[index] for index in range(32)]
        replies = blocks.copy()
        replies[-1] = blocks[-2] + blocks[-1]
        result = self.exchange(
            (*handshake, *replies), options=("--dump",),
            requests=(*REQUESTS, *(block_request(index) for index in range(32))),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        dump = json.loads(result.stdout)
        self.assertIs(dump["ok"], True)
        for step, expected in zip(("init", "device", "system"), handshake):
            with self.subTest(step=step):
                frame = dump["handshake"][step]
                self.assertEqual(bytes.fromhex(frame["raw_hex"]), expected)
                self.assertEqual(bytes.fromhex(frame["payload_hex"]), expected[2:-3])
        self.assertEqual([frame["block"] for frame in dump["blocks"]],
                         [f"0x{index:02X}" for index in range(32)])
        for index, (frame, expected) in enumerate(zip(dump["blocks"], blocks)):
            with self.subTest(block=index):
                self.assertEqual(bytes.fromhex(frame["raw_hex"]), expected)
                self.assertEqual(bytes.fromhex(frame["payload_hex"]), expected[2:-3])

    def test_v0104_dump_preserves_all_29_frames_in_read_order(self):
        result = self.exchange(
            (*V0104_RESPONSES, *V0104_BLOCKS), options=("--dump",),
            requests=(*REQUESTS, *(block_request(index) for index in range(29))),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        dump = json.loads(result.stdout)
        self.assertIs(dump["ok"], True)
        for key, expected in zip(("init", "device", "system"), V0104_RESPONSES, strict=True):
            self.assertEqual(bytes.fromhex(dump["handshake"][key]["raw_hex"]), expected)
        self.assertEqual(dump["summary"], {"blocks_total": 29})
        self.assertEqual([block["len"] for block in dump["blocks"]], [55] * 28 + [53])
        for index, (block, expected) in enumerate(zip(dump["blocks"], V0104_BLOCKS, strict=True)):
            with self.subTest(block=index):
                self.assertEqual(block["read_block_index"], index)
                self.assertEqual(block["block"], f"0x{index:02X}")
                self.assertEqual(bytes.fromhex(block["raw_hex"]), expected)
                self.assertEqual(bytes.fromhex(block["payload_hex"]), expected[2:-3])

    def test_v0104_dump_rejects_wrong_block_lengths_without_partial_json(self):
        for index, size in ((0, 48), (0x1C, 6), (0x1C, 50)):
            with self.subTest(block=index, size=size):
                result = self.exchange(
                    (*V0104_RESPONSES, *V0104_BLOCKS[:index], v0104_block_response(index, size)),
                    options=("--dump",),
                    requests=(*REQUESTS, *(block_request(block) for block in range(index + 1))),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn(f"DSP block 0x{index:02X}: unexpected block reply length", result.stderr)

    def test_compact_test_tone_reads_the_addressed_short_block_for_each_identity(self):
        for profile in COMPACT_TONE_PROFILES:
            firmware, index, _, _ = profile
            with self.subTest(firmware=firmware):
                result = self.exchange((*compact_v0104_handshake(firmware), compact_tone_frame(profile, 3, 2)),
                                       options=("--test-tone-json",), requests=(*REQUESTS, block_request(index)))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), {
                    "firmware": firmware, "source": "sine", "source_raw": 3,
                    "sine_selector_raw": 2, "sine_frequency_hz": 31.5,
                })

    def test_dsp408_test_tone_reads_the_native_final_block(self):
        requests = (*REQUESTS, block_request(0x1C))
        for handshake, expected in ((V0104_RESPONSES, V0104_TONE_READING),
                                    (V0104P_TONE_HANDSHAKE, V0104P_TONE_READING)):
            with self.subTest(firmware=expected["firmware"]):
                replies = (*handshake, DSP408_TONE_BLOCK)
                result = self.exchange(replies, options=("--test-tone-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), expected)
                result = self.exchange(replies, options=("--test-tone",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("source sine (3), sine selector 17 (1000.0 Hz)", result.stdout)

    def test_v0104p_test_tone_reads_unknown_words_without_truncation(self):
        data = bytearray(DSP408_TONE_BLOCK[7:-3])
        struct.pack_into("<HH", data, 36, 259, 273)
        result = self.exchange((*V0104P_TONE_HANDSHAKE, configuration_frame(0x1C, data)),
                               options=("--test-tone-json",), requests=(*REQUESTS, block_request(0x1C)))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "firmware": "DSP408 V0104P", "source_raw": 259, "source": None,
            "sine_selector_raw": 273, "sine_frequency_hz": None,
        })

    def test_v0104p_test_tone_rejects_wrong_address_length_and_checksum(self):
        data = DSP408_TONE_BLOCK[7:-3]
        for reply in (configuration_frame(0x1B, data), configuration_frame(0x1C, data[:-1]),
                      configuration_frame(0x1C, data + bytes(2)),
                      DSP408_TONE_BLOCK[:-1] + bytes([DSP408_TONE_BLOCK[-1] ^ 1])):
            with self.subTest(reply=reply.hex()):
                result = self.exchange((*V0104P_TONE_HANDSHAKE, reply), options=("--test-tone-json",),
                                       requests=(*REQUESTS, block_request(0x1C)))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_v0104p_test_tone_remains_read_only_and_requires_exact_identity(self):
        for options in (("--set-test-tone-source-json", "analog"),
                        ("--set-test-tone-source-json", "pink"), ("--set-test-tone-sine-json", "17")):
            with self.subTest(options=options):
                result = self.exchange(V0104P_TONE_HANDSHAKE, options=options)
                self.assertEqual(result.returncode, 12, result.stderr)
                self.assertEqual(result.stdout, "")
        for firmware in ("DSP408 V0104X", "dsp408 V0104", "DSP408 V0104PX", "dsp408 V0104P", "FIR408 V0113P"):
            with self.subTest(firmware=firmware):
                result = self.exchange(compact_v0104_handshake(firmware), options=("--test-tone-json",))
                self.assertEqual(result.returncode, 12, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_v0104_test_tone_uses_a_fresh_selector_for_source_changes(self):
        read = block_request(0x1C)
        stale = dsp408_tone_frame(3, 2)
        setup = (*V0104_RESPONSES[:-1], V0104_RESPONSES[-1] + stale)
        for value, source, before, selector, frequency in (
            ("pink", 1, DSP408_TONE_BLOCK, 17, 1000),
            ("sine", 3, dsp408_tone_frame(2, 30), 30, 20000),
            ("analog", 0, dsp408_tone_frame(3, 273), 0, 20),
        ):
            with self.subTest(value=value):
                result = self.exchange(
                    (*setup, before, ACK, dsp408_tone_frame(source, selector)),
                    options=("--set-test-tone-source-json", value),
                    requests=(*REQUESTS, read, compact_tone_request(source, selector), read))
                self.assertEqual(result.returncode, 0, result.stderr)
                output = json.loads(result.stdout)
                self.assertTrue(output["ok"])
                self.assertEqual(output["readback"], V0104_TONE_READING | {
                    "source": value, "source_raw": source, "sine_selector_raw": selector, "sine_frequency_hz": frequency,
                })

        result = self.exchange((*V0104_RESPONSES, dsp408_tone_frame(3, 273)),
                               options=("--set-test-tone-source-json", "white"),
                               requests=(*REQUESTS, read), shutdown_reply=False)
        self.assertEqual(result.returncode, 11, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_v0104_test_tone_explicit_sine_requires_exact_ack_and_readback(self):
        read = block_request(0x1C)
        request = compact_tone_request(3, 17)
        options = ("--set-test-tone-sine-json", "17")
        result = self.exchange((*V0104_RESPONSES, ACK, DSP408_TONE_BLOCK), options=options,
                               requests=(*REQUESTS, request, read))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"ok": True, "readback": V0104_TONE_READING})

        for ack, readback in (
            (with_checksum(bytes.fromhex("10 02 01 00 02 01 FF 10 03")), ()),
            (with_checksum(bytes.fromhex("10 02 02 00 01 01 10 03")), ()),
            (b"", ()),
            (ACK, (dsp408_tone_frame(0x103, 17),)),
            (ACK, (dsp408_tone_frame(3, 0x111),)),
            (ACK, (configuration_frame(0x1C, DSP408_TONE_BLOCK[7:-4]),)),
            (ACK, (configuration_frame(0x1B, DSP408_TONE_BLOCK[7:-3]),)),
            (ACK, (b"",)),
        ):
            with self.subTest(ack=ack.hex(), readback=readback):
                result = self.exchange((*V0104_RESPONSES, ack, *readback), options=options,
                                       requests=(*REQUESTS, request, *((read,) if readback else ())))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertIn("The setting may have changed.", result.stderr)

    def test_compact_test_tone_reads_corrupt_words_without_truncation(self):
        profile = COMPACT_TONE_PROFILES[0]
        result = self.exchange((*compact_v0104_handshake(profile[0]), compact_tone_frame(profile, 259, 258)),
                               options=("--test-tone-json",), requests=(*REQUESTS, block_request(profile[1])))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "firmware": profile[0], "source": None, "source_raw": 259,
            "sine_selector_raw": 258, "sine_frequency_hz": None,
        })

    def test_compact_test_tone_source_preserves_the_fresh_selector(self):
        for profile in COMPACT_TONE_PROFILES:
            firmware, index, _, _ = profile
            read = block_request(index)
            with self.subTest(firmware=firmware):
                result = self.exchange((*compact_v0104_handshake(firmware), compact_tone_frame(profile, 3, 30),
                                        ACK, compact_tone_frame(profile, 1, 30)),
                                       options=("--set-test-tone-source-json", "pink"),
                                       requests=(*REQUESTS, read, compact_tone_request(1, 30), read))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["readback"], {
                    "firmware": firmware, "source": "pink", "source_raw": 1,
                    "sine_selector_raw": 30, "sine_frequency_hz": 20000,
                })

    def test_compact_test_tone_explicit_sine_and_analog_recovery(self):
        profile = COMPACT_TONE_PROFILES[-1]
        handshake = compact_v0104_handshake(profile[0])
        read = block_request(profile[1])
        corrupt = compact_tone_frame(profile, 3, 279)
        for options, before, source, selector in (
            (("--set-test-tone-source-json", "analog"), (corrupt,), 0, 0),
            (("--set-test-tone-sine-json", "17"), (), 3, 17),
        ):
            with self.subTest(options=options):
                result = self.exchange((*handshake, *before, ACK, compact_tone_frame(profile, source, selector)),
                                       options=options,
                                       requests=(*REQUESTS, *((read,) if before else ()),
                                                 compact_tone_request(source, selector), read))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["readback"]["sine_selector_raw"], selector)
        result = self.exchange((*handshake, corrupt), options=("--set-test-tone-source", "white"),
                               requests=(*REQUESTS, read), shutdown_reply=False)
        self.assertEqual(result.returncode, 11, result.stderr)
        self.assertFalse(result.stdout)

    def test_compact_test_tone_requires_exact_ack_and_both_readback_words(self):
        profile = COMPACT_TONE_PROFILES[2]
        setup, write, read = compact_v0104_handshake(profile[0]), compact_tone_request(3, 17), block_request(profile[1])
        bad_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 FF 10 03"))
        wrong_header = with_checksum(bytes.fromhex("10 02 02 00 01 01 10 03"))
        for ack, readback in (
            (bad_ack, ()), (wrong_header, ()),
            (ACK, (compact_tone_frame(profile, 0x103, 17),)),
            (ACK, (compact_tone_frame(profile, 3, 0x111),)),
            (ACK, (v0104_block_response(profile[1], 27),)),
            (ACK, (v0104_block_response(profile[1] - 1, 28),)),
            (ACK, (b"",)),
        ):
            with self.subTest(ack=ack.hex(), readback=readback):
                result = self.exchange((*setup, ack, *readback), options=("--set-test-tone-sine-json", "17"),
                                       requests=(*REQUESTS, write, *((read,) if readback else ())))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertFalse(result.stdout)

    def test_compact_test_tone_rejects_unverified_firmware_before_writing(self):
        for handshake in (RESPONSES, compact_v0104_handshake("DSP408 V0104X"),
                          compact_v0104_handshake("dsp408 V0104"), compact_v0104_handshake("DSP206 V0104X")):
            with self.subTest(identity=handshake[1]):
                result = self.exchange(handshake, options=("--set-test-tone-sine", "0"), shutdown_reply=False)
                self.assertIn("require DSP204 or DSP206", result.stderr)
                self.assertNotEqual(result.returncode, 0)

    def test_compact_test_tone_rejects_invalid_arguments_before_connecting(self):
        for options in (("--set-test-tone-source", "4"), ("--set-test-tone-source", "noise"),
                        ("--set-test-tone-sine", "31"), ("--set-test-tone-sine", "-1"),
                        ("--set-test-tone-sine", "1.5"), ("--set-test-tone-sine", "")):
            with self.subTest(options=options):
                result = subprocess.run(RUNNER + [*options, BIND, "1"], capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 2, result.stderr)

    def test_compact_v0104_dump_uses_the_detected_configuration_geometry(self):
        for name, last, final_size in (("DSP204 V0104", 0x0E, 24), ("DSP206 V0104", 0x12, 28),
                                       ("DSP204 V0104P", 0x0E, 24), ("DSP206 V0104P", 0x12, 28)):
            handshake = compact_v0104_handshake(name)
            requests = (*REQUESTS, *(block_request(index) for index in range(last + 1)))
            blocks = [v0104_block_response(index, 50) for index in range(last)]
            with self.subTest(firmware=name, final_size=final_size):
                last_block = bytearray(v0104_block_response(last, final_size))
                source = 7 + final_size - 12  # Outer frame and block headers occupy seven bytes.
                last_block[source:source + 4] = b"\x03\x00\x11\x00"
                last_frame = with_checksum(last_block[:-1])
                result = self.exchange((*handshake, *blocks, last_frame), options=("--dump",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                dump = json.loads(result.stdout)
                self.assertEqual(dump["summary"], {"blocks_total": last + 1})
                self.assertEqual([block["len"] for block in dump["blocks"]], [55] * last + [5 + final_size])
                self.assertEqual(bytes.fromhex(dump["blocks"][-1]["raw_hex"]), last_frame)
            with self.subTest(firmware=name, final_size=50):
                result = self.exchange((*handshake, *blocks, v0104_block_response(last, 50)),
                                       options=("--dump",), requests=requests)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn(f"DSP block 0x{last:02X}: unexpected block reply length", result.stderr)

    def test_dump_rejects_invalid_block_replies_without_partial_json(self):
        last = BLOCKS[0x1F]
        wrong_length = bytearray(last[:-3] + b"\x00\x10\x03")
        wrong_length[4] += 1
        short_regular_block = with_checksum(last[:6] + b"\x1E" + last[7:-1])
        for fault, index, frame in (
            ("short regular block", 0x1E, short_regular_block),
            ("wrong final length", 0x1F, with_checksum(wrong_length)),
            ("wrong echoed index", 0x1F, BLOCKS[0x1E]),
            ("bad checksum", 0x1F, last[:-1] + bytes([last[-1] ^ 1])),
            ("truncated frame", 0x1F, last[:-1]),
        ):
            with self.subTest(fault=fault):
                result = self.exchange(
                    (*RESPONSES, *(BLOCKS[previous] for previous in range(index)), frame),
                    options=("--dump",),
                    requests=(*REQUESTS, *(block_request(block) for block in range(index + 1))),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_dump_rejects_other_firmware_before_reading_blocks(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=("--dump",))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_presets_read_all_user_slots_and_skip_a_duplicate_directory_reply(self):
        # Wire payloads recorded in controller-readiness-20261101/live-final/wire.ndjson.
        names = (b"Demo Preset 01", *([b"Default Preset"] * 17), b"Demo Preset 19")
        frames = [preset_response(index, name) for index, name in enumerate(names)]
        frames[1] = frames[0] + frames[1]
        result = self.exchange(
            (*RESPONSES, BLOCKS[0x00], *frames), options=("--presets",),
            requests=(*REQUESTS, block_request(0x00), *(preset_request(index) for index in range(19))),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "DSP: FIR408 V0113P",
            "Active preset name: Demo Preset 19",
            "U01 Demo Preset 01",
            *(f"U{slot:02d} Default Preset" for slot in range(2, 19)),
            "U19 Demo Preset 19",
        ])

    def test_v0104_presets_return_all_names_with_independent_availability(self):
        for option in ("--presets-json", "--presets"):
            with self.subTest(option=option):
                result = self.exchange(v0104_preset_catalog(), options=(option,), requests=v0104_preset_requests())
                self.assertEqual(result.returncode, 0, result.stderr)
                if option == "--presets-json":
                    self.assertEqual(json.loads(result.stdout), {
                        "firmware": "DSP408 V0104",
                        "active_name": "Active preset",
                        "slots": [
                            {"slot": f"U{slot:02d}", "name": "Last saved" if slot == 20 else "Default Preset",
                             "available": slot in (1, 20)} for slot in range(1, 21)
                        ],
                    })
                else:
                    self.assertEqual(result.stdout.splitlines(), [
                        "DSP: DSP408 V0104", "Active preset name: Active preset", "U01 Default Preset",
                        *(f"U{slot:02d} Default Preset (empty)" for slot in range(2, 20)), "U20 Last saved",
                    ])

    def test_v0104_presets_require_all_twenty_availability_bytes(self):
        for count in (19, 21):
            with self.subTest(count=count):
                result = self.exchange(
                    (*V0104_RESPONSES, preset_flags_response(bytes(count))), options=("--presets-json",),
                    requests=(*REQUESTS, PRESET_FLAGS_REQUEST),
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("unexpected preset availability reply length", result.stderr)

    def test_v0104_preset_name_accepts_u20_and_uses_zero_based_directory_index(self):
        for selector, request, reply, name in (
            ("u20", preset_request(19), preset_response(19, b"Last saved    "), "Last saved"),
            ("active", block_request(0), v0104_preset_catalog()[-1], "Active preset"),
        ):
            with self.subTest(selector=selector):
                result = self.exchange((*V0104_RESPONSES, reply), options=("--preset-name-json", selector),
                                       requests=(*REQUESTS, request))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), {
                    "firmware": "DSP408 V0104", "slot": "U20" if selector == "u20" else "active", "name": name,
                })

    def test_fir408_preset_name_rejects_u20_after_identification(self):
        result = self.exchange(RESPONSES, options=("--preset-name", "U20"))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertIn("U19", result.stderr)

    def test_v0104_active_slot_uses_load_selector_numbers(self):
        for raw, label in ((0, "F00"), (1, "U01"), (20, "U20"), (21, None)):
            with self.subTest(raw=raw):
                reply = with_checksum(b"\x10\x02\x01\x00\x02\x14" + bytes([raw]) + b"\x10\x03")
                result = self.exchange((*V0104_RESPONSES, reply), options=("--active-preset-slot",),
                                       requests=(*REQUESTS, ACTIVE_SLOT_REQUEST))
                if label is None:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertIn("invalid preset slot number", result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout), {"firmware": "DSP408 V0104", "slot": label})

    def test_presets_sanitize_nonprintable_bytes_and_trim_mixed_padding(self):
        active = block_fields(0x00, (2, b"Act\x1fve \x00      "))
        entry = b"Slot\x7fX  \x00\x00    "
        result = self.exchange(
            (*RESPONSES, active, *(preset_response(index, entry) for index in range(19))),
            options=("--presets",),
            requests=(*REQUESTS, block_request(0x00), *(preset_request(index) for index in range(19))),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[1:], [
            "Active preset name: Act?ve", *(f"U{slot:02d} Slot?X" for slot in range(1, 20)),
        ])

    def test_presets_reject_a_short_directory_reply_without_partial_output(self):
        short = with_checksum(bytes.fromhex("10 02 01 00 02 29 00 10 03"))
        result = self.exchange(
            (*RESPONSES, BLOCKS[0x00], short), options=("--presets",),
            requests=(*REQUESTS, block_request(0x00), preset_request(0)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_preset_name_active_reads_only_block_zero(self):
        active = block_fields(0x00, (0, b"ZZ"), (2, b"Act\x1fve \x00      "), (16, b"X"))
        result = self.exchange(
            (*RESPONSES, active), options=("--preset-name", "AcTiVe"),
            requests=(*REQUESTS, block_request(0x00)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "Act?ve\n")
        self.assertEqual(result.stderr, "")

    def test_recall_factory_preset_reads_all_blocks_after_a_slow_ack(self):
        # F00 uses the dedicated factory selector 0x00 on the wire.
        recall = bytes.fromhex("10 02 00 01 02 20 00 10 03 22")
        active = block_fields(0x00, (2, b"Default Preset"))
        result = self.exchange(
            (*RESPONSES, (6.4, ACK), active_slot_response(0), active, *(BLOCKS[index] for index in range(1, 32)),
             active, active_slot_response(0)),
            options=("--recall-preset", "F00"),
            requests=(*REQUESTS, recall, ACTIVE_SLOT_REQUEST, *(block_request(index) for index in range(32)),
                      block_request(0), ACTIVE_SLOT_REQUEST),
            timeout=16,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("F00", result.stdout)

    def test_recall_requires_a_matching_active_name_and_complete_valid_readback(self):
        name = b"Demo Preset 19"
        directory = preset_response(0x12, name)
        recall = bytes.fromhex("10 02 00 01 02 20 13 10 03 31")
        active = block_fields(0x00, (2, name))
        wrong_active = block_fields(0x00, (2, b"Other preset  "))
        last = BLOCKS[0x1F]
        bad_checksum = last[:-1] + bytes([last[-1] ^ 1])
        for fault, block_zero, final in (
            ("wrong active name", wrong_active, last),
            ("bad final checksum", active, bad_checksum),
        ):
            with self.subTest(fault=fault):
                result = self.exchange(
                    (*RESPONSES, directory, preset_flags_response(bytes(18) + b"\xff"), ACK,
                     active_slot_response(19), block_zero,
                     *(BLOCKS[index] for index in range(1, 31)), final),
                    options=("--recall-preset", "U19"),
                    requests=(*REQUESTS, preset_request(0x12), PRESET_FLAGS_REQUEST, recall, ACTIVE_SLOT_REQUEST,
                              *(block_request(index) for index in range(32))),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_recall_rejects_a_complete_dump_with_an_invalid_channel_value(self):
        recall = bytes.fromhex("10 02 00 01 02 20 00 10 03 22")
        blocks = [BLOCKS[index] for index in range(32)]
        blocks[0] = block_fields(0x00, (2, b"Default Preset"))
        blocks[0x1C] = block_fields(0x1C, (24, b"\xff\xff"))
        result = self.exchange(
            (*RESPONSES, ACK, active_slot_response(0), *blocks),
            options=("--recall-preset", "F00"),
            requests=(*REQUESTS, recall, ACTIVE_SLOT_REQUEST, *(block_request(index) for index in range(32))),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertIn("readback contains invalid channel settings", result.stderr)

    def test_recall_rejects_an_ack_when_active_slot_does_not_match(self):
        result = self.exchange(
            (*RESPONSES, preset_response(0x11, b"Demo Preset 19"), preset_flags_response(b"\xff" * 19),
             ACK, active_slot_response(19)),
            options=("--recall-preset", "U18"),
            requests=(*REQUESTS, preset_request(0x11), PRESET_FLAGS_REQUEST, preset_write_request(0x20, 18),
                      ACTIVE_SLOT_REQUEST),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_store_reads_directory_and_active_name_after_a_delayed_flash_ack(self):
        name = b"Copied preset "
        empty = preset_response(0x00, bytes(14))
        saved = preset_response(0x00, name)
        active = block_fields(0x00, (2, name))
        store = bytes.fromhex("10 02 00 01 02 21 01 10 03 22")
        flags = preset_flags_response(b"\xff" + bytes(18))
        result = self.exchange(
            (*RESPONSES, empty, preset_details_ack(19, name), empty, active_slot_response(19), (8.1, ACK), ACK, flags,
             saved, active, active_slot_response(1)),
            options=("--store-preset", "U01", "Copied preset", ""),
            requests=(*REQUESTS, preset_request(0x00), preset_rename_request(name),
                      preset_request(0x00), ACTIVE_SLOT_REQUEST, store, SESSION_CONFIRM_REQUEST, PRESET_FLAGS_REQUEST,
                      preset_request(0x00), block_request(0x00), ACTIVE_SLOT_REQUEST),
            timeout=16,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("U01", result.stdout)

    def test_store_rejects_rename_ack_with_wrong_name_before_writing_flash(self):
        empty = preset_response(0x00, bytes(14))
        result = self.exchange(
            (*RESPONSES, empty, preset_details_ack(19, b"Another preset")),
            options=("--store-preset", "U01", "Copied preset", ""),
            requests=(*REQUESTS, preset_request(0), preset_rename_request(b"Copied preset ")),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_store_refuses_a_stale_case_sensitive_slot_name_before_writing(self):
        result = self.exchange(
            (*RESPONSES, preset_response(0x12, b"Demo Preset 19")),
            options=("--store-preset", "U19", "New preset", "User19"),
            requests=(*REQUESTS, preset_request(0x12)),
        )
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_preset_writes_require_supported_firmware(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--recall-preset", "F00"), ("--store-preset", "U01", "New", "")):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_preset_name_reads_only_requested_directory_entry(self):
        first = preset_response(0x00, b"Demo Preset 01")
        last = preset_response(0x12, b"slot\x7f19 \x00     ")
        for selector, index, response, expected in (
            ("u01", 0x00, first, "Demo Preset 01\n"),
            ("U19", 0x12, first + last, "slot?19\n"),
        ):
            with self.subTest(selector=selector):
                result = self.exchange(
                    (*RESPONSES, response), options=("--preset-name", selector),
                    requests=(*REQUESTS, preset_request(index)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, expected)
                self.assertEqual(result.stderr, "")

    def test_preset_name_rejects_short_or_mismatched_replies_without_output(self):
        short_block = with_checksum(bytes.fromhex("10 02 01 00 02 24 00 10 03"))
        short_slot = with_checksum(bytes.fromhex("10 02 01 00 02 29 00 10 03"))
        wrong_slot = preset_response(0x01, b"Default Preset")
        for selector, request, responses in (
            ("active", block_request(0x00), (short_block, BLOCKS[0x01])),
            ("U01", preset_request(0x00), (short_slot, wrong_slot)),
        ):
            for response in responses:
                with self.subTest(selector=selector, response=response.hex()):
                    result = self.exchange(
                        (*RESPONSES, response), options=("--preset-name", selector),
                        requests=(*REQUESTS, request),
                    )
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertEqual(result.stdout, "")

    def test_preset_name_requires_supported_firmware(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for selector in ("active", "U01"):
            with self.subTest(selector=selector):
                result = self.exchange(
                    (RESPONSES[0], identity, RESPONSES[2]), options=("--preset-name", selector),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_preset_name_rejects_invalid_selectors_before_connecting(self):
        for selector in ("", "F00", "U00", "U1", "U001", "U21", "U+1", "U0x", "U０１", "active "):
            with self.subTest(selector=selector), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + ["--preset-name", selector, BIND, port],
                                        text=True, capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_names_read_all_channels_from_the_synthetic_configuration_blocks(self):
        result = self.exchange(
            (*RESPONSES, *(BLOCKS[index] for index in NAME_BLOCK_INDICES)), options=("--names",),
            requests=(*REQUESTS, *(block_request(index) for index in NAME_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            "InA Name Test A",
            "InB Name Test B",
            "InC Name Test C",
            "InD Name Test D",
            "Out1 Name Test 1",
            "Out2 Name Test 2",
            "Out3 Name Test 3",
            "Out4 Name Test 4",
            "Out5 Name Test 5",
            "Out6 Name Test 6",
            "Out7 Name Test 7",
            "Out8 Name Test 8",
        ])

    def test_set_name_writes_exact_ascii_field_and_confirms_readback(self):
        for channel, channel_id, name, data, index, offset in (
            ("InA", 0x00, "New", b"New\0\0\0\0\0", 0x00, 16),
            ("Out8", 0x0B, "8 chars!", b"8 chars!", 0x1A, 24),
            ("Out8", 0x0B, "", bytes(8), 0x1A, 24),
        ):
            with self.subTest(channel=channel, name=name):
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(index, (offset, data))),
                    options=("--set-name", channel, name),
                    requests=(*REQUESTS, name_write_request(channel_id, data), block_request(index)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = f"{channel} Name {name} (ACK and readback confirmed)"
                rows = [" ".join(line.split()) for line in result.stdout.splitlines()]
                self.assertIn(" ".join(expected.split()), rows)

    def test_set_name_requires_exact_ack_before_readback(self):
        extra_ack_byte = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        result = self.exchange(
            (*RESPONSES, extra_ack_byte), options=("--set-name", "InA", "New"),
            requests=(*REQUESTS, name_write_request(0x00, b"New\0\0\0\0\0")),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("ACK", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_set_name_rejects_readback_with_different_padding_bytes(self):
        result = self.exchange(
            (*RESPONSES, ACK, block_fields(0x00, (16, b"New\0\0\0\0 "))),
            options=("--set-name", "InA", "New"),
            requests=(*REQUESTS, name_write_request(0x00, b"New\0\0\0\0\0"), block_request(0x00)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("readback", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_set_name_validates_channel_and_printable_ascii_before_connecting(self):
        for channel, name, message in (
            ("Out9", "New", "channel"),
            ("InA", "123456789", "Name"),
            ("InA", "1\t2", "Name"),
            ("InA", "\u00e9", "Name"),
        ):
            with self.subTest(channel=channel, name=name), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + ["--set-name", channel, name, BIND, port],
                                        text=True, capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(message, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_name_and_preset_commands_require_supported_firmware(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--names",), ("--presets",), ("--set-name", "InA", "New")):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_channels_read_gain_delay_phase_and_mute(self):
        indices = (0x02, 0x03, 0x05, 0x08, 0x0B, 0x0D, 0x0F, 0x11, 0x13, 0x16, 0x18, 0x1A, 0x1C)
        channels = ("InA", "InB", "InC", "InD", *(f"Out{i}" for i in range(1, 9)))
        gains = ("-16.0", "-16.0", "-13.5", "-13.5", "-1.0", "-6.0",
                 "-6.0", "-6.0", "-14.0", "-14.0", "-14.0", "-14.0")
        mutes = ["off"] * len(channels)
        # The fixture starts with zero delay and normal phase. Use distinct
        # delays and invert each phase in a second pass to exercise every offset.
        marked = {
            0x02: block_fields(0x02, (48, b"\x01\x00")),
            0x03: block_fields(0x03, (0, b"\x60\x00")),
        }
        for index, phase_offset, delay_offset, delay_hex in (
            (0x05, 36, 38, "C0 00"),
            (0x08, 24, 26, "20 01"),
            (0x0B, 12, 14, "80 01"),
            (0x0D, 20, 22, "E0 01"),
            (0x0F, 28, 30, "40 02"),
            (0x11, 36, 38, "A0 02"),
            (0x13, 44, 46, "00 03"),
            (0x16, 2, 4, "60 03"),
            (0x18, 10, 12, "C0 03"),
            (0x1A, 18, 20, "20 04"),
            (0x1C, 26, 28, "80 04"),
        ):
            marked[index] = block_fields(index, (phase_offset, b"\x01\x00"),
                                         (delay_offset, bytes.fromhex(delay_hex)))

        for blocks, delays, phase in (
            (BLOCKS, (0,) * 12, "normal"),
            (marked, range(1, 13), "inverted"),
        ):
            with self.subTest(phase=phase):
                frames = [blocks[index] for index in indices]
                frames[1] = frames[0] + frames[1]  # Duplicate 0x24 for block 0x02.
                result = self.exchange((*RESPONSES, *frames), options=["--channels"],
                                       requests=(*REQUESTS, *(block_request(i) for i in indices)))
                self.assertEqual(result.returncode, 0, result.stderr)
                rows = [" ".join(line.split()) for line in result.stdout.splitlines()[1:]]
                self.assertEqual(rows, [
                    f"{channel} Gain {gain} dB Delay {delay:.3f} ms Phase {phase} Mute {mute}"
                    for channel, gain, delay, mute in zip(channels, gains, delays, mutes)
                ])

    def read_matrix(self, changed=None):
        blocks = BLOCKS | (changed or {})
        return self.exchange(
            (*RESPONSES, *(blocks[index] for index in MATRIX_BLOCK_INDICES)),
            options=["--matrix"],
            requests=(*REQUESTS, *(block_request(index) for index in MATRIX_BLOCK_INDICES)),
        )

    def test_matrix_reads_all_routes_and_crosspoint_gains(self):
        result = self.read_matrix()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            "Out1 Route InA+InB InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out2 Route InC+InD InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out3 Route InC InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out4 Route InD InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out5 Route InA InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out6 Route InB InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out7 Route InA InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
            "Out8 Route InB InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB",
        ])

    def test_compact_dynamics_reads_each_physical_bank(self):
        for firmware in ("DSP204 V0104", "DSP204 V0104P", "DSP206 V0104", "DSP206 V0104P"):
            count = 4 if firmware.startswith("DSP204") else 6
            data = compact_dynamics_data(count)
            outputs = tuple(range(7, 7 + 2 * count, 2))
            output_names = tuple(f"Out{index + 1}" for index in range(count))
            for option, indices, key, channels, last in (
                ("--gates-json", (0, 3), "inputs", ("InA", "InB"),
                 {"threshold_db": -44.0, "attack_ms": 1, "release_ms": 100, "hold_ms": 200}),
                ("--output-compressors-json", outputs, "outputs", output_names,
                 {"threshold_db": 20 - (count - 1) / 2, "attack_ms": 50, "release_ms": 500,
                  "ratio": count - 1, "knee_db": 2}),
                ("--limiters-json", outputs, "outputs", output_names,
                 {"threshold_db": -(count - 1) / 2, "attack_ms": 60, "release_ms": 600,
                  "ratio": 15, "knee_db": 3}),
            ):
                with self.subTest(firmware=firmware, option=option):
                    result = self.exchange((*compact_v0104_handshake(firmware), *compact_crossover_frames(data, indices)),
                                           options=(option,), requests=(*REQUESTS, *map(block_request, indices)))
                    self.assertEqual(result.returncode, 0, result.stderr)
                    result = json.loads(result.stdout)
                    self.assertEqual(result["firmware"], firmware)
                    self.assertEqual([row["channel"] for row in result[key]], list(channels))
                    self.assertEqual(result[key][-1], {"channel": channels[-1], **last})

    def test_compact_matrix_lists_only_physical_crosspoints(self):
        for model, count in ((204, 4), (206, 6)):
            indices = tuple(range(6, 6 + 2 * count, 2))
            data = compact_matrix_data(count)
            for suffix in ("", "P"):
                firmware = f"DSP{model} V0104{suffix}"
                for option in ("--matrix", "--matrix-json"):
                    with self.subTest(firmware=firmware, option=option):
                        reply = self.exchange((*compact_v0104_handshake(firmware), *compact_crossover_frames(data, indices)),
                                              options=(option,), requests=(*REQUESTS, *map(block_request, indices)))
                        self.assertEqual(reply.returncode, 0, reply.stderr)
                        channels = [f"Out{output + 1}" for output in range(count)]
                        if option == "--matrix":
                            self.assertEqual([line.split()[0] for line in reply.stdout.splitlines()[1:]], channels)
                            self.assertNotIn("InC", reply.stdout)
                            continue
                        result = json.loads(reply.stdout)
                        self.assertEqual(result["firmware"], firmware)
                        self.assertEqual([row["channel"] for row in result["outputs"]], channels)
                        for output, row in enumerate(result["outputs"]):
                            self.assertEqual([point["channel"] for point in row["inputs"]], ["InA", "InB"])
                            self.assertEqual([point["enabled"] for point in row["inputs"]],
                                             [bool(output & bit) for bit in (1, 2)])
                            self.assertEqual([point["gain_db"] for point in row["inputs"]],
                                             [round((80 + output) / 10 - 28, 1), round((218 + output) / 10 - 28, 1)])

    def test_v0104_matrix_decodes_all_crosspoints_and_only_defined_route_bits(self):
        blocks = v0104_matrix_blocks()
        responses = (*V0104_RESPONSES, *blocks.values())
        requests = (*REQUESTS, *(block_request(index) for index in blocks))
        result = self.exchange(responses, options=("--matrix-json",), requests=requests)
        self.assertEqual(result.returncode, 0, result.stderr)
        matrix = json.loads(result.stdout, parse_float=Decimal)
        self.assertEqual(matrix["firmware"], "DSP408 V0104")
        for output, (row, mask, gains) in enumerate(zip(matrix["outputs"], V0104_MATRIX_MASKS,
                                                        V0104_MATRIX_GAINS, strict=True), start=1):
            self.assertEqual(row["channel"], f"Out{output}")
            self.assertEqual(row["inputs"], [
                {"channel": label, "enabled": bool(mask & (1 << index)),
                 "gain_db": Decimal(raw) / 2 - 60 if raw <= 80 else Decimal(raw) / 10 - 28}
                for index, (label, raw) in enumerate(zip(("InA", "InB", "InC", "InD"), gains, strict=True))
            ])
        result = self.exchange(responses, options=("--matrix",), requests=requests)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = [" ".join(line.split()) for line in result.stdout.splitlines()]
        self.assertEqual(lines[0], "DSP: DSP408 V0104")
        self.assertEqual(lines[1], "Out1 Route InA+InC InA -60.0 dB InB -20.5 dB InC -20.0 dB InD -19.9 dB")
        self.assertEqual(lines[2], "Out2 Route off InA -16.0 dB InB -15.9 dB InC -15.8 dB InD -15.7 dB")

    def test_v0104_matrix_rejects_truncated_block_without_partial_output(self):
        blocks = v0104_matrix_blocks()
        requests = (*REQUESTS, *(block_request(i) for i in blocks if i <= 0x12))
        responses = (*V0104_RESPONSES, *(frame for i, frame in blocks.items() if i < 0x12),
                     configuration_frame(0x12, bytes(48)))
        result = self.exchange(responses, options=("--matrix-json",), requests=requests)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertIn("unexpected block reply length", result.stderr)

    def test_v0104_matrix_preserves_route_when_one_gain_is_unknown(self):
        blocks = v0104_matrix_blocks()
        last = bytearray(blocks[0x1A][7:-3])
        struct.pack_into("<H", last, 20, 281)
        blocks[0x1A] = configuration_frame(0x1A, last)
        result = self.exchange((*V0104_RESPONSES, *blocks.values()), options=("--matrix-json",),
                               requests=(*REQUESTS, *(block_request(i) for i in blocks)))
        self.assertEqual(result.returncode, 0, result.stderr)
        outputs = json.loads(result.stdout)["outputs"]
        self.assertEqual(len(outputs), 8)
        self.assertEqual(outputs[-1]["inputs"][-2:], [
            {"channel": "InC", "enabled": False, "gain_db": -0.1},
            {"channel": "InD", "enabled": True, "gain_db": None},
        ])

    def test_v0104_matrix_write_options_stop_after_identification(self):
        for options in (("--set-route", "Out1", "InA+InC"), ("--set-matrix-gain", "Out1", "InA", "-1")):
            with self.subTest(options=options):
                result = self.exchange(V0104_RESPONSES, options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware DSP408 V0104", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_matrix_decodes_distinct_gains_across_the_out3_block_boundary(self):
        result = self.read_matrix({
            0x0F: block_fields(0x0F, (42, b"\x00\x00"), (44, bytes.fromhex("00 00 4F 00 51 00"))),
            0x10: block_fields(0x10, (0, bytes.fromhex("00 01"))),
            0x1A: block_fields(0x1A, (40, bytes.fromhex("17 01"))),
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = [" ".join(line.split()) for line in result.stdout.splitlines()]
        self.assertEqual(rows[3], "Out3 Route off InA -60.0 dB InB -20.5 dB InC -19.9 dB InD -2.4 dB")
        self.assertEqual(rows[8], "Out8 Route InB InA 0.0 dB InB 0.0 dB InC 0.0 dB InD -0.1 dB")

    def test_matrix_preserves_gains_for_unknown_fir_route_words(self):
        for mask in (0x10, 0x0102):
            with self.subTest(mask=mask):
                result = self.read_matrix({0x1A: block_fields(0x1A, (32, struct.pack("<H", mask)))})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(" ".join(result.stdout.splitlines()[-1].split()),
                                 "Out8 Route unknown InA 0.0 dB InB 0.0 dB InC 0.0 dB InD 0.0 dB")

    def test_fir_matrix_prints_confirmed_routes_and_unknown_gain(self):
        result = self.read_matrix({0x1A: block_fields(0x1A, (40, bytes.fromhex("19 01")))})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(" ".join(result.stdout.splitlines()[-1].split()),
                         "Out8 Route InB InA 0.0 dB InB 0.0 dB InC 0.0 dB InD unknown")

    def read_crossovers(self, changed=None, structured=False):
        blocks = BLOCKS | (changed or {})
        return self.exchange(
            (*RESPONSES, *(blocks[index] for index in CROSSOVER_BLOCK_INDICES)),
            options=("--crossovers-json" if structured else "--crossovers",),
            requests=(*REQUESTS, *(block_request(index) for index in CROSSOVER_BLOCK_INDICES)),
        )

    def test_crossovers_read_both_filters_for_every_output(self):
        result = self.read_crossovers()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            "Out1 HP Frequency 39.37 Hz Mode bw48",
            "Out1 LP Frequency 103.90 Hz Mode lr36",
            "Out2 HP Frequency 30.54 Hz Mode bw48",
            "Out2 LP Frequency 111.36 Hz Mode lr24",
            "Out3 HP Frequency 90.45 Hz Mode lr24",
            "Out3 LP Frequency 14928.53 Hz Mode lr24",
            "Out4 HP Frequency 90.45 Hz Mode lr24",
            "Out4 LP Frequency 15277.47 Hz Mode lr24",
            "Out5 HP Frequency 150.38 Hz Mode lr24",
            "Out5 LP Frequency 14928.53 Hz Mode lr24",
            "Out6 HP Frequency 150.38 Hz Mode lr24",
            "Out6 LP Frequency 14928.53 Hz Mode lr24",
            "Out7 HP Frequency 150.38 Hz Mode lr24",
            "Out7 LP Frequency 14928.53 Hz Mode lr24",
            "Out8 HP Frequency 150.38 Hz Mode lr24",
            "Out8 LP Frequency 14928.53 Hz Mode lr24",
        ])

    def test_v0104_crossovers_read_all_passes_and_modes_across_blocks(self):
        blocks = v0104_crossover_blocks()
        result = self.exchange(
            (*V0104_RESPONSES, *(blocks[index] for index in V0104_CROSSOVER_INDICES)),
            options=("--crossovers-json",),
            requests=(*REQUESTS, *(block_request(index) for index in V0104_CROSSOVER_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        result = json.loads(result.stdout)
        self.assertEqual(result["firmware"], "DSP408 V0104")
        self.assertEqual(len(result["inputs"]), 4)
        self.assertEqual(len(result["outputs"]), 8)
        names = ("InA", "InB", "InC", "InD", *(f"Out{i}" for i in range(1, 9)))
        for channel, (name, row) in enumerate(zip(names, result["inputs"] + result["outputs"], strict=True)):
            with self.subTest(channel=name):
                self.assertEqual(row["channel"], name)
                for pass_index, (pass_name, raw) in enumerate((
                    ("hp", 170 if channel == 5 else 13 * channel), ("lp", 300 - 11 * channel),
                )):
                    self.assertEqual(row[pass_name]["mode"], CROSSOVER_MODE_LABELS[(2 * channel + pass_index) % 21])
                    self.assertAlmostEqual(row[pass_name]["frequency_hz"], 1000 * 2 ** ((raw - 170) / 30), delta=0.005)

    def test_link_groups_include_the_owner_and_followers_in_both_banks(self):
        for firmware in ("DSP408 V0104", "DSP408 V0104P", *FIR408_LINK_HANDSHAKES):
            with self.subTest(firmware=firmware):
                exchanges = (fir408_link_exchanges(firmware) if firmware in FIR408_LINK_HANDSHAKES
                             else v0104_link_exchanges(firmware=firmware))
                requests, replies = zip(*exchanges, strict=True)
                result = self.exchange(replies, options=("--links-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                groups = json.loads(result.stdout)
                self.assertEqual(groups["firmware"], firmware)
                for bank, ids, members in (("inputs", ["InA", "InB", "InC", "InD"], ["InA", "InD"]),
                                           ("outputs", [f"Out{i}" for i in range(1, 9)], ["Out2", "Out8"])):
                    self.assertEqual(groups[bank], [
                        {"channel": channel, "state": "linked", "owner": members[0], "members": members}
                        if channel in members else {"channel": channel, "state": "independent", "owner": None, "members": []}
                        for channel in ids
                    ])

    def test_compact_link_groups_cover_only_the_physical_banks(self):
        for firmware, count in COMPACT_LINK_PROFILES.items():
            with self.subTest(firmware=firmware):
                requests, replies = zip(*compact_link_exchanges(firmware), strict=True)
                result = self.exchange(replies, options=("--links-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                groups = json.loads(result.stdout)
                self.assertEqual(groups["firmware"], firmware)
                for bank, ids, members in (("inputs", ["InA", "InB"], ["InA", "InB"]),
                                           ("outputs", [f"Out{i}" for i in range(1, count + 1)],
                                            ["Out2", f"Out{count}"])):
                    self.assertEqual(groups[bank], [
                        {"channel": channel, "state": "linked", "owner": members[0], "members": members}
                        if channel in members else {"channel": channel, "state": "independent", "owner": None, "members": []}
                        for channel in ids
                    ])

    def test_compact_link_groups_reject_invalid_words_in_their_own_bank(self):
        for bank, words in (("inputs", {"inputs": (3, 2)}), ("outputs", {"outputs": (1, 266, 4, 0)})):
            with self.subTest(bank=bank):
                requests, replies = zip(*compact_link_exchanges("DSP204 V0104P", **words), strict=True)
                result = self.exchange(replies, options=("--links-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                groups = json.loads(result.stdout)
                self.assertTrue(all(row["state"] == "unknown" and row["owner"] is None and row["members"] == []
                                    for row in groups[bank]))
                self.assertEqual(groups["outputs" if bank == "inputs" else "inputs"][-1]["state"], "linked")

    def test_v0104_invalid_link_bank_does_not_hide_the_valid_bank(self):
        inputs, outputs = (9, 2, 4, 0), (1, 130, 4, 8, 16, 32, 64, 0)
        for invalid, words in (
            ("inputs", (9, 2, 4, 8) + outputs),  # Later member also claims ownership.
            ("inputs", (1, 2, 4, 0) + outputs),  # Unclaimed zero row.
            ("inputs", (0, 3, 4, 8) + outputs),  # Owner is not the first member.
            ("outputs", inputs + (1, 386, 4, 8, 16, 32, 64, 0)),  # A bit outside the bank.
            ("outputs", inputs + (1, 130, 132, 8, 16, 32, 64, 0)),  # Overlapping groups.
        ):
            with self.subTest(words=words):
                requests, replies = zip(*v0104_link_exchanges(words), strict=True)
                result = self.exchange(replies, options=("--links-json",), requests=requests)
                self.assertEqual(result.returncode, 0, result.stderr)
                groups = json.loads(result.stdout)
                self.assertTrue(all(row["state"] == "unknown" and row["owner"] is None and row["members"] == []
                                    for row in groups[invalid]))
                confirmed = groups["outputs" if invalid == "inputs" else "inputs"]
                self.assertEqual({row["state"] for row in confirmed}, {"linked", "independent"})

    def test_v0104_link_groups_reject_the_shortened_final_block(self):
        for firmware in ("DSP408 V0104", "DSP408 V0104P"):
            with self.subTest(firmware=firmware):
                requests, replies = zip(*v0104_link_exchanges(short_final=True, firmware=firmware), strict=True)
                result = self.exchange(replies, options=("--links-json",), requests=requests)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("unexpected block reply length", result.stderr)

    def test_fir408_invalid_link_bank_preserves_independent_channels_in_the_other_bank(self):
        words = (9, 2, 4, 8, 1, 2, 4, 8, 16, 32, 64, 128)
        requests, replies = zip(*fir408_link_exchanges("FIR408 V0113P", words), strict=True)
        result = self.exchange(replies, options=("--links-json",), requests=requests)
        self.assertEqual(result.returncode, 0, result.stderr)
        groups = json.loads(result.stdout)
        self.assertEqual({row["state"] for row in groups["inputs"]}, {"unknown"})
        self.assertEqual({row["state"] for row in groups["outputs"]}, {"independent"})

    def test_fir408_link_groups_reject_incomplete_or_malformed_blocks(self):
        for firmware in FIR408_LINK_HANDSHAKES:
            exchanges = fir408_link_exchanges(firmware)
            for reply in (b"", v0104_block_response(0x1C, 48), v0104_block_response(0x1D, 50)):
                with self.subTest(firmware=firmware, reply=reply.hex()):
                    requests, replies = zip(*exchanges[:-1], (exchanges[-1][0], reply), strict=True)
                    result = self.exchange(replies, options=("--links-json",), requests=requests)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertIn("Channel links:", result.stderr)

    def test_link_groups_reject_other_firmware_before_reading_settings(self):
        for firmware in ("DSP408 V0104PX", "DSP408 V0104X", "dsp408 v0104", "DSP206 V0104X", "dsp204 v0104p",
                         "FIR408 V0114P", "FIR408 V0115", "FIR408 V0115PX", "fir408 v0113p"):
            with self.subTest(firmware=firmware):
                result = self.exchange(compact_v0104_handshake(firmware), options=("--links-json",))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                self.assertIn("Channel link reads require", result.stderr)

    def test_compact_crossovers_read_only_physical_channels(self):
        for model, count in ((204, 4), (206, 6)):
            indices = (2, 5, *range(6, 6 + 2 * count, 2))
            data = compact_crossover_data(count)
            for suffix in ("", "P"):
                identity = f"DSP{model} V0104{suffix}"
                for option in ("--crossovers", "--crossovers-json"):
                    with self.subTest(identity=identity, option=option):
                        result = self.exchange((*compact_v0104_handshake(identity),
                                                *compact_crossover_frames(data, indices)), options=(option,),
                                               requests=(*REQUESTS, *map(block_request, indices)))
                        self.assertEqual(result.returncode, 0, result.stderr)
                        names = ("InA", "InB", *(f"Out{i}" for i in range(1, count + 1)))
                        if option == "--crossovers":
                            self.assertEqual([line.split()[0] for line in result.stdout.splitlines()[1:]],
                                             [channel for channel in names for _ in range(2)])
                            continue
                        result = json.loads(result.stdout)
                        self.assertEqual(result["firmware"], identity)
                        self.assertEqual([row["channel"] for row in result["inputs"]], list(names[:2]))
                        self.assertEqual([row["channel"] for row in result["outputs"]], list(names[2:]))
                        for selector, row in enumerate(result["inputs"] + result["outputs"]):
                            for key, raw, mode in (("hp", 170 + selector, selector),
                                                   ("lp", 300 - selector, 20 - selector)):
                                self.assertEqual(row[key]["mode"], CROSSOVER_MODE_LABELS[mode])
                                self.assertAlmostEqual(row[key]["frequency_hz"],
                                                       1000 * 2 ** ((raw - 170) / 30), delta=0.005)

    def test_compact_crossover_rejects_short_block_or_invalid_last_mode(self):
        indices = (2, 5, 6, 8, 10, 12)
        data = compact_crossover_data(4)
        data[615] = 21
        for last, expected in ((configuration_frame(12, bytes(49)), "unexpected block reply length"),
                               (compact_crossover_frames(data, (12,))[0], "invalid raw crossover value")):
            with self.subTest(error=expected):
                result = self.exchange((*compact_v0104_handshake("DSP204 V0104P"),
                                        *compact_crossover_frames(data, indices[:-1]), last),
                                       options=("--crossovers-json",), requests=(*REQUESTS, *map(block_request, indices)))
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertIn(expected, result.stderr)

    def test_v0104_crossover_reads_reject_invalid_mode_or_incomplete_split_block(self):
        blocks = v0104_crossover_blocks()
        final = bytearray(blocks[0x1A][7:-3])
        final[27] = 21
        for end, changed in ((0x0E, bytes(49)), (0x1A, final)):
            with self.subTest(end=end):
                indices = [index for index in V0104_CROSSOVER_INDICES if index <= end]
                responses = [blocks[index] for index in indices[:-1]]
                responses.append(configuration_frame(end, changed))
                result = self.exchange(
                    (*V0104_RESPONSES, *responses), options=("--crossovers-json",),
                    requests=(*REQUESTS, *(block_request(index) for index in indices)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")
                message = "unexpected block reply length" if end == 0x0E else "invalid raw crossover value"
                self.assertIn(message, result.stderr)

    def test_crossovers_reject_invalid_last_output_without_partial_listing(self):
        for offset, value in ((46, b"\x2D\x01"), (49, b"\x15")):
            for structured in (False, True):
                with self.subTest(offset=offset, structured=structured):
                    result = self.read_crossovers({0x1A: block_fields(0x1A, (offset, value))}, structured)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertEqual(result.stdout, "")

    def read_fir(self, changed=None, external=False):
        blocks = BLOCKS | (changed or {})
        indices = FIR_BLOCK_INDICES + (FIR_FILENAME_BLOCK_INDICES if external else ())
        return self.exchange(
            (*RESPONSES, *(blocks[index] for index in indices)),
            options=("--fir",),
            requests=(*REQUESTS, *(block_request(index) for index in indices)),
        )

    def test_fir_reads_split_generator_records_without_fetching_file_names(self):
        result = self.read_fir({
            # Out1 splits after HP; Out7 splits after LP.
            0x0B: block_fields(0x0B, (46, bytes.fromhex("03 03 00 00"))),
            0x0C: block_fields(0x0C, (0, bytes.fromhex("2C 01 08 00"))),
            0x0E: block_fields(0x0E, (4, bytes.fromhex("01 01 00 00 2C 01 00 00"))),
            0x10: block_fields(0x10, (12, bytes.fromhex("02 02 00 00 2C 01 01 00"))),
            0x18: block_fields(0x18, (44, bytes.fromhex("02 06 2C 01 2C 01"))),
            0x19: block_fields(0x19, (0, bytes.fromhex("18 00"))),
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "DSP: FIR408 V0113P",
            "Out1 FIR Type bandpass Window hamming HP 19.69 Hz LP 20158.74 Hz Taps 512",
            "Out2 FIR Type lowpass Window 0x01 HP 19.69 Hz LP 20158.74 Hz Taps 256",
            "Out3 FIR Type highpass Window 0x02 HP 19.69 Hz LP 20158.74 Hz Taps 288",
            "Out4 FIR Type bypass",
            "Out5 FIR Type bypass",
            "Out6 FIR Type bypass",
            "Out7 FIR Type highpass Window sinc HP 20158.74 Hz LP 20158.74 Hz Taps 1024",
            "Out8 FIR Type bypass",
        ])

    def test_fir_reads_external_name_across_the_short_final_block(self):
        result = self.read_fir({
            0x0B: block_fields(0x0B, (46, bytes.fromhex("04 06 6E 00"))),
            0x0C: block_fields(0x0C, (0, bytes.fromhex("2C 01 00 00"))),
            0x0E: block_fields(0x0E, (4, bytes.fromhex("01 03 00 00 2C 01 08 00"))),
            0x1B: block_fields(0x1B, (2, bytes.fromhex("04 06 6E 00 2C 01 00 02"))),
            0x1E: block_fields(0x1E, (48, b"fi")),
            0x1F: block_fields(0x1F, (0, b"r_512_")),
        }, external=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            "DSP: FIR408 V0113P",
            "Out1 FIR Type external Taps 0 File Out1File",
            "Out2 FIR Type lowpass Window hamming HP 19.69 Hz LP 20158.74 Hz Taps 512",
            *(f"Out{output} FIR Type bypass" for output in range(3, 8)),
            "Out8 FIR Type external Taps 512 File fir_512_",
        ])

    def test_fir_rejects_malformed_generator_data_without_partial_output(self):
        for record in ("05 06 00 00 2C 01 08 00", "01 06 00 00 2C 01 19 00"):
            with self.subTest(record=record):
                result = self.read_fir({0x1B: block_fields(0x1B, (2, bytes.fromhex(record)))})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_fir_rejects_incomplete_external_name_block_without_partial_output(self):
        last = BLOCKS[0x1F]
        short = with_checksum(last[:4] + b"\x07" + last[5:12] + last[-3:-1])
        result = self.read_fir({
            0x1B: block_fields(0x1B, (2, bytes.fromhex("04 06 6E 00 2C 01 00 02"))),
            0x1F: short,
        }, external=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_fir_requires_fir408_v0113p(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=("--fir",))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_fir_window_decodes_the_first_recorded_window(self):
        result = self.exchange((*RESPONSES, FIR_WINDOW_0_RESPONSE), fragment=True,
                               options=("--fir-window", "iNa", "0"),
                               requests=(*REQUESTS, FIR_WINDOW_0_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "channel": "InA", "window": 0, "first_tap": 0,
            "coefficients": [1.0, 0.5] + [0.0] * 11,
        })

    def test_fir_window_decodes_only_five_coefficients_in_the_last_window(self):
        result = self.exchange((*RESPONSES, FIR_WINDOW_39_RESPONSE),
                               options=("--fir-window", "InA", "39"),
                               requests=(*REQUESTS, FIR_WINDOW_39_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "channel": "InA", "window": 39, "first_tap": 507,
            "coefficients": [0.0] * 5,
        })

    def test_fir_window_preserves_small_finite_coefficients_as_json_numbers(self):
        request = bytes.fromhex("10 02 00 01 04 56 00 26 00 10 03 74")
        data = struct.pack("<13f", -0.123456789, 2 ** -149, 1.23456789e-7, -0.0, *range(9))
        response = with_checksum(FIR_WINDOW_0_RESPONSE[:7] + b"\x00\x26" + data + b"\x10\x03")
        result = self.exchange((*RESPONSES, response), options=("--fir-window", "InA", "38"),
                               requests=(*REQUESTS, request))
        self.assertEqual(result.returncode, 0, result.stderr)
        window = json.loads(result.stdout)
        self.assertEqual(window["first_tap"], 494)
        self.assertTrue(all(type(value) in (int, float) for value in window["coefficients"]))
        self.assertEqual(struct.pack("<13f", *window["coefficients"]), data)

    def test_fir_window_skips_other_selectors_and_indices(self):
        other_selector = with_checksum(FIR_WINDOW_39_RESPONSE[:6] + b"\x01" +
                                       FIR_WINDOW_39_RESPONSE[7:-1])
        reversed_index = with_checksum(FIR_WINDOW_39_RESPONSE[:7] + b"\x27\x00" +
                                       FIR_WINDOW_39_RESPONSE[9:-1])
        duplicates = other_selector + reversed_index + FIR_WINDOW_0_RESPONSE
        for matching, response in ((True, duplicates + FIR_WINDOW_39_RESPONSE),
                                   (False, duplicates)):
            with self.subTest(matching=matching):
                result = self.exchange((*RESPONSES, response),
                                       options=("--fir-window", "InA", "39"),
                                       requests=(*REQUESTS, FIR_WINDOW_39_REQUEST))
                if matching:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(json.loads(result.stdout)["coefficients"], [0.0] * 5)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")

    def test_fir_window_rejects_invalid_coefficient_frames_without_json(self):
        short_body = with_checksum(FIR_WINDOW_0_RESPONSE[:4] + b"\x37" +
                                   FIR_WINDOW_0_RESPONSE[5:-4] + b"\x10\x03")
        long_body = with_checksum(FIR_WINDOW_0_RESPONSE[:4] + b"\x39" +
                                  FIR_WINDOW_0_RESPONSE[5:-3] + b"\x00\x10\x03")
        for fault, response in (
            ("bad checksum", FIR_WINDOW_0_RESPONSE[:-1] + b"\x00"),
            ("short body", short_body),
            ("long body", long_body),
            ("all FF", with_checksum(FIR_WINDOW_0_RESPONSE[:9] + b"\xff" * 52 + b"\x10\x03")),
            ("NaN", with_checksum(FIR_WINDOW_0_RESPONSE[:57] + b"\x00\x00\xc0\x7f\x10\x03")),
            ("infinity", with_checksum(FIR_WINDOW_0_RESPONSE[:57] + b"\x00\x00\x80\xff\x10\x03")),
        ):
            with self.subTest(fault=fault):
                result = self.exchange((*RESPONSES, response),
                                       options=("--fir-window", "InA", "0"),
                                       requests=(*REQUESTS, FIR_WINDOW_0_REQUEST))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_fir_window_rejects_partial_padding_or_nonfinite_last_coefficient(self):
        missing_padding = with_checksum(FIR_WINDOW_39_RESPONSE[:-4] + b"\x00\x10\x03")
        invalid_tap = with_checksum(FIR_WINDOW_39_RESPONSE[:25] + b"\xff" * 4 +
                                    FIR_WINDOW_39_RESPONSE[29:-1])
        for fault, response in (("missing padding", missing_padding), ("nonfinite tap", invalid_tap)):
            with self.subTest(fault=fault):
                result = self.exchange((*RESPONSES, response),
                                       options=("--fir-window", "InA", "39"),
                                       requests=(*REQUESTS, FIR_WINDOW_39_REQUEST))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_fir_window_rejects_other_firmware_before_reading_coefficients(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]),
                               options=("--fir-window", "InA", "0"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_fir_window_rejects_invalid_arguments_before_connecting(self):
        for channel, index in (("InB", "0"), ("Out1", "0"), ("InA", "-1"),
                               ("InA", "40"), ("InA", "1.5")):
            with self.subTest(channel=channel, index=index), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + ["--fir-window", channel, index, BIND, port],
                                        text=True, capture_output=True, timeout=6)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_fir_windows_reads_512_coefficients_in_one_session(self):
        taps = [(-1) ** tap * (tap + 0.125) / 257 for tap in range(512)]
        taps[240:243] = [-0.0, 2 ** -149, -1.23456789e-7]
        data = struct.pack("<512f", *taps)
        windows = [fir_window_response(index, data[52 * index:52 * (index + 1)])
                   for index in range(40)]
        wrong_index = fir_window_response(18, struct.pack("<13f", *range(13)))
        windows[17] = windows[16] + wrong_index + windows[17]
        requests = tuple(fir_window_request(index) for index in range(40))
        result = self.exchange((*RESPONSES, *windows), options=("--fir-windows", "iNa"),
                               requests=(*REQUESTS, *requests))

        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(set(report), {"channel", "coefficients"})
        self.assertEqual(report["channel"], "InA")
        self.assertEqual(len(report["coefficients"]), 512)
        self.assertTrue(all(type(value) in (int, float) for value in report["coefficients"]))
        self.assertEqual(struct.pack("<512f", *report["coefficients"]), data)

    def test_out8_fir_windows_returns_only_the_512_taps_in_its_bank_slice(self):
        result = self.exchange(
            (*RESPONSES, *fir_out8_readback(FIR_IMPORT_TAPS)),
            options=("--fir-windows", "oUt8"), requests=(*REQUESTS, *FIR_OUT8_WINDOW_REQUESTS),
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(set(report), {"channel", "coefficients"})
        self.assertEqual(report["channel"], "Out8")
        self.assertEqual(len(report["coefficients"]), 512)
        self.assertEqual(struct.pack("<512f", *report["coefficients"]),
                         struct.pack("<512f", *FIR_IMPORT_TAPS))

    def test_out8_fir_windows_rejects_a_missing_first_tap(self):
        first = bytearray(fir_out8_readback(FIR_IMPORT_TAPS)[0][:-1])
        first[37:41] = b"\xff" * 4  # Slot 7 of window 1181 is the first Out8 tap.
        result = self.exchange(
            (*RESPONSES, with_checksum(first)), options=("--fir-windows", "Out8"),
            requests=(*REQUESTS, FIR_OUT8_WINDOW_REQUESTS[0]),
        )

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_windows_stops_on_invalid_frame_without_json(self):
        data = struct.pack("<13f", *range(13))
        bad_checksum = fir_window_response(38, data)
        bad_tail = fir_window_response(39, data[:20] + b"\xff" * 31 + b"\x00")
        nan_tap = fir_window_response(29, data[:-4] + struct.pack("<f", float("nan")))
        infinite_tap = fir_window_response(39, data[:16] + struct.pack("<f", float("inf")))

        for fault, index, response in (
            ("bad checksum", 38, bad_checksum[:-1] + bytes([bad_checksum[-1] ^ 1])),
            ("truncated frame", 17, fir_window_response(17, data)[:-3]),
            ("bad tail", 39, bad_tail),
            ("nonfinite middle tap", 29, nan_tap),
            ("nonfinite last tap", 39, infinite_tap),
        ):
            with self.subTest(fault=fault):
                windows = [fir_window_response(previous, data) for previous in range(index)]
                requests = tuple(fir_window_request(window) for window in range(index + 1))
                result = self.exchange((*RESPONSES, *windows, response),
                                       options=("--fir-windows", "InA"), requests=(*REQUESTS, *requests))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_windows_rejects_other_firmware_before_reading_coefficients(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=("--fir-windows", "InA"))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_inb_fir_import_replays_verified_descending_frames_and_shared_windows(self):
        # The V0113P capture has an impulse at tap 255, starting at global tap 2048.
        taps = tuple(float(index == 255) for index in range(512))
        name = "fir_512_"
        writes = tuple(fir_import_requests(taps, name, channel="InB"))
        windows = fir_shared_window_readback(taps, 157, b"\xff" * 28, b"\xff" * 4)
        requests = tuple(fir_window_request(window) for window in range(157, 197))
        saved_name = block_fields(0x1D, (18, name.encode("ascii")))
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *windows, saved_name),
            options=("--import-fir", "InB", name, "-"), input_text="\n".join(map(str, taps)),
            requests=(*REQUESTS, *writes, *requests, FIR_IMPORT_NAME_REQUEST),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(name, result.stdout)

    def test_fir_windows_rejects_inc_before_connecting(self):
        with socket.socket() as server:
            server.bind((BIND, 0))
            server.listen(1)
            server.setblocking(False)
            port = str(server.getsockname()[1])
            result = subprocess.run(RUNNER + ["--fir-windows", "InC", BIND, port],
                                    text=True, capture_output=True, timeout=6)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertEqual(result.stdout, "")
            with self.assertRaises(BlockingIOError):
                server.accept()

    def test_fir_import_writes_and_confirms_the_coefficients_and_name_in_one_session(self):
        name = "Test512"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name))
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *fir_import_readback(FIR_IMPORT_TAPS),
             fir_import_name_response(name)),
            options=("--import-fir", "InA", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_IMPORT_READ_REQUESTS, FIR_IMPORT_NAME_REQUEST),
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(name, result.stdout)
        self.assertIn("512", result.stdout)

    def test_out8_fir_import_succeeds_after_reading_taps_type_count_and_name(self):
        name = "Out8New"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name, channel="Out8"))
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *fir_out8_readback(FIR_IMPORT_TAPS, blank_neighbors=True),
             *fir_out8_metadata(name)),
            options=("--import-fir", "Out8", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_OUT8_WINDOW_REQUESTS, *FIR_OUT8_METADATA_REQUESTS),
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        for text in ("Out8", name, "512"):
            self.assertIn(text, result.stdout)

    def test_fir_import_stops_at_the_write_that_receives_an_invalid_ack(self):
        name = "Test_A12"
        oversized_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        bad_checksum_ack = ACK[:-1] + b"\x01"
        for channel in ("InA", "InB", "Out8"):
            writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name, channel=channel))
            for step, ack in ((0, oversized_ack), (20, bad_checksum_ack), (len(writes) - 1, oversized_ack)):
                with self.subTest(channel=channel, step=step):
                    result = self.exchange(
                        (*RESPONSES, *([ACK] * step), ack),
                        options=("--import-fir", channel, name, "-"), input_text=FIR_IMPORT_TEXT,
                        requests=(*REQUESTS, *writes[:step + 1]),
                    )
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertEqual(result.stdout, "")

    def test_fir_import_does_not_use_a_duplicate_begin_ack_for_the_first_chunk(self):
        name = "Test_A12"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name))
        invalid_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        result = self.exchange(
            (*RESPONSES, ACK + ACK, invalid_ack),
            options=("--import-fir", "InA", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes[:2]),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_import_rejects_one_float32_bit_difference_in_the_last_tap(self):
        name = "Test_A12"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name))
        windows = fir_import_readback(FIR_IMPORT_TAPS)
        last = bytearray(windows[-1][:-1])
        last[25] ^= 1  # First byte of the fifth little-endian float32 in window 39.
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *windows[:-1], with_checksum(last)),
            options=("--import-fir", "InA", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_IMPORT_READ_REQUESTS),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_out8_fir_import_rejects_one_float32_bit_difference_in_the_last_tap(self):
        name = "Out8New"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name, channel="Out8"))
        windows = fir_out8_readback(FIR_IMPORT_TAPS)
        last = bytearray(windows[-1][:-1])
        last[53] ^= 1  # Slot 11 of window 1220 contains tap 511, followed by a neighbor.
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *windows[:-1], with_checksum(last)),
            options=("--import-fir", "Out8", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_OUT8_WINDOW_REQUESTS),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_out8_fir_import_rejects_mismatching_metadata_after_tap_readback(self):
        name = "Out8New"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name, channel="Out8"))
        windows = fir_out8_readback(FIR_IMPORT_TAPS)
        for fault, metadata in (
            ("wrong FIR type", fir_out8_metadata(name, fir_type=3)[:1]),
            ("generated tap index", fir_out8_metadata(name, tap_count=8)[:1]),
            ("wrong filename in first block", fir_out8_metadata("But8New")),
            ("wrong filename in final block", fir_out8_metadata("Out8Old")),
        ):
            with self.subTest(fault=fault):
                result = self.exchange(
                    (*RESPONSES, *([ACK] * len(writes)), *windows, *metadata),
                    options=("--import-fir", "Out8", name, "-"), input_text=FIR_IMPORT_TEXT,
                    requests=(*REQUESTS, *writes, *FIR_OUT8_WINDOW_REQUESTS,
                              *FIR_OUT8_METADATA_REQUESTS[:len(metadata)]),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_import_rejects_mismatching_name_after_successful_coefficient_readback(self):
        name = "Test_A12"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name))
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *fir_import_readback(FIR_IMPORT_TAPS),
             fir_import_name_response("Test_A13")),
            options=("--import-fir", "InA", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_IMPORT_READ_REQUESTS, FIR_IMPORT_NAME_REQUEST),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_import_does_not_accept_a_nonprintable_name_byte_as_a_question_mark(self):
        name = "Test?"
        writes = tuple(fir_import_requests(FIR_IMPORT_TAPS, name))
        actual_name = block_fields(0x1D, (10, b"Test\x7f   "))
        result = self.exchange(
            (*RESPONSES, *([ACK] * len(writes)), *fir_import_readback(FIR_IMPORT_TAPS), actual_name),
            options=("--import-fir", "InA", name, "-"), input_text=FIR_IMPORT_TEXT,
            requests=(*REQUESTS, *writes, *FIR_IMPORT_READ_REQUESTS, FIR_IMPORT_NAME_REQUEST),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_import_requires_supported_firmware_before_writing(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange(
            (RESPONSES[0], identity, RESPONSES[2]),
            options=("--import-fir", "InA", "Test_A12", "-"), input_text=FIR_IMPORT_TEXT,
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_import_rejects_invalid_input_before_connecting(self):
        missing_tap = " ".join(FIR_IMPORT_TOKENS[:-1])
        invalid = [
            ("short input", "InA", "Test_A12", missing_tap),
            ("extra tap", "InA", "Test_A12", FIR_IMPORT_TEXT + "0"),
            ("garbage at end", "InA", "Test_A12", FIR_IMPORT_TEXT + "oops"),
            ("unsupported input", "InC", "Test_A12", FIR_IMPORT_TEXT),
            ("unsupported output", "Out2", "Test_A12", FIR_IMPORT_TEXT),
            ("empty name", "InA", "", FIR_IMPORT_TEXT),
            ("non-ASCII name", "InA", "Caf\u00e9", FIR_IMPORT_TEXT),
            ("overlong name", "InA", "Test_A123", FIR_IMPORT_TEXT),
        ]
        for token in ("nan", "inf", "-inf", "1e40", "0x1p0", "1e", "0\x00"):
            invalid.append((repr(token), "InA", "Test_A12", f"{missing_tap} {token}"))

        with socket.socket() as server:
            server.bind((BIND, 0))
            server.listen(1)
            server.setblocking(False)
            port = str(server.getsockname()[1])
            for fault, channel, name, input_text in invalid:
                with self.subTest(fault=fault):
                    result = subprocess.run(
                        RUNNER + ["--import-fir", channel, name, "-", BIND, port],
                        input=input_text, text=True, capture_output=True, timeout=6,
                    )
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertEqual(result.stdout, "")
                    with self.assertRaises(BlockingIOError):
                        server.accept()

    def test_fir_mode_reads_the_selected_outputs_active_signal_path(self):
        for output, block, offset in (("Out1", 0x0B, 36), ("Out8", 0x1A, 42)):
            for mode, raw in (("iir", 0), ("fir", 1)):
                with self.subTest(output=output, mode=mode):
                    result = self.exchange(
                        (*RESPONSES, block_changed(block, offset, raw)),
                        options=("--fir-mode", output), requests=(*REQUESTS, block_request(block)),
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.splitlines(), [
                        "DSP: FIR408 V0113P", f"{output} FIR/IIR {mode}",
                    ])

    def test_fir_mode_rejects_unknown_raw_value_without_stdout(self):
        result = self.exchange(
            (*RESPONSES, block_changed(0x1A, 42, 2)),
            options=("--fir-mode", "Out8"), requests=(*REQUESTS, block_request(0x1A)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_mode_write_sends_exact_frame_and_verifies_only_the_selected_output(self):
        for output, mode, request, block, offset, raw in (
            ("Out1", "fir", OUT1_FIR_MODE_REQUEST, 0x0B, 36, 1),
            ("Out8", "iir", OUT8_IIR_MODE_REQUEST, 0x1A, 42, 0),
        ):
            with self.subTest(output=output, mode=mode):
                result = self.exchange(
                    (*RESPONSES, ACK, block_changed(block, offset, raw)),
                    options=("--set-fir-mode", output, mode),
                    requests=(*REQUESTS, request, block_request(block)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{output} FIR/IIR {mode}", result.stdout)
                self.assertIn("confirmed", result.stdout)

    def test_fir_mode_uses_the_measured_locations_for_the_middle_outputs(self):
        for output, index, block, offset in (
            ("Out2", 5, 0x0D, 44), ("Out3", 6, 0x10, 2), ("Out4", 7, 0x12, 10),
            ("Out5", 8, 0x14, 18), ("Out6", 9, 0x16, 26), ("Out7", 10, 0x18, 34),
        ):
            with self.subTest(output=output):
                readback = block_changed(block, offset, 1)
                request = with_checksum(bytes.fromhex("10 02 00 01 03 4C") + bytes((index, 1, 0x10, 3)))
                result = self.exchange((*RESPONSES, ACK, readback), options=("--set-fir-mode", output, "fir"),
                                       requests=(*REQUESTS, request, block_request(block)))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{output} FIR/IIR fir", result.stdout)
                result = self.exchange((*RESPONSES, readback), options=("--fir-mode-json", output),
                                       requests=(*REQUESTS, block_request(block)))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), {"firmware": "FIR408 V0113P", "channel": output, "mode": "fir"})

    def test_fir_mode_write_rejects_mismatching_readback(self):
        result = self.exchange(
            (*RESPONSES, ACK, block_changed(0x0B, 36, 0)),
            options=("--set-fir-mode", "Out1", "fir"),
            requests=(*REQUESTS, OUT1_FIR_MODE_REQUEST, block_request(0x0B)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_mode_write_requires_exact_ack_before_readback(self):
        bad_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        result = self.exchange(
            (*RESPONSES, bad_ack), options=("--set-fir-mode", "Out1", "fir"),
            requests=(*REQUESTS, OUT1_FIR_MODE_REQUEST),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_mode_commands_require_fir408_v0113p(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--fir-mode", "Out1"), ("--set-fir-mode", "Out8", "iir")):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_mode_commands_reject_invalid_arguments_before_connecting(self):
        for options in (
            ("--fir-mode", "Out9"), ("--fir-mode", "InA"),
            ("--set-fir-mode", "InD", "fir"), ("--set-fir-mode", "Out8", "external"),
        ):
            with self.subTest(options=options), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                        capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_fir_generator_write_matches_the_archived_out2_probe(self):
        record = bytes.fromhex("02 06 6E 00 2C 01 08 00")
        result = self.exchange(
            (*RESPONSES, ACK, block_fields(0x0E, (4, record))), options=OUT2_FIR_OPTIONS,
            requests=(*REQUESTS, OUT2_FIR_REQUEST, block_request(0x0E)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("FIR-Generator", result.stdout)
        self.assertIn("confirmed", result.stdout)

    def test_fir_generator_write_confirms_out1_record_across_two_blocks(self):
        result = self.exchange(
            (*RESPONSES, ACK, block_fields(0x0B, (46, bytes.fromhex("03 01 00 00"))),
             block_fields(0x0C, (0, bytes.fromhex("2C 01 18 00")))),
            options=OUT1_FIR_OPTIONS,
            requests=(*REQUESTS, OUT1_FIR_REQUEST, block_request(0x0B), block_request(0x0C)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("confirmed", result.stdout)

    def test_fir_generator_write_maps_window_names_and_raw_codes_for_out8(self):
        for window, code in (
            ("rect", 0x00), ("0x01", 0x01), ("0x02", 0x02), ("hamming", 0x03),
            ("blackman", 0x04), ("sine", 0x05), ("sinc", 0x06), ("nuttall", 0x07),
            ("kaiser", 0x08), ("blackman-nuttall", 0x09), ("blackman-harris", 0x0A),
        ):
            with self.subTest(window=window):
                record = b"\x01" + bytes([code]) + bytes.fromhex("00 00 2C 01 00 00")
                request = with_checksum(bytes.fromhex("10 02 00 01 0A 4B 0B") + record + b"\x10\x03")
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(0x1B, (2, record))),
                    options=("--set-fir-generator", "Out8", "lowpass", window, "19.6875", "20160", "256"),
                    requests=(*REQUESTS, request, block_request(0x1B)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("confirmed", result.stdout)

    def test_fir_generator_bypass_writes_the_supplied_generator_fields(self):
        record = bytes.fromhex("00 03 1F 00 2C 01 01 00")
        request = with_checksum(bytes.fromhex("10 02 00 01 0A 4B 05") + record + b"\x10\x03")
        result = self.exchange(
            (*RESPONSES, ACK, block_fields(0x0E, (4, record))),
            options=("--set-fir-generator", "Out2", "bypass", "hamming", "40", "20160", "288"),
            requests=(*REQUESTS, request, block_request(0x0E)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("confirmed", result.stdout)

    def test_fir_generator_write_rejects_each_mismatched_readback_byte(self):
        for offset in range(8):
            with self.subTest(offset=offset):
                record = bytearray.fromhex("03 01 00 00 2C 01 18 00")
                record[offset] ^= 1
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(0x0B, (46, record[:4])),
                     block_fields(0x0C, (0, record[4:]))),
                    options=OUT1_FIR_OPTIONS,
                    requests=(*REQUESTS, OUT1_FIR_REQUEST, block_request(0x0B), block_request(0x0C)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_generator_write_requires_exact_ack_before_readback(self):
        for ack in (b"", ACK[:-1] + b"\x01",
                    with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
            with self.subTest(ack=ack.hex()):
                result = self.exchange(
                    (*RESPONSES, ack), options=OUT2_FIR_OPTIONS,
                    requests=(*REQUESTS, OUT2_FIR_REQUEST),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_generator_write_requires_fir408_v0113p(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=OUT2_FIR_OPTIONS)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_fir_generator_write_rejects_invalid_arguments_before_connecting(self):
        for index, invalid in (
            (1, "InA"), (1, "Out3"), (1, "Out7"), (1, "Out9"),
            (2, "external"), (2, "4"), (3, "0x0B"), (3, "unknown"),
            (4, "19.68"), (4, "NaN"), (5, "20160.01"), (5, "250Hz"),
            (6, "255"), (6, "257"), (6, "288.0"), (6, "1056"),
        ):
            with self.subTest(index=index, invalid=invalid), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                options = list(OUT2_FIR_OPTIONS)
                options[index] = invalid
                result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                        capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_compact_crossover_writes_only_selected_pass_with_native_selector(self):
        for identity, count, name, address, block, bank, request in (
            ("DSP204 V0104", 4, "InB", 282, 5, (3, 5), bytes.fromhex("32 01 aa 00 14")),
            ("DSP206 V0104P", 6, "Out6", 810, 16, (7, 9, 11, 13, 15, 17), bytes.fromhex("31 07 aa 00 14")),
        ):
            with self.subTest(firmware=identity):
                hp = request[0] == 0x32
                before = compact_crossover_data(count)
                after = bytearray(before)
                struct.pack_into("<H", after, address + (0 if hp else 2), 170)
                after[address + (4 if hp else 5)] = 20
                indices = (*bank, block) if block not in bank else bank
                frames = (*compact_v0104_handshake(identity), *compact_crossover_frames(before, indices), ACK,
                          *compact_crossover_frames(after, indices))
                reads = tuple(map(block_request, indices))
                result = self.exchange(frames, options=("--set-crossover-json", name, "hp" if hp else "lp", "1000", "lr48"),
                                       requests=(*REQUESTS, *reads, with_checksum(b"\x10\x02\x00\x01\x05" + request + b"\x10\x03"), *reads))
                self.assertEqual(result.returncode, 0, result.stderr)
                reply = json.loads(result.stdout)
                self.assertEqual(reply["readback"]["channel"], name)
                self.assertEqual(reply["readback"]["hp" if hp else "lp"], {"frequency_hz": 1000, "mode": "lr48"})

    def test_compact_crossover_writes_require_independent_physical_channel(self):
        identity = compact_v0104_handshake("DSP204 V0104P")
        data = compact_crossover_data(4)
        struct.pack_into("<H", data, 394, 3)
        struct.pack_into("<H", data, 494, 0)
        bank = (7, 9, 11, 13)
        frames = (*identity, *compact_crossover_frames(data, bank))
        for name in ("Out1", "Out2"):
            with self.subTest(channel=name):
                result = self.exchange(frames, options=("--set-crossover", name, "hp", "60", "lr24"),
                                       requests=(*REQUESTS, *map(block_request, bank)))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("independent", result.stderr)
                self.assertEqual(result.stdout, "")
        result = self.exchange(identity, options=("--set-crossover", "Out5", "hp", "60", "lr24"))
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("physical channel", result.stderr)

    def test_compact_crossover_write_detects_mismatched_companion_or_changed_links(self):
        identity = compact_v0104_handshake("DSP204 V0104")
        before = compact_crossover_data(4)
        indices = (3, 5, 2)
        reads = tuple(map(block_request, indices))
        command = with_checksum(bytes.fromhex("10 02 00 01 05 32 00 AA 00 14 10 03"))
        for offset in (147, 154):
            with self.subTest(changed_offset=offset):
                after = bytearray(before)
                after[146] = 20
                after[offset] ^= 1
                result = self.exchange((*identity, *compact_crossover_frames(before, indices), ACK,
                                        *compact_crossover_frames(after, indices)),
                                       options=("--set-crossover", "InA", "hp", "1000", "lr48"),
                                       requests=(*REQUESTS, *reads, command, *reads))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_text_crossover_checks_the_entire_output_bank_before_and_after_write(self):
        linked = list(FIR_OUTPUT_LINK_REPLIES)
        linked[0] = block_fields(13, (24, b"\x03\x00"))
        linked[1] = block_fields(15, (32, b"\x00\x00"))
        changed = list(FIR_OUTPUT_LINK_REPLIES)
        # Out2 remains independent when the last two outputs form a new group.
        changed[6] = block_fields(26, (22, b"\xC0\x00"))
        changed[7] = block_fields(28, (30, b"\x00\x00"))
        reads = (block_request(13), block_request(14))
        for scenario, responses, requests, status, message in (
            ("linked follower", linked, FIR_OUTPUT_LINK_REQUESTS, 7, "independent channel"),
            ("new group during write", (*FIR_OUTPUT_LINK_REPLIES, BLOCKS[13], BLOCKS[14], ACK, *changed),
             (*FIR_OUTPUT_LINK_REQUESTS, *reads, OUT2_HP_REQUEST, *FIR_OUTPUT_LINK_REQUESTS), 1, "links changed"),
        ):
            with self.subTest(scenario=scenario):
                result = self.exchange((*RESPONSES, *responses), options=OUT2_HP_OPTIONS, requests=(*REQUESTS, *requests))
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertIn(message, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_crossover_hp_write_preserves_q_in_the_split_out2_record(self):
        before = block_changed(0x0E, 3, 0x0B)
        after = block_fields(0x0E, (0, b"\x13"), (3, b"\x0B"))
        reads = (block_request(0x0D), block_request(0x0E))
        result = self.exchange(
            (*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, BLOCKS[0x0D], before, ACK, *FIR_OUTPUT_LINK_REPLIES,
             block_fields(0x0D, (46, b"\x1F\x00")), after),
            options=OUT2_HP_OPTIONS,
            requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, *reads, OUT2_HP_REQUEST, *FIR_OUTPUT_LINK_REQUESTS, *reads),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out2 HP Frequency 40.29 Hz Mode bs48", " ".join(result.stdout.split()))

    def test_crossover_writes_accept_frequency_endpoints_and_verify_the_selected_pair(self):
        for options, request, indices, before, after, expected in (
            (("--set-crossover", "Out1", "hp", "19.6875", "lr48"),
             bytes.fromhex("10 02 00 01 06 32 04 00 00 14 10 10 03 34"),
             (0x0B,), (BLOCKS[0x0B],), (block_fields(0x0B, (38, bytes.fromhex("00 00 48 00 14 0F"))),),
             "Out1 HP Frequency 19.69 Hz Mode lr48"),
            (OUT8_LP_OPTIONS, OUT8_LP_REQUEST, (0x1A, 0x1B),
             (BLOCKS[0x1A], block_fields(0x1B, (0, b"\x07\x12"))),
             (block_fields(0x1A, (44, bytes.fromhex("58 00 2C 01 0A 00"))),
              block_fields(0x1B, (0, b"\x07\x12"))),
             "Out8 LP Frequency 20158.74 Hz Mode bypass"),
        ):
            with self.subTest(options=options):
                reads = tuple(block_request(index) for index in indices)
                result = self.exchange(
                    (*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, *before, ACK, *FIR_OUTPUT_LINK_REPLIES, *after),
                    options=options,
                    requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, *reads, request, *FIR_OUTPUT_LINK_REQUESTS, *reads),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(expected, " ".join(result.stdout.split()))

    def test_v0104_crossover_write_verifies_inputs_and_split_outputs(self):
        for channel, name, pass_index, mode in ((3, "InD", 0, 6), (5, "Out2", 1, 0)):
            with self.subTest(channel=name):
                exchange = v0104_crossover_edit_exchange(channel, pass_index, 200, mode)
                requests, responses = zip(*exchange, strict=True)
                result = self.exchange(responses, requests=requests,
                                       options=("--set-crossover-json", name, "lp" if pass_index else "hp",
                                                "2000", CROSSOVER_MODE_LABELS[mode]))
                self.assertEqual(result.returncode, 0, result.stderr)
                readback = json.loads(result.stdout)["readback"]
                self.assertEqual(readback["channel"], name)
                self.assertEqual(readback["lp" if pass_index else "hp"],
                                 {"frequency_hz": 2000, "mode": CROSSOVER_MODE_LABELS[mode]})

    def test_v0104_crossover_rejects_a_linked_or_invalid_bank_before_the_setter(self):
        for channel, name, failure in ((0, "InA", "linked"), (1, "InB", "linked"),
                                       (4, "Out1", "linked"), (5, "Out2", "linked"),
                                       (5, "Out2", "invalid-bank")):
            with self.subTest(channel=name, failure=failure):
                requests, responses = zip(*v0104_crossover_edit_exchange(channel, 1, 200, 15, failure), strict=True)
                result = self.exchange(responses, requests=requests,
                                       options=("--set-crossover-json", name, "lp", "2000", "lr36"))
                self.assertEqual(result.returncode, 7, result.stderr)
                self.assertIn("independent channel", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_v0104_crossover_requires_its_ack_and_both_filters_and_the_bank(self):
        for failure, message in (("companion", "different raw values"), ("short-block", "readback failed"),
                                 ("changed-bank", "links changed"), ("foreign-ack", "ACK is missing or invalid")):
            with self.subTest(failure=failure):
                requests, responses = zip(*v0104_crossover_edit_exchange(5, 1, 200, 15, failure), strict=True)
                result = self.exchange(responses, requests=requests,
                                       options=("--set-crossover-json", "Out2", "lp", "2000", "lr36"))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(message, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_v0104p_crossover_writes_remain_unsupported(self):
        for firmware in ("DSP408 V0104P", "dsp408 v0104"):
            with self.subTest(firmware=firmware):
                result = self.exchange(compact_v0104_handshake(firmware),
                                       options=("--set-crossover", "Out2", "lp", "2000", "lr36"))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)

    def test_crossover_write_requires_the_block_with_q(self):
        result = self.exchange(
            (*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, BLOCKS[0x1A], BLOCKS[0x1C]), options=OUT8_LP_OPTIONS,
            requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, block_request(0x1A), block_request(0x1B)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_crossover_rejects_unsupported_stored_values_before_writing(self):
        reads = (block_request(0x1A), block_request(0x1B))
        for first, second, problem in (
            (BLOCKS[0x1A], block_changed(0x1B, 1, 37), "stored Q index 37"),
            (BLOCKS[0x1A], block_changed(0x1B, 1, 255), "stored Q index 255"),
            (block_changed(0x1A, 48, 21), BLOCKS[0x1B], "Out8 HP: invalid raw crossover"),
            (block_fields(0x1A, (44, b"\x2d\x01")), BLOCKS[0x1B], "Out8 HP: invalid raw crossover"),
        ):
            with self.subTest(problem=problem):
                result = self.exchange((*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, first, second), options=OUT8_LP_OPTIONS,
                                       requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, *reads))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(problem, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_crossover_write_requires_exact_ack_before_readback(self):
        reads = (block_request(0x0D), block_request(0x0E))
        for ack in (b"", ACK[:-1] + b"\x01",
                    with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
            with self.subTest(ack=ack.hex()):
                result = self.exchange((*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, BLOCKS[0x0D], BLOCKS[0x0E], ack), options=OUT2_HP_OPTIONS,
                                       requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, *reads, OUT2_HP_REQUEST))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("ACK", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_crossover_write_rejects_frequency_mode_or_q_mismatch(self):
        slope_before = block_fields(0x1B, (0, b"\x07\x12"))
        reads = (block_request(0x1A), block_request(0x1B))
        for field, filter_bytes, slope_after in (
            ("frequency", "2C 00 0A 00", slope_before),
            ("mode", "2C 01 0A 0A", slope_before),
            ("selected Q", "2C 01 0A 00", block_fields(0x1B, (0, b"\x07\x0A"))),
            ("other Q", "2C 01 0A 00", block_fields(0x1B, (0, b"\x0A\x12"))),
        ):
            with self.subTest(field=field):
                filter_after = block_fields(0x1A, (46, bytes.fromhex(filter_bytes)))
                result = self.exchange(
                    (*RESPONSES, *FIR_OUTPUT_LINK_REPLIES, BLOCKS[0x1A], slope_before, ACK, *FIR_OUTPUT_LINK_REPLIES, filter_after, slope_after),
                    options=OUT8_LP_OPTIONS,
                    requests=(*REQUESTS, *FIR_OUTPUT_LINK_REQUESTS, *reads, OUT8_LP_REQUEST, *FIR_OUTPUT_LINK_REQUESTS, *reads),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_crossover_commands_require_supported_firmware(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--crossovers",), OUT2_HP_OPTIONS):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_crossover_write_rejects_invalid_options_before_connecting(self):
        for options, error in (
            (("Out9", "hp", "40", "bw48"), r"channel|output"),
            (("Out2", "band", "40", "bw48"), r"hp|lp"),
            (("Out2", "hp", "40", "lr18"), r"[Mm]ode"),
            (("Out2", "hp", "19.68", "bw48"), r"Frequen"),
            (("Out2", "lp", "20160.01", "bypass"), r"Frequen"),
            (("Out2", "hp", "NaN", "bw48"), r"Frequen"),
            (("Out2", "hp", "40Hz", "bw48"), r"Frequen"),
        ):
            with self.subTest(options=options), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + ["--set-crossover", *options, BIND, port],
                                        text=True, capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertRegex(result.stderr, error)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def read_limiters(self, changed=None, structured=False):
        blocks = BLOCKS | (changed or {})
        return self.exchange(
            (*RESPONSES, *(blocks[index] for index in LIMITER_BLOCK_INDICES)),
            options=["--limiters-json" if structured else "--limiters"],
            requests=(*REQUESTS, *(block_request(index) for index in LIMITER_BLOCK_INDICES)),
        )

    def test_limiters_read_all_eight_saved_parameter_sets(self):
        result = self.read_limiters()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            *(
                f"Out{out} Limiter Threshold {db:.1f} dB Ratio 15 Attack 1 ms Release 1000 ms Knee 0 dB"
                for out, db in enumerate((-1, 7, 7, 7, -13, -13, -13, -13), start=1)
            ),
        ])

    def test_limiters_decode_both_bytes_of_the_split_record(self):
        result = self.read_limiters({
            0x0D: block_fields(0x0D, (8, bytes.fromhex("00 00 00 00 09 00 00 00 00 00"))),
            0x17: block_fields(0x17, (48, bytes.fromhex("04 01"))),
            0x18: block_fields(0x18, (0, bytes.fromhex("2B 01 CF 07 06 02 A1 00"))),
            0x1C: block_fields(0x1C, (14, bytes.fromhex("0F 00 E6 03 B7 0B 0C 00 DC 00"))),
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = [" ".join(line.split()) for line in result.stdout.splitlines()]
        self.assertEqual(rows[1], "Out1 Limiter Threshold -90.0 dB Ratio 0 Attack 1 ms Release 10 ms Knee 0 dB")
        self.assertEqual(rows[6], "Out6 Limiter Threshold -9.5 dB Ratio 260 Attack 300 ms Release 2000 ms Knee 518 dB")
        self.assertEqual(rows[8], "Out8 Limiter Threshold 20.0 dB Ratio 15 Attack 999 ms Release 3000 ms Knee 12 dB")

    def test_limiters_json_decodes_the_split_out6_record(self):
        result = self.read_limiters({
            0x17: block_fields(0x17, (48, bytes.fromhex("04 01"))),
            0x18: block_fields(0x18, (0, bytes.fromhex("2B 01 CF 07 06 02 A1 00"))),
        }, structured=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["firmware"], "FIR408 V0113P")
        self.assertEqual([row["channel"] for row in data["outputs"]], [f"Out{i}" for i in range(1, 9)])
        self.assertEqual(data["outputs"][5], {
            "channel": "Out6", "threshold_db": -9.5, "ratio": 260, "attack_ms": 300,
            "release_ms": 2000, "knee_db": 518,
        })

    def test_limiter_write_truncates_threshold_and_verifies_both_out6_blocks(self):
        # Include a stale block before the matching second block.
        first = block_fields(0x17, (48, bytes.fromhex("04 00")))
        second = block_fields(0x18, (0, bytes.fromhex("2B 01 CF 07 06 00 A1 00")))
        result = self.exchange(
            (*RESPONSES, ACK, first, first + second),
            options=OUT6_LIMITER_OPTIONS,
            requests=(*REQUESTS, OUT6_LIMITER_REQUEST, block_request(0x17), block_request(0x18)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out6 Limiter Threshold -9.5 dB Ratio 4 Attack 300 ms Release 2000 ms Knee 6 dB",
                      " ".join(result.stdout.split()))

    def test_limiter_write_verifies_out5_against_recorded_block(self):
        request = bytes.fromhex("10 02 00 01 0C 3F 08 0F 00 00 00 E7 03 00 00 9A 00 10 03 4A")
        result = self.exchange(
            (*RESPONSES, ACK, BLOCKS[0x15]),
            options=("--set-limiter", "Out5", "-13", "15", "1", "1000", "0"),
            requests=(*REQUESTS, request, block_request(0x15)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out5 Limiter Threshold -13.0 dB Ratio 15 Attack 1 ms Release 1000 ms Knee 0 dB",
                      " ".join(result.stdout.split()))

    def test_limiter_write_accepts_endpoints_and_reads_only_selected_block(self):
        for channel, fields, frame, index, offset, readback, expected in (
            ("Out1", ("-90", "0", "1", "10", "0"),
             "10 02 00 01 0C 3F 04 00 00 00 00 09 00 00 00 00 00 10 03 3E",
             0x0D, 8, "00 00 00 00 09 00 00 00 00 00",
             "Threshold -90.0 dB Ratio 0 Attack 1 ms Release 10 ms Knee 0 dB"),
            ("Out8", ("+20", "15", "999", "3000", "12"),
             "10 02 00 01 0C 3F 0B 0F 00 E6 03 B7 0B 0C 00 DC 00 10 03 BE",
             0x1C, 14, "0F 00 E6 03 B7 0B 0C 00 DC 00",
             "Threshold 20.0 dB Ratio 15 Attack 999 ms Release 3000 ms Knee 12 dB"),
        ):
            with self.subTest(channel=channel):
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(index, (offset, bytes.fromhex(readback)))),
                    options=("--set-limiter", channel, *fields),
                    requests=(*REQUESTS, bytes.fromhex(frame), block_request(index)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{channel} Limiter {expected}", " ".join(result.stdout.split()))

    def test_limiter_write_requires_exact_ack_before_readback(self):
        for ack in (b"", ACK[:-1] + b"\x01",
                    with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
            with self.subTest(ack=ack.hex()):
                result = self.exchange(
                    (*RESPONSES, ack),
                    options=OUT6_LIMITER_OPTIONS,
                    requests=(*REQUESTS, OUT6_LIMITER_REQUEST),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("ACK", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_limiter_write_rejects_any_mismatched_readback_field(self):
        for field, index, offset, value in (
            ("ratio", 0x17, 48, b"\x05"),
            ("ratio high byte", 0x17, 49, b"\x01"),
            ("attack high byte", 0x18, 1, b"\x02"),
            ("release high byte", 0x18, 3, b"\x08"),
            ("knee", 0x18, 4, b"\x07"),
            ("knee high byte", 0x18, 5, b"\x01"),
            ("threshold", 0x18, 6, b"\xA2"),
        ):
            with self.subTest(field=field):
                fields = {0x17: [(48, b"\x04\x00")],
                          0x18: [(0, bytes.fromhex("2B 01 CF 07 06 00 A1 00"))]}
                fields[index].append((offset, value))
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(0x17, *fields[0x17]), block_fields(0x18, *fields[0x18])),
                    options=OUT6_LIMITER_OPTIONS,
                    requests=(*REQUESTS, OUT6_LIMITER_REQUEST, block_request(0x17), block_request(0x18)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_limiter_write_requires_matching_block_number_and_length(self):
        first = block_fields(0x17, (48, b"\x04\x00"))
        short = with_checksum(bytes.fromhex("10 02 01 00 0A 24 18 2B 01 CF 07 06 00 A1 00 10 03"))
        for response in (first, short):
            with self.subTest(response=response.hex()):
                result = self.exchange(
                    (*RESPONSES, ACK, first, response),
                    options=OUT6_LIMITER_OPTIONS,
                    requests=(*REQUESTS, OUT6_LIMITER_REQUEST, block_request(0x17), block_request(0x18)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_limiter_commands_require_fir408_v0113p(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--limiters",), OUT6_LIMITER_OPTIONS):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_limiter_write_validates_values_before_connecting(self):
        for position, values in (
            (1, ("InA", "Out9")),
            (2, ("-90.01", "-90.000000000000000001", "20.01", "NaN")),
            (3, ("-1", "16", "4.5")),
            (4, ("0", "1000", "1.5")),
            (5, ("9", "3001", "10.5")),
            (6, ("-1", "13", "0.5", "6.00000000000000001")),
        ):
            for value in values:
                with self.subTest(position=position, value=value), socket.socket() as server:
                    server.bind((BIND, 0))
                    server.listen(1)
                    server.setblocking(False)
                    options = list(OUT6_LIMITER_OPTIONS)
                    options[position] = value
                    port = str(server.getsockname()[1])
                    result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                            capture_output=True, timeout=6)
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertEqual(result.stdout, "")
                    with self.assertRaises(BlockingIOError):
                        server.accept()

    def test_gates_read_all_four_saved_parameter_sets(self):
        result = self.exchange(
            (*RESPONSES, *(BLOCKS[index] for index in GATE_BLOCK_INDICES)),
            options=("--gates",),
            requests=(*REQUESTS, *(block_request(index) for index in GATE_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            *(f"In{letter} Gate Threshold -90.0 dB Attack 1 ms Release 300 ms Hold 100 ms"
              for letter in "ABCD"),
        ])

    def test_gates_use_each_inputs_own_record(self):
        changed = {
            0x03: block_fields(0x03, (12, bytes.fromhex("02 00 0A 00 09 00 01 00"))),
            0x06: block_fields(0x06, (0, bytes.fromhex("E6 03 B7 0B E6 03 B4 00"))),
        }
        result = self.exchange(
            (*RESPONSES, *((BLOCKS | changed)[index] for index in GATE_BLOCK_INDICES)),
            options=("--gates",),
            requests=(*REQUESTS, *(block_request(index) for index in GATE_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = [" ".join(line.split()) for line in result.stdout.splitlines()]
        self.assertEqual(rows[2], "InB Gate Threshold -89.5 dB Attack 3 ms Release 11 ms Hold 10 ms")
        self.assertEqual(rows[3], "InC Gate Threshold 0.0 dB Attack 999 ms Release 3000 ms Hold 999 ms")

    def test_gates_json_preserves_short_saved_gate_times(self):
        changed = {0x03: block_fields(0x03, (12, bytes.fromhex("02 00 00 00 01 00 01 00")))}
        result = self.exchange(
            (*RESPONSES, *((BLOCKS | changed)[index] for index in GATE_BLOCK_INDICES)),
            options=("--gates-json",),
            requests=(*REQUESTS, *(block_request(index) for index in GATE_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["firmware"], "FIR408 V0113P")
        self.assertEqual([row["channel"] for row in data["inputs"]], ["InA", "InB", "InC", "InD"])
        self.assertEqual(data["inputs"][1], {
            "channel": "InB", "threshold_db": -89.5, "attack_ms": 3, "release_ms": 1, "hold_ms": 2,
        })

    def test_input_compressors_read_all_four_saved_parameter_sets(self):
        result = self.exchange(
            (*RESPONSES, *(BLOCKS[index] for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
            options=("--input-compressors",),
            requests=(*REQUESTS, *(block_request(index) for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([" ".join(line.split()) for line in result.stdout.splitlines()], [
            "DSP: FIR408 V0113P",
            *(f"In{letter} Compressor Threshold 20.0 dB Ratio 0 Attack 50 ms Release 500 ms "
              "Knee 0 dB Frequency 1000.00 Hz Type 0" for letter in "ABCD"),
        ])

    def test_input_compressors_use_each_inputs_own_record(self):
        changed = {
            0x05: block_fields(0x05, (16, bytes.fromhex("0F 00 E6 03 B7 0B 0C 00 DC 00 2C 01 5C 09"))),
            0x08: block_fields(0x08, (4, bytes.fromhex("03 00 02 00 0A 00 01 00 01 00 00 00 23 01"))),
        }
        result = self.exchange(
            (*RESPONSES, *((BLOCKS | changed)[index] for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
            options=("--input-compressors",),
            requests=(*REQUESTS, *(block_request(index) for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = [" ".join(line.split()) for line in result.stdout.splitlines()]
        self.assertEqual(rows[2], "InB Compressor Threshold 20.0 dB Ratio 15 Attack 999 ms Release 3000 ms "
                                  "Knee 12 dB Frequency 20158.74 Hz Type 9")
        self.assertEqual(rows[3], "InC Compressor Threshold -89.5 dB Ratio 3 Attack 3 ms Release 11 ms "
                                  "Knee 1 dB Frequency 19.69 Hz Type 1")

    def test_input_compressors_json_decodes_the_split_ind_record(self):
        changed = {
            0x0A: block_fields(0x0A, (42, bytes.fromhex("0F 01 E6 03 B7 0B 0C 02"))),
            0x0B: block_fields(0x0B, (0, bytes.fromhex("DC 00 00 00 5C 09"))),
        }
        result = self.exchange(
            (*RESPONSES, *((BLOCKS | changed)[index] for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
            options=("--input-compressors-json",),
            requests=(*REQUESTS, *(block_request(index) for index in INPUT_COMPRESSOR_BLOCK_INDICES)),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)
        self.assertEqual(data["firmware"], "FIR408 V0113P")
        self.assertEqual([row["channel"] for row in data["inputs"]], ["InA", "InB", "InC", "InD"])
        self.assertEqual(data["inputs"][3], {
            "channel": "InD", "threshold_db": 20.0, "ratio": 271, "attack_ms": 999,
            "release_ms": 3000, "knee_db": 524, "frequency_hz": 19.686266, "type": 9,
        })

    def test_gate_write_verifies_selected_input(self):
        for options, request, index, readback, row in (
            (("--set-gate", "InA", "-90", "1", "300", "100"),
             bytes.fromhex("10 02 00 01 0A 3E 00 00 00 2B 01 63 00 00 00 10 03 7D"),
             0x00, BLOCKS[0x00], "InA Gate Threshold -90.0 dB Attack 1 ms Release 300 ms Hold 100 ms"),
            (("--set-gate", "InB", "-90", "2", "300", "100"),
             with_checksum(bytes.fromhex("10 02 00 01 0A 3E 01 01 00 2B 01 63 00 00 00 10 03")),
             0x03, block_changed(0x03, 12, 1), "InB Gate Threshold -90.0 dB Attack 2 ms Release 300 ms Hold 100 ms"),
            (("--set-gate", "InC", "-90", "2", "300", "100"),
             with_checksum(bytes.fromhex("10 02 00 01 0A 3E 02 01 00 2B 01 63 00 00 00 10 03")),
             0x06, block_changed(0x06, 0, 1), "InC Gate Threshold -90.0 dB Attack 2 ms Release 300 ms Hold 100 ms"),
            (IND_GATE_OPTIONS, IND_GATE_REQUEST, 0x08,
             block_fields(0x08, (38, IND_GATE_RECORD)),
             "InD Gate Threshold -9.5 dB Attack 300 ms Release 2000 ms Hold 999 ms"),
        ):
            with self.subTest(channel=options[1]):
                result = self.exchange(
                    (*RESPONSES, ACK, readback),
                    options=options,
                    requests=(*REQUESTS, request, block_request(index)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(" ".join(result.stdout.split()), f"{row} (ACK and readback confirmed)")

    def test_input_compressor_write_preserves_context_for_ina_and_ind(self):
        ina_record = bytes.fromhex("00 00 00 00 09 00 00 00 00 00 00 00 5C 09")
        for options, request, context_block, readback, row in (
            (("--set-input-compressor", "InA", "-90", "0", "1", "10", "0", "19.6875", "9"),
             bytes.fromhex("10 02 00 01 10 30 00 00 00 00 00 09 00 00 00 00 00 00 00 5C 09 10 03 7C"),
             (0x02, block_changed(0x02, 40, 0x5C)),
             ((0x02, block_fields(0x02, (28, ina_record))),),
             "InA Compressor Threshold -90.0 dB Ratio 0 Attack 1 ms Release 10 ms "
             "Knee 0 dB Frequency 19.69 Hz Type 9"),
            (IND_COMPRESSOR_OPTIONS, IND_COMPRESSOR_REQUEST, (0x0B, block_changed(0x0B, 4, 0x7B)),
             ((0x0A, block_fields(0x0A, (42, IND_COMPRESSOR_RECORD[:8]))),
              (0x0B, block_fields(0x0B, (0, IND_COMPRESSOR_RECORD[8:])))),
             "InD Compressor Threshold -9.5 dB Ratio 4 Attack 300 ms Release 2000 ms "
             "Knee 6 dB Frequency 1000.00 Hz Type 7"),
        ):
            with self.subTest(channel=options[1]):
                context_index, context = context_block
                result = self.exchange(
                    (*RESPONSES, context, ACK, *(response for _, response in readback)),
                    options=options,
                    requests=(*REQUESTS, block_request(context_index), request,
                              *(block_request(index) for index, _ in readback)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(" ".join(result.stdout.split()), f"{row} (ACK and readback confirmed)")

    def test_input_compressor_writes_captured_max_values_to_inb_and_inc(self):
        # Raider script 265 and out/read-decode/input-comp-minmax capture.
        minimum = bytes.fromhex("00 00 00 00 09 00 00 00 00 00 00 00 23 00")
        maximum = bytes.fromhex("0F 00 E6 03 B7 0B 0C 00 DC 00 2C 01 23 09")
        for channel, block, offset, frame in (
            ("InB", 0x05, 16, "10 02 00 01 10 30 01 0F 00 E6 03 B7 0B 0C 00 DC 00 2C 01 23 09 10 03 A0"),
            ("InC", 0x08, 4, "10 02 00 01 10 30 02 0F 00 E6 03 B7 0B 0C 00 DC 00 2C 01 23 09 10 03 A3"),
        ):
            with self.subTest(channel=channel):
                result = self.exchange(
                    (*RESPONSES, block_fields(block, (offset, minimum)), ACK,
                     block_fields(block, (offset, maximum))),
                    options=("--set-input-compressor", channel, "20", "15", "999", "3000", "12", "20160", "9"),
                    requests=(*REQUESTS, block_request(block), bytes.fromhex(frame), block_request(block)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(" ".join(result.stdout.split()),
                                 f"{channel} Compressor Threshold 20.0 dB Ratio 15 Attack 999 ms Release 3000 ms "
                                 "Knee 12 dB Frequency 20158.74 Hz Type 9 (ACK and readback confirmed)")

    def test_input_dynamics_requires_exact_ack_before_readback(self):
        invalid_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        for options, request, prefix, prefix_blocks in (
            (IND_GATE_OPTIONS, IND_GATE_REQUEST, (), ()),
            (IND_COMPRESSOR_OPTIONS, IND_COMPRESSOR_REQUEST,
             (block_request(0x0B),), (block_changed(0x0B, 4, 0x7B),)),
        ):
            with self.subTest(command=options[0]):
                result = self.exchange(
                    (*RESPONSES, *prefix_blocks, invalid_ack),
                    options=options,
                    requests=(*REQUESTS, *prefix, request),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("ACK", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_gate_write_rejects_any_mismatched_readback_field(self):
        for field, offset in (("attack", 1), ("release", 3), ("hold", 5), ("threshold", 6)):
            with self.subTest(field=field):
                changed = bytearray(IND_GATE_RECORD)
                changed[offset] ^= 1
                result = self.exchange(
                    (*RESPONSES, ACK, block_fields(0x08, (38, changed))),
                    options=IND_GATE_OPTIONS,
                    requests=(*REQUESTS, IND_GATE_REQUEST, block_request(0x08)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_input_compressor_write_rejects_any_mismatched_readback_field(self):
        context = block_changed(0x0B, 4, 0x7B)
        for field, offset in (
            ("ratio", 0), ("ratio high byte", 1), ("attack", 3), ("release", 5),
            ("knee", 6), ("knee high byte", 7), ("threshold", 8),
            ("frequency", 10), ("context", 12), ("type", 13),
        ):
            with self.subTest(field=field):
                changed = bytearray(IND_COMPRESSOR_RECORD)
                changed[offset] ^= 1
                result = self.exchange(
                    (*RESPONSES, context, ACK,
                     block_fields(0x0A, (42, changed[:8])), block_fields(0x0B, (0, changed[8:]))),
                    options=IND_COMPRESSOR_OPTIONS,
                    requests=(*REQUESTS, block_request(0x0B), IND_COMPRESSOR_REQUEST,
                              block_request(0x0A), block_request(0x0B)),
                )
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_input_compressor_never_writes_without_context(self):
        wrong_block = block_fields(0x0A, (42, IND_COMPRESSOR_RECORD[:8]))
        result = self.exchange(
            (*RESPONSES, wrong_block),
            options=IND_COMPRESSOR_OPTIONS,
            requests=(*REQUESTS, block_request(0x0B)),
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_input_dynamics_commands_require_fir408_v0113p(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--gates",), ("--input-compressors",), IND_GATE_OPTIONS, IND_COMPRESSOR_OPTIONS):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_input_dynamics_validates_channels_and_values_before_connecting(self):
        for options, invalid_values in (
            (IND_GATE_OPTIONS, (
                ("InE", "Out1"), ("-90.01", "0.01", "NaN"), ("0", "1000", "1.5"),
                ("9", "3001", "10.5"), ("9", "1000", "10.5"),
            )),
            (IND_COMPRESSOR_OPTIONS, (
                ("InE", "Out8"), ("-90.01", "-90.000000000000000001", "20.01", "NaN"), ("-1", "16", "4.5"),
                ("0", "1000", "1.5"), ("9", "3001", "10.5"), ("-1", "13", "0.5"),
                ("19.68", "20160.01", "NaN"), ("-1", "10", "0.5"),
            )),
        ):
            for position, values in enumerate(invalid_values, start=1):
                for value in values:
                    with self.subTest(command=options[0], position=position, value=value), socket.socket() as server:
                        server.bind((BIND, 0))
                        server.listen(1)
                        server.setblocking(False)
                        args = list(options)
                        args[position] = value
                        port = str(server.getsockname()[1])
                        result = subprocess.run(RUNNER + [*args, BIND, port], text=True,
                                                capture_output=True, timeout=6)
                        self.assertEqual(result.returncode, 2, result.stderr)
                        self.assertEqual(result.stdout, "")
                        with self.assertRaises(BlockingIOError):
                            server.accept()

    def test_peq_reads_all_bands_for_the_selected_input_or_output(self):
        for channel, indices, expected in (
            ("InA", (0x01, 0x02, 0x1C), (
                ("25.38", "3.000", "0.0", "peak"), ("59.68", "3.000", "0.0", "peak"),
                ("157.49", "3.000", "0.0", "peak"), ("406.13", "3.000", "0.0", "peak"),
                ("1000.00", "3.000", "0.0", "peak"), ("2462.29", "3.000", "0.0", "peak"),
                ("6062.87", "3.000", "0.0", "peak"), ("16000.00", "3.000", "0.0", "peak"),
            )),
            ("Out8", (0x1B, 0x1C, 0x1D), (
                ("20158.74", "3.000", "12.0", "allpass1"), ("84.40", "3.000", "0.0", "peak"),
                ("176.78", "3.000", "0.0", "peak"), ("370.27", "3.000", "0.0", "peak"),
                ("757.86", "3.000", "0.0", "peak"), ("1587.40", "3.000", "0.0", "peak"),
                ("3324.95", "3.000", "0.0", "peak"), ("6805.34", "3.000", "0.0", "peak"),
                ("19.69", "0.400", "-12.0", "peak"),
            )),
        ):
            with self.subTest(channel=channel):
                result = self.exchange(
                    (*RESPONSES, *(BLOCKS[index] for index in indices)), options=("--peq", channel),
                    requests=(*REQUESTS, *(block_request(index) for index in indices)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([" ".join(row.split()) for row in result.stdout.splitlines()], [
                    "DSP: FIR408 V0113P",
                    *(f"{channel} PEQ{band} Frequency {frequency} Hz Q {q} Gain {gain} dB Type {kind} Bypass on"
                      for band, (frequency, q, gain, kind) in enumerate(expected, start=1)),
                ])

    def test_fir_peq_json_reports_all_nominal_q_labels(self):
        indices = (1, 2, 0x1C)
        for first in range(0, 101, 8):
            config = configuration_bytes()
            selectors = [min(first + band, 100) for band in range(8)]
            for band, raw in enumerate(selectors):
                config[80 + 6 * band + 4] = raw
            frames = [configuration_frame(i, config[50 * i:50 * i + 50]) for i in indices]
            result = self.exchange((*RESPONSES, *frames), options=("--peq-json", "InA"),
                                   requests=(*REQUESTS, *(block_request(i) for i in indices)))
            self.assertEqual(result.returncode, 0, result.stderr)
            bands = json.loads(result.stdout, parse_float=Decimal)["bands"]
            for raw, band in zip(selectors, bands, strict=True):
                with self.subTest(selector=raw):
                    magnitude = Decimal(2) ** (Decimal(raw - 16) / 12)
                    places = 2 if raw <= 20 else 1 if raw <= 61 else 0
                    self.assertEqual(band["q"], round(magnitude, places))

    def test_compact_peq_reads_split_records_and_separate_global_bypass(self):
        cases = (("DSP204 V0104", 4, "InB", (4, 5, 14), 8, False),
                 ("DSP204 V0104P", 4, "Out4", (12, 13, 14), 9, False),
                 ("DSP206 V0104", 6, "InA", (1, 2, 18), 8, True),
                 ("DSP206 V0104P", 6, "Out6", (16, 17, 18), 9, True))
        for firmware, outputs, channel, indices, count, global_bypass in cases:
            with self.subTest(firmware=firmware, channel=channel):
                data = compact_peq_data(outputs)
                result = self.exchange((*compact_v0104_handshake(firmware), *compact_crossover_frames(data, indices)),
                                       options=("--peq-json", channel), requests=(*REQUESTS, *map(block_request, indices)))
                self.assertEqual(result.returncode, 0, result.stderr)
                reply = json.loads(result.stdout)
                self.assertEqual((reply["firmware"], reply["channel"], reply["global_bypass"]),
                                 (firmware, channel, global_bypass))
                self.assertEqual([row["band"] for row in reply["bands"]], list(range(1, count + 1)))
                self.assertEqual([row["bypass"] for row in reply["bands"]],
                                 [index == (7 if count == 8 else 1) for index in range(count)])
                self.assertEqual([row["type"] for row in reply["bands"]],
                                 ["peak", "low-shelf", "high-shelf", "lp6", "lp12", "hp6", "hp12", "allpass1", "allpass2"][:count])
                self.assertAlmostEqual(reply["bands"][0]["q"], 0.71, places=6)
                self.assertEqual(reply["bands"][0]["frequency_hz"], 1000)

    def test_compact_peq_write_requires_independent_physical_channel_and_exact_ack(self):
        identity = compact_v0104_handshake("DSP204 V0104P")
        options = ("--set-peq", "Out4", "9", "1000", "0.71", "12", "allpass2", "on")
        before = compact_peq_data(4)
        indices = (7, 9, 11, 13, 12, 13, 14)
        reads = tuple(map(block_request, indices))
        command = compact_peq_request(5, 8, 240, 170, 10, 8, 1)
        after = bytearray(before)
        struct.pack_into("<HHBB", after, 664, 240, 170, 10, 8)
        struct.pack_into("<H", after, 710, 0x5102)
        for outcome in ("confirmed", "ack", "other-band", "other-mask-bit", "global-mask", "link"):
            with self.subTest(outcome=outcome):
                result_data = bytearray(after)
                address = {"other-band": 658, "other-mask-bit": 710, "global-mask": 719, "link": 394}.get(outcome)
                if address is not None:
                    result_data[address] ^= 1
                bad_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
                replies = (*identity, *compact_crossover_frames(before, indices), bad_ack if outcome == "ack" else ACK)
                requests = (*REQUESTS, *reads, command)
                if outcome != "ack":
                    replies += compact_crossover_frames(result_data, indices)
                    requests += reads
                result = self.exchange(replies, options=options, requests=requests)
                if outcome == "confirmed":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("ACK and readback confirmed", result.stdout)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("ACK is missing or invalid" if outcome == "ack" else "readback", result.stderr)
                    self.assertEqual(result.stdout, "")
        struct.pack_into("<H", before, 394, 9)
        struct.pack_into("<H", before, 694, 0)
        result = self.exchange((*identity, *compact_crossover_frames(before, indices[:4])),
                               options=options, requests=(*REQUESTS, *reads[:4]))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("independent", result.stderr)
        for command in (("--peq-json", "InC"), ("--peq", "Out5"), (options[0], "Out5", *options[2:])):
            result = self.exchange(identity, options=command)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("physical channel", result.stderr)

    def test_compact_peq_gain_truncates_signed_tenths_like_original_editor(self):
        identity = compact_v0104_handshake("DSP206 V0104P")
        before = compact_peq_data(6)
        indices = (7, 9, 11, 13, 15, 17, 16, 17, 18)
        reads = tuple(map(block_request, indices))
        for gain_db, gain_raw in (("3.19", 151), ("-3.19", 89), ("0.1", 121), ("-0.1", 119), ("0.7", 127)):
            with self.subTest(gain=gain_db):
                after = bytearray(before)
                struct.pack_into("<HHBB", after, 864, gain_raw, 170, 10, 0)
                command = compact_peq_request(7, 8, gain_raw, 170, 10, 0, 0)
                replies = (*identity, *compact_crossover_frames(before, indices), ACK,
                           *compact_crossover_frames(after, indices))
                options = ("--set-peq", "Out6", "9", "1000", "0.71", gain_db, "peak", "off")
                result = self.exchange(replies, options=options, requests=(*REQUESTS, *reads, command, *reads))
                self.assertEqual(result.returncode, 0, result.stderr)

    def fir_peq_write(self, options, request, after=None, *, before=None, ack=ACK, blocked=False):
        # Exercise the two FIR records used below, including a split record and the ninth bypass bit.
        input_channel = options[1] == "InA"
        peq_blocks = (1, 2, 28) if input_channel else (27, 28, 29)
        links = FIR408_LINK_POSITIONS[:4] if input_channel else FIR408_LINK_POSITIONS[4:]
        indices = sorted({*peq_blocks, *(address // 50 for address in links)})
        initial = {} if input_channel else {29: block_fields(29, (8, b"\xFE\x80"))}
        base = BLOCKS | initial | (before or {})
        reads = tuple(map(block_request, indices))
        requests = [*REQUESTS, *reads]
        replies = [*RESPONSES, *(base[i] for i in indices)]
        if not blocked:
            requests.append(request)
            replies.append(ack)
            if after is not None:
                expected = base | after
                requests.extend(reads)
                replies.extend(expected[i] for i in indices)
        return self.exchange(replies, options=options, requests=requests)

    def test_fir_peq_rejects_a_link_follower_before_sending_a_write(self):
        before = {13: block_fields(13, (24, b"\x81\x00")), 28: block_fields(28, (30, b"\x00\x00"))}
        result = self.fir_peq_write(OUT8_PEQ9_OPTIONS, OUT8_PEQ9_REQUEST, before=before, blocked=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("independent", result.stderr)

    def test_peq_write_encodes_quantized_values_and_verifies_split_input_band(self):
        first = block_fields(0x01, (48, bytes.fromhex("59 00")))
        second = block_fields(0x02, (0, bytes.fromhex("04 01 13 01")))
        mask = block_changed(0x1C, 36, 0xF7)
        result = self.fir_peq_write(INA_PEQ4_OPTIONS, INA_PEQ4_REQUEST, {1: first, 2: second, 28: mask})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("InA PEQ4 Frequency 8000.00 Hz Q 1.190 Gain -3.1 dB Type low-shelf Bypass off",
                      " ".join(result.stdout.split()))

    def test_typed_peq_gain_keeps_the_first_fractional_digit(self):
        for text, raw in (("-0.89999999999999999999", 112), ("89999999999999999999e-20", 128)):
            with self.subTest(text=text):
                word = struct.pack("<H", raw)
                frame = with_checksum(INA_PEQ4_REQUEST[:8] + word + INA_PEQ4_REQUEST[10:-1])
                blocks = (block_fields(1, (48, word)), block_fields(2, (0, bytes.fromhex("04 01 13 01"))),
                          block_changed(0x1C, 36, 0xF7))
                options = (*INA_PEQ4_OPTIONS[:5], text, *INA_PEQ4_OPTIONS[6:])
                result = self.fir_peq_write(options, frame, dict(zip((1, 2, 0x1C), blocks, strict=True)))
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_peq_uses_the_fir408_editor_selectors_at_rounding_boundaries(self):
        # FIR408 v1.12 frequency and Q inverse anchors from DspLib-408-fir.json.
        cases = (
            ("1011.6194403019225", "1.30", 170, 21, "1000.00", "1.300"),
            ("1011.61945", "1.360087734441116", 171, 22, "1023.37", "1.400"),
            ("19.686266", "1.360087734436392", 0, 21, "19.69", "1.300"),
        )
        mask = block_fields(0x1D, (8, b"\xFE\x81"))
        for hz, q, frequency_raw, q_raw, displayed_hz, displayed_q in cases:
            with self.subTest(hz=hz, q=q):
                record = struct.pack("<HHBB", 120, frequency_raw, q_raw, 0)
                request = with_checksum(bytes.fromhex("10 02 00 01 0A 33 0B 08") + record + b"\x01\x10\x03")
                result = self.fir_peq_write(("--set-peq", "Out8", "9", hz, q, "0", "peak", "on"),
                                            request, {28: block_fields(28, (8, record)), 29: mask})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"Out8 PEQ9 Frequency {displayed_hz} Hz Q {displayed_q}",
                              " ".join(result.stdout.split()))
                self.assertIn("ACK and readback confirmed", result.stdout)

    def test_peq_write_uses_ninth_output_band_and_verifies_its_high_mask_bit(self):
        values = block_fields(0x1C, (8, bytes.fromhex("F0 00 2C 01 64 08")))
        # The mask bytes are independent. Bit 0 of the first byte is off.
        mask = block_fields(0x1D, (8, b"\xFE\x81"))
        result = self.fir_peq_write(OUT8_PEQ9_OPTIONS, OUT8_PEQ9_REQUEST, {28: values, 29: mask})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out8 PEQ9 Frequency 20158.74 Hz Q 128.000 Gain 12.0 dB Type allpass2 Bypass on",
                      " ".join(result.stdout.split()))

    def test_peq_write_requires_exact_ack_before_readback(self):
        for ack in (b"", ACK[:-1] + b"\x01",
                    with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
            with self.subTest(ack=ack.hex()):
                result = self.fir_peq_write(INA_PEQ4_OPTIONS, INA_PEQ4_REQUEST, ack=ack)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("ACK", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_peq_write_rejects_any_mismatched_readback_field(self):
        for field, index, offset, value in (
            ("gain", 0x1C, 8, b"\xEF"),
            ("frequency high byte", 0x1C, 11, b"\x00"),
            ("Q", 0x1C, 12, b"\x63"),
            ("type", 0x1C, 13, b"\x07"),
            ("bypass", 0x1D, 9, b"\x80"),
            ("another band's bypass", 0x1D, 8, b"\xFF"),
            ("another band's frequency", 0x1B, 14, b"\xAC"),
            ("another output's link", 0x0D, 24, b"\x81"),
        ):
            with self.subTest(field=field):
                fields = {0x1C: [(8, bytes.fromhex("F0 00 2C 01 64 08"))],
                          0x1D: [(8, b"\xFE\x81")]}
                fields.setdefault(index, []).append((offset, value))
                changed = {i: block_fields(i, *values) for i, values in fields.items()}
                result = self.fir_peq_write(OUT8_PEQ9_OPTIONS, OUT8_PEQ9_REQUEST, changed)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_peq_commands_require_supported_firmware(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        for options in (("--peq", "InA"), INA_PEQ4_OPTIONS):
            with self.subTest(options=options):
                result = self.exchange((RESPONSES[0], identity, RESPONSES[2]), options=options)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Firmware", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_peq_validates_selectors_and_values_before_connecting(self):
        invalid = [("--peq", "InE")]
        for position, values in (
            (1, ("Out9",)),
            (2, ("0", "9", "4.5")),
            (3, ("19.68", "20160.01", "NaN")),
            (4, ("0.399", "128.001", "Inf")),
            (5, ("-12.01", "12.01", "12.000000000000000001", "0dB")),
            (6, ("9", "unknown")),
            (7, ("maybe",)),
        ):
            for value in values:
                options = list(INA_PEQ4_OPTIONS)
                options[position] = value
                invalid.append(options)
        for options in invalid:
            with self.subTest(options=options), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                        capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def fir_matrix_write(self, options, command, indices, before=None, after=None, ack=ACK):
        blocks = BLOCKS | (before or {})
        requests = [*REQUESTS, *map(block_request, indices)]
        responses = [*RESPONSES, *(blocks[index] for index in indices)]
        if command is not None:
            requests.append(command)
            responses.append(ack)
        if after is not None:
            requests.extend(map(block_request, indices))
            responses.extend(after.get(index, blocks[index]) for index in indices)
        return self.exchange(responses, options=options, requests=requests)

    def test_route_writes_the_complete_mask_and_verifies_the_selected_block(self):
        for channel, route, request, index, offset, mask in (
            ("Out1", "InA+InD", OUT1_ROUTE_REQUEST, 0x0B, 26, 9),
            ("Out8", "off", bytes.fromhex("10 02 00 01 03 3A 0B 00 10 03 32"), 0x1A, 32, 0),
        ):
            with self.subTest(channel=channel, route=route):
                result = self.fir_matrix_write(("--set-route", channel, route), request, [index],
                                               after={index: block_fields(index, (offset, struct.pack("<H", mask)))})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{channel} Route {route}", " ".join(result.stdout.split()))

    def test_route_rejects_readback_with_additional_bits_or_changed_companion_gain(self):
        for mask, gain in ((0x0B, 280), (0x0109, 280), (9, 279)):
            with self.subTest(mask=mask, gain=gain):
                result = self.fir_matrix_write(("--set-route", "Out1", "InA+InD"), OUT1_ROUTE_REQUEST, [0x0B],
                                               after={0x0B: block_fields(0x0B, (26, struct.pack("<HH", mask, gain)))})
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_fir_matrix_does_not_write_from_an_unknown_mask_or_gain(self):
        for offset, raw in ((26, 0x0103), (30, 281)):
            with self.subTest(offset=offset):
                result = self.fir_matrix_write(("--set-route", "Out1", "off"), None, [0x0B],
                                               before={0x0B: block_fields(0x0B, (offset, struct.pack("<H", raw)))})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("invalid raw", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_compact_matrix_writes_allow_linked_channels_but_confirm_one_row(self):
        data = compact_matrix_data(4)
        struct.pack_into("<H", data, 394, 9)  # Out1 owns a link group containing Out4.
        struct.pack_into("<H", data, 694, 0)
        handshake = compact_v0104_handshake("DSP204 V0104P")
        indices = (7, 9, 11, 13, 12)
        reads = tuple(map(block_request, indices))
        cases = (
            (("--set-route", "Out4", "InB"), matrix_request(0x3A, 5, 2), 604, 2, "Route InB"),
            (("--set-matrix-gain", "Out4", "InA", "-6.29"), matrix_request(0x41, 5, 0, 218, 0), 606, 218, "-6.2 dB"),
            (("--set-matrix-gain", "Out4", "InB", "-20.4"), matrix_request(0x41, 5, 1, 80, 0), 608, 80, "-20.0 dB"),
            (("--set-matrix-gain", "Out4", "InB", "-20.9"), matrix_request(0x41, 5, 1, 79, 0), 608, 79, "-20.5 dB"),
        )
        for options, command, address, target, text in cases:
            with self.subTest(options=options):
                changed = bytearray(data)
                struct.pack_into("<H", changed, address, target)
                reply = self.exchange((*handshake, *compact_crossover_frames(data, indices), ACK,
                                       *compact_crossover_frames(changed, indices)), options=options,
                                      requests=(*REQUESTS, *reads, command, *reads))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertIn(text, reply.stdout)
                self.assertIn("ACK and readback confirmed", reply.stdout)

    def test_compact_dynamics_writes_exact_dense_records_and_confirms_readback(self):
        firmware = "DSP206 V0104P"
        handshake = compact_v0104_handshake(firmware)
        data = compact_dynamics_data(6)
        outputs = (7, 9, 11, 13, 15, 17, 17)
        for args, indices, opcode, selector, offset, values, text in (
            (("--set-gate", "InB", "-45.9", "11", "200", "99"), (3, 5, 3),
             0x3E, 1, 164, (10, 199, 98, 89), "InB Gate Threshold -45.5 dB"),
            (("--set-output-compressor", "Out6", "-12.9", "9", "62", "527", "4"), outputs,
             0x30, 7, 870, (9, 61, 526, 4, 155), "Out6 Output Compressor Threshold -12.5 dB Ratio 9"),
            (("--set-limiter", "Out6", "-11.4", "15", "57", "497", "5"), outputs,
             0x3F, 7, 880, (56, 496, 5, 158), "Out6 Limiter Threshold -11.0 dB Ratio 15"),
        ):
            with self.subTest(args=args):
                changed = bytearray(data)
                struct.pack_into(f"<{len(values)}H", changed, offset, *values)
                reads = tuple(map(block_request, indices))
                command = compact_dynamics_request(opcode, selector, *values)
                reply = self.exchange((*handshake, *compact_crossover_frames(data, indices), ACK,
                                       *compact_crossover_frames(changed, indices)), options=args,
                                      requests=(*REQUESTS, *reads, command, *reads))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertIn(text, reply.stdout)
                self.assertIn("ACK and readback confirmed", reply.stdout)

    def test_compact_dynamics_rejects_linked_bank_and_nonphysical_targets_before_writing(self):
        handshake = compact_v0104_handshake("DSP204 V0104")
        ordinary_operation = ("--set-input-compressor", "InB", "-43", "1", "88", "101", "3", "1000", "0")
        for args, status in ((("--set-gate", "InC", "-43", "88", "101", "102"), 2),
                             (("--set-output-compressor", "Out5", "-43", "1", "88", "101", "3"), 2),
                             (("--set-limiter", "Out4", "-43", "1", "88", "101", "3"), 2),
                             (ordinary_operation, 1)):
            with self.subTest(args=args):
                reply = self.exchange(handshake, options=args, requests=REQUESTS)
                self.assertEqual(reply.returncode, status, reply.stderr)
                self.assertEqual(reply.stdout, "")

        for identity in (RESPONSES, V0104_RESPONSES, compact_v0104_handshake("DSP206 V0104X")):
            for args in (("--output-compressors-json",), ("--set-output-compressor", "Out1", "-43", "1", "88", "101", "3")):
                with self.subTest(args=args, identity=identity[1]):
                    reply = self.exchange(identity, options=args, requests=REQUESTS)
                    self.assertEqual(reply.returncode, 1, reply.stderr)
                    self.assertIn("require DSP204 or DSP206", reply.stderr)
                    self.assertEqual(reply.stdout, "")

        data = compact_dynamics_data(4)
        struct.pack_into("<H", data, 394, 9)
        struct.pack_into("<H", data, 694, 0)
        indices = (7, 9, 11, 13)
        for channel in ("Out1", "Out4"):
            args = ("--set-limiter", channel, "-43", "15", "88", "101", "3")
            reply = self.exchange((*handshake, *compact_crossover_frames(data, indices)), options=args,
                                  requests=(*REQUESTS, *map(block_request, indices)))
            self.assertEqual(reply.returncode, 8, reply.stderr)
            self.assertIn("independent", reply.stderr)

    def test_compact_dynamics_rejects_unexpected_companion_and_link_changes(self):
        handshake = compact_v0104_handshake("DSP204 V0104P")
        data = compact_dynamics_data(4)
        indices = (7, 9, 11, 13, 13)
        reads = tuple(map(block_request, indices))
        args = ("--set-output-compressor", "Out4", "-12.5", "9", "62", "527", "4")
        command = compact_dynamics_request(0x30, 5, 9, 61, 526, 4, 155)
        for changed_word in (670, 680, 394):
            with self.subTest(changed_word=changed_word):
                changed = bytearray(data)
                struct.pack_into("<5H", changed, 670, 9, 61, 526, 4, 155)
                changed[changed_word] ^= 1
                reply = self.exchange((*handshake, *compact_crossover_frames(data, indices), ACK,
                                       *compact_crossover_frames(changed, indices)), options=args,
                                      requests=(*REQUESTS, *reads, command, *reads))
                self.assertEqual(reply.returncode, 1, reply.stderr)
                self.assertIn("readback", reply.stderr)
                self.assertEqual(reply.stdout, "")

    def test_compact_matrix_rejects_nonphysical_and_unknown_inputs_before_writing(self):
        name = "DSP206 V0104"
        handshake = compact_v0104_handshake(name)
        cases = (("--set-route", "Out7", "InA"), ("--set-route", "Out6", "InA+InC"),
                 ("--set-matrix-gain", "Out6", "InC", "-6"))
        for options in cases:
            with self.subTest(options=options):
                result = self.exchange(handshake, options=options)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("physical", result.stderr)
        indices = (7, 9, 11, 13, 15, 17, 16)
        data = compact_matrix_data(6)
        for changed_address, changed in ((804, 0x8001), (808, 281)):
            altered = bytearray(data)
            struct.pack_into("<H", altered, changed_address, changed)
            result = self.exchange((*handshake, *compact_crossover_frames(altered, indices)),
                                   options=("--set-route", "Out6", "InA"),
                                   requests=(*REQUESTS, *map(block_request, indices)))
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")

    def test_compact_matrix_preserves_uninterpreted_output_links(self):
        data = compact_matrix_data(4)
        struct.pack_into("<H", data, 694, 0x8120)
        changed = bytearray(data)
        struct.pack_into("<H", changed, 604, 1)
        indices = (7, 9, 11, 13, 12)
        reads = tuple(map(block_request, indices))
        command = matrix_request(0x3A, 5, 1)
        reply = self.exchange((*compact_v0104_handshake("DSP204 V0104"), *compact_crossover_frames(data, indices),
                               ACK, *compact_crossover_frames(changed, indices)),
                              options=("--set-route", "Out4", "InA"), requests=(*REQUESTS, *reads, command, *reads))
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertIn("ACK and readback confirmed", reply.stdout)

    def test_compact_matrix_preserves_independently_confirmed_fields(self):
        identity = compact_v0104_handshake("DSP204 V0104P")
        indices = (6, 8, 10, 12)
        for address, word in ((604, 0x8001), (608, 281)):
            with self.subTest(address=address):
                data = compact_matrix_data(4)
                struct.pack_into("<H", data, address, word)
                reply = self.exchange((*identity, *compact_crossover_frames(data, indices)),
                                      options=("--matrix-json",), requests=(*REQUESTS, *map(block_request, indices)))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                enabled = None if address == 604 else True
                self.assertEqual(json.loads(reply.stdout)["outputs"][-1]["inputs"], [
                    {"channel": "InA", "enabled": enabled, "gain_db": -19.7},
                    {"channel": "InB", "enabled": enabled, "gain_db": -5.9 if address == 604 else None},
                ])

    def test_compact_matrix_requires_exact_ack_and_unchanged_companion_data(self):
        data = compact_matrix_data(6)
        setup = compact_v0104_handshake("DSP206 V0104P")
        options = ("--set-matrix-gain", "Out6", "InB", "-6.29")
        indices = (7, 9, 11, 13, 15, 17, 16)
        reads = tuple(map(block_request, indices))
        command = matrix_request(0x41, 7, 1, 218, 0)
        malformed_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        for address in (None, 804, 806, 808, 894):
            with self.subTest(address=address):
                changed = bytearray(data)
                struct.pack_into("<H", changed, 808, 218)
                replies = (*setup, *compact_crossover_frames(data, indices), ACK if address else malformed_ack)
                requests = (*REQUESTS, *reads, command)
                if address:
                    changed[address] ^= 1
                    replies += compact_crossover_frames(changed, indices)
                    requests += reads
                result = self.exchange(replies, options=options, requests=requests)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("readback" if address else "ACK is missing or invalid", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_matrix_gain_uses_editor_steps_and_verifies_the_row_across_blocks(self):
        for typed, raw, confirmed in (("-0.12", 279, "-0.1"), ("-6.29", 218, "-6.2"),
                                      ("-0.9", 271, "-0.9"), ("-0.8999999999999999", 272, "-0.8"),
                                      ("-8999999999999999999e-19", 272, "-0.8"),
                                      ("-20.4", 80, "-20.0"), ("-20.9", 79, "-20.5")):
            with self.subTest(typed=typed):
                request = matrix_request(0x41, 6, 3, raw & 255, raw >> 8)
                result = self.fir_matrix_write(("--set-matrix-gain", "Out3", "InD", typed), request, [0x0F, 0x10],
                                               after={0x10: block_fields(0x10, (0, struct.pack("<H", raw)))})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"Out3 InD Matrix-Gain {confirmed} dB", " ".join(result.stdout.split()))

    def test_matrix_gain_rejects_readback_with_matching_low_byte_only(self):
        result = self.fir_matrix_write(("--set-matrix-gain", "Out3", "InD", "-0.1"), OUT3_IND_MATRIX_GAIN_REQUEST,
                                       [0x0F, 0x10], after={0x10: block_fields(0x10, (0, bytes.fromhex("17 00")))})
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("readback", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_matrix_writes_require_exact_ack_before_readback(self):
        for options, request, indices in (
            (("--set-route", "Out1", "InA+InD"), OUT1_ROUTE_REQUEST, [0x0B]),
            (("--set-matrix-gain", "Out3", "InD", "-0.1"), OUT3_IND_MATRIX_GAIN_REQUEST, [0x0F, 0x10]),
        ):
            for ack in (b"", with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
                with self.subTest(options=options, ack=ack.hex()):
                    result = self.fir_matrix_write(options, request, indices, ack=ack)
                    self.assertEqual(result.returncode, 1, result.stderr)
                    self.assertIn("ACK", result.stderr)
                    self.assertEqual(result.stdout, "")

    def test_matrix_writes_validate_selectors_and_values_before_connecting(self):
        for options, error in (
            (["--set-route", "InA", "off"], r"channel|output"),
            (["--set-route", "Out1", "InA+InE"], r"Route"),
            (["--set-route", "Out1", "InA+InA"], r"Route"),
            (["--set-route", "Out1", "InA+"], r"Route"),
            (["--set-matrix-gain", "InA", "InA", "0"], r"channel|output"),
            (["--set-matrix-gain", "Out9", "InA", "0"], r"channel|output"),
            (["--set-matrix-gain", "Out1", "Out3", "0"], r"channel|input"),
            (["--set-matrix-gain", "Out1", "InA", "0.01"], r"Gain"),
            (["--set-matrix-gain", "Out1", "InA", "-60.01"], r"Gain"),
        ):
            with self.subTest(options=options), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + [*options, BIND, port], text=True,
                                        capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertRegex(result.stderr, error)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()

    def test_compact_scalar_writes_use_dense_selectors_and_verified_readback(self):
        cases = (
            ("DSP204 V0104", 4, "gain", "Out4", "0.1", 0x34, 5, 281, 688, 281, "gain_db", 0.1),
            ("DSP206 V0104P", 6, "delay", "Out6", "1.01", 0x38, 7, 96, 892, 96, "delay_ms", 1.0),
            ("DSP204 V0104P", 4, "mute", "Out4", "on", 0x35, 5, 1, 698, 0x5A9A, "muted", True),
            ("DSP204 V0104", 4, "mute", "InB", "off", 0x35, 1, 0, 696, 0xA580, "muted", False),
            ("DSP206 V0104", 6, "delay", "InA", "1.01", 0x38, 0, 96, 152, 96, "delay_ms", 1.0),
        )
        for identity, count, op, channel, value, opcode, selector, raw, address, expected, key, result in cases:
            with self.subTest(identity=identity, operation=op, channel=channel):
                before = compact_scalar_data(count)
                after = bytearray(before)
                struct.pack_into("<H", after, address, expected)
                indices = (3, 5, address // 50) if channel.startswith("In") else tuple(range(7, 6 + 2 * count, 2))
                reads = tuple(map(block_request, indices))
                responses = (*compact_v0104_handshake(identity), *compact_crossover_frames(before, indices), ACK,
                             *compact_crossover_frames(after, indices))
                request = compact_scalar_request(opcode, selector, raw)
                reply = self.exchange(responses, options=(f"--set-{op}-json", channel, value),
                                      requests=(*REQUESTS, *reads, request, *reads))
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(json.loads(reply.stdout), {"ok": True, "readback": {"id": channel, key: result}})

    def test_compact_scalar_write_rejects_linked_or_nonexistent_targets(self):
        firmware = compact_v0104_handshake("DSP204 V0104")
        before = compact_scalar_data(4)
        struct.pack_into("<H", before, 394, 3)
        struct.pack_into("<H", before, 494, 0)
        indices = (7, 9, 11, 13)
        for channel in ("Out1", "Out2", "Out5", "InC"):
            with self.subTest(channel=channel):
                reads = indices if channel in ("Out1", "Out2") else ()
                result = self.exchange((*firmware, *compact_crossover_frames(before, reads)),
                                       options=("--set-mute", channel, "on"),
                                       requests=(*REQUESTS, *map(block_request, reads)))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("independent" if reads else "physical channel", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_compact_scalar_checks_other_owners_in_the_target_bank(self):
        firmware = compact_v0104_handshake("DSP206 V0104P")
        before = compact_scalar_data(6)
        struct.pack_into("<H", before, 394, 3)  # Out2 still claims ownership of the same bit.
        indices = (7, 9, 11, 13, 15, 17)
        result = self.exchange((*firmware, *compact_crossover_frames(before, indices)),
                               options=("--set-gain", "Out6", "0.1"), requests=(*REQUESTS, *map(block_request, indices)))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("independent", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_compact_mute_requires_exact_ack_and_preserves_other_bits_and_links(self):
        firmware = compact_v0104_handshake("DSP204 V0104")
        before = compact_scalar_data(4)
        indices = (7, 9, 11, 13)
        reads = tuple(map(block_request, indices))
        request = compact_scalar_request(0x35, 5, 1)
        bad_ack = with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))
        for outcome in ("ack", "companion", "links"):
            with self.subTest(outcome=outcome):
                after = bytearray(before)
                struct.pack_into("<H", after, 698, 0xDA9A if outcome == "companion" else 0x5A9A)
                if outcome == "links":
                    struct.pack_into("<H", after, 394, 3)
                result = self.exchange((*firmware, *compact_crossover_frames(before, indices),
                                        bad_ack if outcome == "ack" else ACK,
                                        *(() if outcome == "ack" else compact_crossover_frames(after, indices))),
                                       options=("--set-mute", "Out4", "on"),
                                       requests=(*REQUESTS, *reads, request, *(() if outcome == "ack" else reads)))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("ACK is missing or invalid" if outcome == "ack" else "readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_gain_sends_rounded_value_and_verifies_ack_then_requested_block(self):
        block = block_changed(28, 24, 139)
        result = self.exchange((*RESPONSES, RESPONSES[2] + ACK, ACK + BLOCKS[2] + block),
                               options=["--set-gain", "Out8", "-14.12"],
                               requests=(*REQUESTS, GAIN_REQUEST, OUT8_BLOCK_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out8 Gain -14.1 dB", result.stdout)

    def test_gain_encodes_half_db_steps_and_the_high_byte(self):
        for channel, db, expected, index, offset, low, request in (
            ("InA", "-20.26", "-20.5", 2, 46, 79, "10 02 00 01 04 34 00 4F 00 10 03 7F"),
            ("Out1", "+12", "12.0", 13, 18, 144, "10 02 00 01 04 34 04 90 01 10 03 A5"),
        ):
            with self.subTest(channel=channel):
                result = self.exchange(
                    (*RESPONSES, ACK, block_changed(index, offset, low)),
                    options=["--set-gain", channel, db],
                    requests=(*REQUESTS, bytes.fromhex(request), block_request(index)),
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{channel} Gain {expected} dB", result.stdout)

    def test_channel_gain_numeric_midpoints_select_the_higher_fader_step(self):
        for db, raw in (("-20.9", 78), ("-20.25", 80), ("-19.85000001", 81),
                        ("-19.85", 82), ("-15.950000000000000001", 120), ("-15.950000000000001", 120), ("-15.95", 121), ("-0.05", 280), ("0.05", 281)):
            with self.subTest(db=db):
                word = struct.pack("<H", raw)
                command = with_checksum(GAIN_REQUEST[:7] + word + GAIN_REQUEST[-3:-1])
                result = self.exchange((*RESPONSES, ACK, block_fields(28, (24, word))),
                                       options=("--set-gain", "Out8", db),
                                       requests=(*REQUESTS, command, OUT8_BLOCK_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_mute_verifies_the_confirmed_bit_on_every_channel(self):
        observed = (
            ("InA", 32, 0x01), ("InB", 32, 0x02), ("InC", 32, 0x04), ("InD", 32, 0x08),
            ("Out1", 34, 0x01), ("Out2", 34, 0x02), ("Out3", 34, 0x04), ("Out4", 34, 0x08),
            ("Out5", 34, 0x10), ("Out6", 34, 0x20), ("Out7", 34, 0x40), ("Out8", 34, 0x80),
        )
        for index, (channel, offset, mask) in enumerate(observed):
            with self.subTest(channel=channel):
                request = with_checksum(bytes.fromhex("10 02 00 01 03 35") + bytes((index, 1, 0x10, 3)))
                result = self.exchange((*RESPONSES, ACK, block_changed(28, offset, mask)),
                                       options=["--set-mute", channel, "on"],
                                       requests=(*REQUESTS, request, OUT8_BLOCK_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{channel} Mute on", result.stdout)

    def test_unmute_checks_only_the_requested_bit(self):
        request = bytes.fromhex("10 02 00 01 03 35 0B 00 10 03 3D")
        result = self.exchange((*RESPONSES, ACK, block_changed(28, 34, 0x08)),
                               options=["--set-mute", "Out8", "off"],
                               requests=(*REQUESTS, request, OUT8_BLOCK_REQUEST))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Out8 Mute off", result.stdout)

    def test_delay_truncates_to_96_steps_per_ms_and_reads_ina_from_block_three(self):
        request = bytes.fromhex("10 02 00 01 04 38 00 76 04 10 03 4E")
        block = block_fields(0x03, (0, b"\x76\x04"))
        for value in ("11.903", "1.1903E+1"):
            with self.subTest(value=value):
                result = self.exchange((*RESPONSES, RESPONSES[2] + ACK, BLOCKS[2] + block),
                                       options=["--set-delay", "InA", value],
                                       requests=(*REQUESTS, request, block_request(0x03)))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("InA Delay 11.896 ms", result.stdout)

    def test_delay_immediately_below_five_samples_stays_at_four(self):
        for value, raw in (("0.05208333333333333", 4), ("0.052083333333333336", 5),
                           ("0.05208333333333334", 5)):
            with self.subTest(value=value):
                stored = struct.pack("<H", raw)
                request = with_checksum(bytes.fromhex("10 02 00 01 04 38 00") + stored + b"\x10\x03")
                block = block_fields(0x03, (0, stored))
                result = self.exchange((*RESPONSES, ACK, block), options=["--set-delay-json", "InA", value],
                                       requests=(*REQUESTS, request, block_request(0x03)))
                self.assertEqual(result.returncode, 0, result.stderr)
                readback = json.loads(result.stdout, parse_float=Decimal)["readback"]["delay_ms"]
                self.assertEqual(int(readback * 96), raw)

    def test_copying_confirmed_cli_delay_keeps_the_same_wire_word(self):
        request = with_checksum(bytes.fromhex("10 02 00 01 04 38 00 01 00 10 03"))
        block = block_fields(0x03, (0, b"\x01\x00"))
        value = "0.010417"
        for _ in range(2):
            result = self.exchange((*RESPONSES, ACK, block), options=["--set-delay", "InA", value],
                                   requests=(*REQUESTS, request, block_request(0x03)))
            self.assertEqual(result.returncode, 0, result.stderr)
            value = result.stdout.split("Delay ")[1].split(" ms")[0]
            self.assertEqual(int(Decimal(value) * 96), 1)

    def test_delay_accepts_both_endpoints(self):
        for ms, request, delay_bytes in (
            ("0", "10 02 00 01 04 38 0B 00 00 10 03 37", b"\x00\x00"),
            ("680", "10 02 00 01 04 38 0B 00 FF 10 03 C8", b"\x00\xFF"),
        ):
            with self.subTest(ms=ms):
                block = block_fields(0x1C, (28, delay_bytes))
                result = self.exchange((*RESPONSES, ACK, block),
                                       options=["--set-delay", "Out8", ms],
                                       requests=(*REQUESTS, bytes.fromhex(request), OUT8_BLOCK_REQUEST))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"Out8 Delay {ms}.000 ms", result.stdout)

    def test_delay_requires_an_ack_before_readback(self):
        request = bytes.fromhex("10 02 00 01 04 38 00 76 04 10 03 4E")
        result = self.exchange((*RESPONSES, BLOCKS[0x03]),
                               options=["--set-delay", "InA", "11.903"],
                               requests=(*REQUESTS, request))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("ACK", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_phase_sends_one_byte_for_each_state_and_verifies_readback(self):
        for channel, phase, request, index, offset, phase_bytes in (
            ("InA", "inverted", "10 02 00 01 03 36 00 01 10 03 34", 0x02, 48, b"\x01\x00"),
            ("Out8", "normal", "10 02 00 01 03 36 0B 00 10 03 3E", 0x1C, 26, b"\x00\x00"),
        ):
            with self.subTest(phase=phase):
                block = block_fields(index, (offset, phase_bytes))
                result = self.exchange((*RESPONSES, ACK, block),
                                       options=["--set-phase", channel, phase],
                                       requests=(*REQUESTS, bytes.fromhex(request), block_request(index)))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"{channel} Phase {phase}", result.stdout)

    def test_phase_rejects_readback_with_matching_low_byte_only(self):
        request = bytes.fromhex("10 02 00 01 03 36 0B 00 10 03 3E")
        block = block_fields(0x1C, (26, b"\x00\x01"))
        result = self.exchange((*RESPONSES, ACK, block),
                               options=["--set-phase", "Out8", "normal"],
                               requests=(*REQUESTS, request, OUT8_BLOCK_REQUEST))
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("readback", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_bad_or_missing_ack_never_triggers_readback_or_a_second_write(self):
        for ack in (b"", ACK[:-1] + b"\x01",
                    with_checksum(bytes.fromhex("10 02 01 00 02 01 00 10 03"))):
            with self.subTest(ack=ack):
                result = self.exchange((*RESPONSES, ack), options=["--set-gain", "Out8", "-14.1"],
                                       requests=(*REQUESTS, GAIN_REQUEST))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("ACK", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_ack_with_wrong_or_truncated_readback_never_reports_success(self):
        short = with_checksum(bytes.fromhex("10 02 01 00 02 24 1C 10 03"))
        for block in (BLOCKS[28], BLOCKS[2], short):
            with self.subTest(block=block.hex()):
                result = self.exchange((*RESPONSES, ACK, block),
                                       options=["--set-gain", "Out8", "-14.1"],
                                       requests=(*REQUESTS, GAIN_REQUEST, OUT8_BLOCK_REQUEST))
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("readback", result.stderr)
                self.assertEqual(result.stdout, "")

    def test_other_firmware_never_receives_a_write(self):
        identity = with_checksum(bytes.fromhex("10 02 01 00 0E 13") + b"FIR408 V0114P\x10\x03")
        result = self.exchange((RESPONSES[0], identity, RESPONSES[2]),
                               options=["--set-gain", "Out8", "-14.1"])
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("Firmware", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_invalid_gain_and_mute_values_are_rejected_before_connect(self):
        for options, error in (
            (["--set-mute", "Out9", "on"], "channel"),
            (["--set-mute", "Out8", "toggle"], "on"),
            (["--set-gain", "Out9", "0"], "channel"),
            (["--set-gain", "InA", "NaN"], "Gain"),
            (["--set-gain", "InA", "-60.01"], "Gain"),
            (["--set-gain", "InA", "12.01"], "Gain"),
            (["--set-gain", "InA", "12.000000000000000001"], "Gain"),
        ):
            with self.subTest(options=options):
                result = subprocess.run(RUNNER + options + ["127.0.0.1"], text=True,
                                        capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(error, result.stderr)
                self.assertEqual(result.stdout, "")

    def test_invalid_delay_and_phase_values_are_rejected_before_connect(self):
        for option, value, error in (
            ("--set-delay", "-0.001", "Delay"),
            ("--set-delay", "680.001", "Delay"),
            ("--set-delay", "NaN", "Delay"),
            ("--set-delay", "0x1p-1", "Delay"),
            ("--set-delay", "1e+", "Delay"),
            ("--set-delay", "6.801e2", "Delay"),
            ("--set-delay", "-1e-3", "Delay"),
            ("--set-delay", "1e9999", "Delay"),
            ("--set-delay", "-1e-9999", "Delay"),
            ("--set-phase", "toggle", "Phase"),
        ):
            with self.subTest(option=option, value=value), socket.socket() as server:
                server.bind((BIND, 0))
                server.listen(1)
                server.setblocking(False)
                port = str(server.getsockname()[1])
                result = subprocess.run(RUNNER + [option, "InA", value, BIND, port],
                                        text=True, capture_output=True, timeout=6)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(error, result.stderr)
                self.assertEqual(result.stdout, "")
                with self.assertRaises(BlockingIOError):
                    server.accept()


if __name__ == "__main__":
    unittest.main()
