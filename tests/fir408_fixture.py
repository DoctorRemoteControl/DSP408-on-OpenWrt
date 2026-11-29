"""Synthetic FIR408 V0113P configuration for protocol and browser tests."""

import struct


CHANNEL_NAMES = ("Test A", "Test B", "Test C", "Test D", *(f"Test {i}" for i in range(1, 9)))


def configuration_bytes():
    data = bytearray(1556)
    data[2:16] = b"Demo Preset 19"
    data[1460:1468] = b"Test FIR"
    data[1492:1500] = b"Out1File"
    gains = (120, 120, 145, 145, 270, 220, 220, 220, 140, 140, 140, 140)
    for channel, (name, gain) in enumerate(zip(CHANNEL_NAMES, gains, strict=True)):
        if channel < 4:
            start = 16 + 138 * channel
            struct.pack_into("<4H", data, start + 8, 0, 299, 99, 0)  # Gate
            struct.pack_into("<6HBB", data, start + 112, 0, 49, 499, 0, 220, 170, 0x25, 0)
            eq_start, gain_offset, bands = start + 64, start + 130, 8
        else:
            output = channel - 4
            start = 568 + 108 * output
            routes = (3, 12, 4, 8, 1, 2, 1, 2)
            struct.pack_into("<5H", data, start + 8, routes[output], 280, 280, 280, 280)
            crossovers = (
                (30, 72, 18, 15), (19, 75, 18, 10), (66, 287, 10, 10), (66, 288, 10, 10),
                (88, 287, 10, 10), (88, 287, 10, 10), (88, 287, 10, 10), (88, 287, 10, 10),
            )
            struct.pack_into("<2H4B", data, start + 20, *crossovers[output], 16, 18)
            limits = (178, 194, 194, 194, 154, 154, 154, 154)
            struct.pack_into("<5H", data, start + 90, 15, 0, 999, 0, limits[output])
            eq_start, gain_offset, bands = start + 36, start + 100, 9

        data[start:start + 8] = name.encode("ascii").ljust(8, b"\x00")
        struct.pack_into("<3H", data, gain_offset, gain, 0, 0)
        struct.pack_into("<H", data, gain_offset + 6, 1 << (channel if channel < 4 else channel - 4))
        frequencies = tuple(12 + 30 * index for index in range(bands))
        if channel == 0:
            frequencies = (11, 48, 90, 131, 170, 209, 248, 290)
        elif channel == 11:
            frequencies = (300, 63, 95, 127, 158, 190, 222, 253, 0)
        for index, frequency in enumerate(frequencies):
            gain_raw, q_raw, kind = 120, 35, 0
            if channel == 11 and index == 0:
                gain_raw, kind = 240, 7
            if channel == 11 and index == 8:
                gain_raw, q_raw = 0, 0
            struct.pack_into("<2H2B", data, eq_start + index * 6, gain_raw, frequency, q_raw, kind)
        struct.pack_into("<H", data, 1436 + 2 * channel, (1 << bands) - 1)
    return data
