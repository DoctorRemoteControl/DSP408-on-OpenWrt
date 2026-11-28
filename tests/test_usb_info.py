"""Run the native USB discovery tool against an isolated Linux sysfs fixture."""

import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest


SOURCE = Path(__file__).resolve().parents[1] / "dsp408-usb-info.c"
DESCRIPTOR = "05010900a101150025ff19012908954075088102190129089102c0"


class UsbInfoTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="dsp408-usb-test.")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.sysfs = root / "sys"
        self.dev = root / "dev"
        self.sysfs.mkdir()
        self.dev.mkdir()
        self.binary = root / "dsp408-usb-info"

    def run_tool(self):
        build = subprocess.run(
            [
                *shlex.split(os.environ.get("CC", "cc")),
                "-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror",
                f'-DDSP408_HID_SYSFS="{self.sysfs}"',
                f'-DDSP408_HID_DEV="{self.dev}"',
                str(SOURCE), "-o", str(self.binary),
            ],
            capture_output=True, text=True,
        )
        self.assertEqual(build.returncode, 0, build.stderr)
        return subprocess.run([self.binary], capture_output=True, text=True)

    def device(self, number, hid_id, name, descriptor=None):
        node = f"hidraw{number}"
        parent = self.sysfs / node / "device"
        parent.mkdir(parents=True)
        (parent / "uevent").write_text(f"HID_NAME={name}\nHID_ID={hid_id}\n")
        if descriptor is not None:
            (parent / "report_descriptor").write_bytes(bytes.fromhex(descriptor))
        return self.dev / node

    def test_device_identification(self):
        self.device(0, "0003:0000168A:00000821", "Unrelated USB device")
        self.device(1, "0005:00000168:00000821", "Bluetooth device")
        device = self.device(6, "0003:00000168:00000821", "Musicrown Dsp Process", DESCRIPTOR)
        device.touch()
        missing_node = self.device(7, "0003:00000168:00000821", "DSP without device node")
        probe = self.run_tool()

        self.assertEqual(probe.returncode, 0, probe.stderr)
        self.assertIn("Musicrown Dsp Process [USB 0168:0821]", probe.stdout)
        self.assertIn(f"Device: {device}\n  Access: read=yes write=yes", probe.stdout)
        self.assertIn(f"HID report descriptor: {DESCRIPTOR}", probe.stdout)
        self.assertIn(f"Device: {missing_node}\n  Access: read=no write=no", probe.stdout)
        self.assertIn("HID report descriptor: unavailable", probe.stdout)
        self.assertNotIn("Unrelated", probe.stdout)
        self.assertNotIn("Bluetooth", probe.stdout)

    def test_empty_hid_class(self):
        probe = self.run_tool()

        self.assertEqual(probe.returncode, 1)
        self.assertEqual(probe.stdout, "")
        self.assertIn("No USB DSP with ID 0168:0821", probe.stderr)


if __name__ == "__main__":
    unittest.main()
