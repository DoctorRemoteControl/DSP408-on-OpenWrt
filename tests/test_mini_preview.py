"""Exercise the Mini preview through the same HTTP entry points used by its browser."""

from contextlib import closing
from http.client import HTTPConnection
import json
from threading import Thread
from unittest.mock import patch
import unittest

from run_mini_preview import Handler, WEB, make_server


class MiniPreviewTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.enterClassContext(patch.object(Handler, 'log_request', lambda *args: None))
        cls.server = make_server(0)
        cls.thread = Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.thread.join()
        cls.server.server_close()

    def request(self, path, data=None, expected=200):
        with closing(HTTPConnection(*self.server.server_address)) as conn:
            method = 'GET' if data is None else 'POST'
            headers = {'Content-Type': 'application/json'} if data is not None else {}
            conn.request(method, path, json.dumps(data) if data is not None else None, headers)
            reply = conn.getresponse()
            body = reply.read().decode()
            self.assertEqual(reply.status, expected, body)
            return json.loads(body) if reply.getheader('Content-Type') == 'application/json' else body

    def test_meter_page_serves_its_shared_control_icons(self):
        with closing(HTTPConnection(*self.server.server_address)) as conn:
            conn.request('GET', '/mini/control-icons.svg')
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(response.getheader('Content-Type'), 'image/svg+xml')
            self.assertEqual(response.read(), (WEB / 'control-icons.svg').read_bytes())

    def test_fill_overwrite_factory_recall_and_readback_for_each_model(self):
        for path, firmware in (('mini', '4x4MINI V010'), ('mini-pro', '4x4MINIPRO V010')):
            with self.subTest(model=path):
                root = '/' + path + '/'
                def get(op):
                    return self.request(root + 'cgi-bin/dsp/v1/' + op)

                def change(op, slot, name=None, expected=200):
                    revision = get('presets-json')['simulation_revision']
                    body = dict(slot=slot, revision=revision)
                    if name is not None:
                        body['name'] = name
                    return self.request(root + 'simulation/' + op, body, expected)

                self.assertIn('data-mini-simulation', self.request(root))
                self.assertEqual(self.request(root + 'initial-meters.json')['firmware'], firmware)
                directory = get('presets-json')
                self.assertEqual(directory['active_name'], 'Unsaved Live')
                self.assertEqual(get('active-preset-slot')['slot'], 'U07')
                self.assertTrue(directory['slots'][0]['available'])
                self.assertFalse(directory['slots'][1]['available'])
                self.assertEqual(get('test-tone')['source'], 'sine')
                change('store', 'U00', 'Invalid slot', 400)
                change('store', 'U01', '012345678901234', 400)
                change('store', 'U01', '漢', 400)
                change('store', 'F00', 'Forbidden', 400)
                change('recall', 'U02', expected=400)
                change('recall', 'U30')
                saved = get('channel-status')['channels']
                self.assertIn('U30', saved[0]['name'])
                self.assertEqual(get('test-tone')['source'], 'analog')
                change('store', 'U02', 'Saved')
                self.assertEqual(get('active-preset-slot')['slot'], 'U02')
                self.assertEqual(get('presets-json')['slots'][1],
                                 dict(slot='U02', available=True, name='Saved'))
                stale = get('presets-json')['simulation_revision']
                change('recall', 'F00')
                self.assertNotEqual(get('channel-status')['channels'], saved)
                self.assertEqual(get('presets-json')['active_name'], 'Default Preset')
                self.request(root + 'simulation/store', dict(slot='U02', name='Wrong', revision=stale), 409)
                change('recall', 'U02')
                self.assertEqual(get('channel-status')['channels'], saved)
                change('store', 'U01', '')
                self.assertTrue(get('presets-json')['slots'][0]['available'])
                self.assertEqual(get('presets-json')['slots'][0]['name'], '')
                change('recall', 'U01')
                self.assertEqual(get('presets-json')['active_name'], '')
                change('store', 'U01', 'Bühne')
                change('recall', 'F00')
                self.assertEqual(get('presets-json')['slots'][0]['name'], 'Bühne')
                change('recall', 'U01')
                self.assertEqual(get('channel-status')['preset_name'], 'Bühne')
                self.assertEqual(get('presets-json')['active_name'], 'Bühne')
                change('store', 'U01', 'A\0ignored')
                self.assertEqual(get('presets-json')['active_name'], 'A')
                self.request(root + 'cgi-bin/dsp/v1/preset-store', {}, 404)
                for op in ('matrix-json', 'crossovers-json', 'mini-links-json', 'peq-json?channel=Out4',
                           'gates-json', 'output-compressors-json', 'meters'):
                    self.assertEqual(get(op)['firmware'], firmware)


if __name__ == '__main__':
    unittest.main()
