"""Offline uplink tests. Set DSP408_WLAN_TEST_JSHN to OpenWrt's host jshn.sh."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / 'dsp408-wlan.sh'
JSHN = os.environ.get('DSP408_WLAN_TEST_JSHN', '/usr/share/libubox/jshn.sh')


class WlanHelperTests(unittest.TestCase):
    def setUp(self):
        if not shutil.which('busybox'):
            self.skipTest('requires BusyBox ash')
        self.directory = tempfile.TemporaryDirectory(prefix='dsp408-wlan-test.')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.config = self.root / 'config'
        self.config.mkdir()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.state = self.root / 'state'
        self.env = os.environ | {
            'PATH': f'{self.bin}:{os.environ["PATH"]}',
            'DSP408_WLAN_CONFIG_DIR': str(self.config),
            'DSP408_WLAN_STATE_DIR': str(self.state),
            'DSP408_WLAN_JSHN': JSHN,
            'DSP408_WLAN_FIREWALL': str(self.bin / 'firewall'),
            'DSP408_WLAN_WAIT': '1',
            'DSP408_TEST_ROOT': str(self.root),
        }
        (self.config / 'network').write_text(
            "config interface 'lan'\n\toption proto 'static'\n"
            "\toption ipaddr '192.168.0.2'\n\toption netmask '255.255.255.0'\n")
        (self.config / 'wireless').write_text(
            "config wifi-device 'radio0'\n\toption band '2g'\n\toption channel '11'\n"
            "config wifi-device 'radio1'\n\toption band '5g'\n\toption channel 'auto'\n\toption disabled '1'\n"
            "config wifi-iface 'access_point'\n\toption device 'radio0'\n\toption mode 'ap'\n"
            "\toption network 'lan'\n\toption ssid 'DSP408'\n\toption encryption 'psk2'\n"
            "\toption key 'fixed-test-ap-key'\n")
        (self.config / 'firewall').write_text(
            "config defaults\n\toption input 'REJECT'\n"
            "config zone\n\toption name 'lan'\n\tlist network 'lan'\n")
        self.make_command('firewall', 'test "$1" = reload\n')
        self.make_command('ubus', '''
case "$4/$5" in
    iwinfo/scan)
        case "$6" in
            *radio0*) cat "$DSP408_TEST_ROOT/scan.2g" ;;
            *radio1*) cat "$DSP408_TEST_ROOT/scan.5g" ;;
            *) exit 1 ;;
        esac ;;
    iwinfo/info) cat "$DSP408_TEST_ROOT/association" ;;
    network/reload) : ;;
    network.interface.dsp_uplink/up|network.interface.dsp_uplink/down) : ;;
    network.interface.dsp_uplink/status) cat "$DSP408_TEST_ROOT/lease" ;;
    *) exit 1 ;;
esac
''')
        self.lease('10.50.1.4', 24)
        self.associate('Cafe')

    def make_command(self, name, body):
        command = self.bin / name
        command.write_text('#!/bin/sh\n' + body)
        command.chmod(0o755)

    def lease(self, ip, mask):
        (self.root / 'lease').write_text(json.dumps({
            'up': True, 'proto': 'dhcp', 'l3_device': 'dsp-uplink',
            'ipv4-address': [{'address': ip, 'mask': mask}],
        }))

    def associate(self, ssid, bssid='02:11:22:33:44:AA'):
        (self.root / 'association').write_text(json.dumps({'ssid': ssid, 'bssid': bssid}))

    def invoke(self, action, data=None, expected_code=0):
        result = subprocess.run(['busybox', 'ash', str(SCRIPT), action], input=data, capture_output=True,
                                text=True, timeout=10, env=self.env)
        self.assertEqual(result.stderr, '')
        self.assertEqual(result.returncode, expected_code, result.stdout)
        return json.loads(result.stdout)

    def finish(self):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            status = self.invoke('status')
            if status['phase'] != 'connecting' and not (self.state / 'worker').is_dir():
                return status
            time.sleep(.05)
        self.fail('worker did not finish')

    def require_openwrt_tools(self):
        if not shutil.which('uci') or not shutil.which('jshn') or not Path(JSHN).is_file():
            self.skipTest('requires host uci, jshn, and jshn.sh')

    def uci(self, option):
        return subprocess.check_output(['uci', '-q', '-c', str(self.config), 'get', option],
                                       text=True, env=self.env).rstrip('\n')

    def test_status_is_idle_before_first_connection(self):
        self.assertEqual(self.invoke('status'), {'ok': True, 'phase': 'idle'})

    def test_invalid_channels_fail_before_writing_state(self):
        result = self.invoke('connect', '2g\nCafe\n\n36\n', expected_code=1)
        self.assertFalse(result['ok'])
        self.assertEqual(self.invoke('status')['phase'], 'idle')

    def test_rejects_untrusted_runtime_paths(self):
        alternate = self.root / 'alternate'
        alternate.mkdir(mode=0o700)
        self.state.symlink_to(alternate, target_is_directory=True)
        self.assertFalse(self.invoke('status', expected_code=1)['ok'])
        self.state.unlink()
        self.state.mkdir(mode=0o755)
        self.assertFalse(self.invoke('status', expected_code=1)['ok'])

    def test_scan_escapes_ssid_and_excludes_own_ap_and_sae_only(self):
        self.require_openwrt_tools()
        (self.root / 'scan.2g').write_text(json.dumps({'results': [
            {'ssid': 'Cafe "A"\\', 'mhz': 2437, 'channel': 6, 'signal': -55,
             'encryption': {'enabled': True, 'wpa': [2, 3], 'authentication': ['psk', 'sae']}},
            {'ssid': 'DSP408', 'mhz': 2437, 'channel': 6, 'signal': -10,
             'encryption': {'enabled': False}},
        ]}))
        (self.root / 'scan.5g').write_text(json.dumps({'results': [
            {'ssid': 'Open', 'mhz': 5180, 'channel': 36, 'signal': -69,
             'encryption': {'enabled': False}},
            {'ssid': 'SAE only', 'mhz': 5180, 'channel': 36, 'signal': -44,
             'encryption': {'enabled': True, 'wpa': [3], 'authentication': ['sae']}},
        ]}))
        self.assertEqual(self.invoke('scan'), {'ok': True, 'networks': [
            {'ssid': 'Cafe "A"\\', 'band': '2g', 'channel': 6, 'signal': -55, 'secure': True},
            {'ssid': 'Open', 'band': '5g', 'channel': 36, 'signal': -69, 'secure': False},
        ]})
        self.assertEqual(list(self.state.iterdir()), [])

    def test_connect_keeps_lan_ap_and_does_not_leak_key(self):
        self.require_openwrt_tools()
        key = r"it's complicated \ $() #"
        name = "Café's Wi-Fi \\"
        self.associate(name)
        self.make_command('iw', "printf '\\tSSID: Caf\\\\xc3\\\\xa9\\n'\n")
        first = self.invoke('connect', f"2g\n{name}\n{key}\n6\n")
        self.assertEqual(first, {'ok': True, 'phase': 'connecting'})
        status = self.finish()
        self.assertEqual(status['phase'], 'connected', status)
        self.assertEqual(status['ssid'], name)
        self.assertNotIn(key, json.dumps(status))
        self.assertEqual(self.uci('wireless.dsp408_uplink.key'), key)
        self.assertEqual(self.uci('wireless.radio0.channel'), '6')
        self.assertEqual(self.uci('wireless.access_point.key'), 'fixed-test-ap-key')
        self.assertEqual(self.uci('firewall.dsp408_uplink.input'), 'REJECT')
        self.assertEqual(self.uci('firewall.dsp408_uplink.forward'), 'REJECT')
        self.assertEqual(self.uci('firewall.dsp408_uplink.masq'), '1')
        self.assertEqual(self.uci('firewall.dsp408_lan_uplink'), 'forwarding')
        self.assertEqual(self.uci('firewall.dsp408_lan_uplink.src'), 'lan')
        self.assertEqual(self.uci('firewall.dsp408_lan_uplink.dest'), 'dsp_uplink')
        self.assertEqual(self.uci('firewall.dsp408_lan_uplink.family'), 'ipv4')
        self.assertEqual(self.uci('network.lan.ipaddr'), '192.168.0.2')
        for entry in self.state.iterdir():
            self.assertTrue(entry.is_file(), entry)
            self.assertNotIn(key, entry.read_text())

        self.associate('Open')
        self.invoke('connect', '5g\nOpen\n\n36\n')
        self.assertEqual(self.finish()['phase'], 'connected')
        self.assertEqual(self.uci('wireless.radio0.channel'), '11')
        self.assertEqual(self.uci('wireless.radio1.disabled'), '0')
        self.assertEqual(self.uci('wireless.dsp408_uplink.encryption'), 'none')
        self.assertEqual(self.uci('firewall.dsp408_uplink.masq'), '1')
        self.assertEqual(self.uci('firewall.dsp408_lan_uplink.dest'), 'dsp_uplink')

        (self.root / 'lease').write_text('{"up": false}')
        self.assertEqual(self.invoke('status')['phase'], 'error')

    def test_dhcp_lease_without_valid_association_rolls_back(self):
        self.require_openwrt_tools()
        self.associate('Cafe', '00:00:00:00:00:00')
        self.invoke('connect', '2g\nCafe\n\n6\n')
        status = self.finish()
        self.assertEqual(status['phase'], 'rolled-back', status)
        self.assertIn('Could not verify the connection', status['message'])

    def test_supernet_conflict_restores_all_three_files_exactly(self):
        self.require_openwrt_tools()
        before = {path.name: path.read_bytes() for path in self.config.iterdir()}
        self.lease('192.169.4.4', 15)
        self.invoke('connect', '2g\nCafe\n\n6\n')
        status = self.finish()
        self.assertEqual(status['phase'], 'rolled-back', status)
        self.assertIn('192.168.0.0/24', status['message'])
        self.assertEqual({path.name: path.read_bytes() for path in self.config.iterdir()}, before)

    def test_preserves_uncommitted_uci_changes(self):
        self.require_openwrt_tools()
        delta = self.root / 'user-delta'
        delta.mkdir()
        self.env['DSP408_TEST_UCI'] = shutil.which('uci')
        self.make_command('uci', 'exec "$DSP408_TEST_UCI" -t "$DSP408_TEST_ROOT/user-delta" "$@"\n')
        subprocess.run(['uci', '-c', str(self.config), 'set', 'wireless.access_point.ssid=Edited'],
                       check=True, env=self.env)
        original = (self.config / 'wireless').read_bytes()
        staged = (delta / 'wireless').read_bytes()
        self.invoke('connect', '2g\nCafe\n\n6\n')
        self.assertEqual(self.finish()['phase'], 'error')
        self.assertEqual((self.config / 'wireless').read_bytes(), original)
        self.assertEqual((delta / 'wireless').read_bytes(), staged)

    def test_keeps_private_original_snapshot_when_runtime_restore_fails(self):
        self.require_openwrt_tools()
        self.make_command('firewall', 'exit 1\n')
        original = (self.config / 'wireless').read_bytes()
        self.invoke('connect', '2g\nCafe\nsynthetic-new-key\n6\n')
        self.assertEqual(self.finish()['phase'], 'error')
        recovery, = self.state.glob('recovery.*')
        self.assertEqual(recovery.stat().st_mode & 0o777, 0o700)
        self.assertEqual((recovery / 'before' / 'wireless').read_bytes(), original)
        self.assertEqual((self.config / 'wireless').read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
