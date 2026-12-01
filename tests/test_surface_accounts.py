#!/usr/bin/env python3

import json
import subprocess
import unittest
from concurrent.futures import ThreadPoolExecutor

import test_accounts


PROFILE = {
    "version": 1,
    "id": "foyer-volume",
    "name": 'Main <surface> "Süd"',
    "columns": 2,
    "profile": {
        "version": 1,
        "name": "Foyer level",
        "nodes": [{"id": "level", "type": "fader", "min": -60, "max": 0, "initial": 0}],
        "bindings": [{"source": "level", "deviceId": "@selected", "channel": "Out1", "parameter": "gain"}],
    },
    "widgets": [
        {"id": "level", "type": "fader", "label": "Level", "control": "level", "span": 1},
        {"id": "meter", "type": "meter", "label": "Meter", "channel": "Out1", "span": 1},
    ],
    "scenes": [],
}
PASSWORD = "synthetic surface staff password"


class SurfaceAccountTest(unittest.TestCase):
    setUpClass = classmethod(test_accounts.AccountApiTest.setUpClass.__func__)
    setUp = test_accounts.AccountApiTest.setUp
    invoke = test_accounts.AccountApiTest.invoke
    login = test_accounts.AccountApiTest.login
    save_area = test_accounts.AccountApiTest.save_area
    save_user = test_accounts.AccountApiTest.save_user

    set_admin_password = test_accounts.AccountApiTest.set_admin_password

    def publish(self, admin, **options):
        fields = dict(action="save", id="foyer-volume", area="foyer", json=json.dumps(PROFILE, ensure_ascii=False),
                      policy="level,gain,Out1,-45,-6") | options
        return self.invoke("surfaces", fields, admin)

    def grant(self, admin, **options):
        fields = dict(action="save", username="sound", id="foyer-volume", widgets="level") | options
        return self.invoke("surface-grants", fields, admin)

    def test_staff_get_only_granted_widgets_across_several_areas(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_area(admin, id="stage", device="rack-b", channels="*")[0], 200)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        staff, session = self.login("sound", PASSWORD)
        self.assertEqual(session, {"username": "sound", "role": "surface", "area": None})
        self.assertEqual(self.invoke("surfaces", cookie=staff)[2], {"surfaces": []})

        self.assertEqual(self.publish(admin)[0], 200)
        stage = PROFILE | {"id": "stage-volume"}
        self.assertEqual(self.publish(admin, id="stage-volume", area="stage", json=json.dumps(stage))[0], 200)
        self.assertEqual(self.grant(admin, widgets="level")[0], 200)
        self.assertEqual(self.grant(admin, id="stage-volume", widgets="meter")[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[0], 200)
        surfaces = self.invoke("surfaces", cookie=staff)[2]["surfaces"]
        self.assertEqual([(s["id"], s["device"], s["widgets"]) for s in surfaces], [
            ("foyer-volume", "rack-a", ["level"]), ("stage-volume", "rack-b", ["meter"]),
        ])
        self.assertEqual(surfaces[0]["surface"], PROFILE)
        self.assertEqual(self.invoke("surface-grants", cookie=admin)[2]["grants"], [
            {"username": "sound", "surface": "foyer-volume", "widgets": ["level"]},
            {"username": "sound", "surface": "stage-volume", "widgets": ["meter"]},
        ])
        self.assertEqual(self.invoke("surface-grants", cookie=staff)[0], 403)
        self.assertEqual(self.publish(staff)[0], 403)
        self.assertEqual(self.grant(staff)[0], 403)
        self.assertEqual(self.grant(admin, action="delete")[0], 200)
        self.assertEqual([s["id"] for s in self.invoke("surfaces", cookie=staff)[2]["surfaces"]], ["stage-volume"])

    def test_publish_rejects_malformed_json_and_invalid_policy(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        for options in [
            {"json": '{"widgets":[]}\n, {"injected":true}'},
            {"json": json.dumps(PROFILE | {"widgets": [PROFILE["widgets"][0]] * 2})},
            {"policy": "other,gain,Out1,-45,-6"},
            {"policy": "meter,gain,Out1,-45,-6"},
            {"policy": "level,gain,Out2,-45,-6"},
            {"policy": "level,limiter,Out1,10,-10"},
        ]:
            with self.subTest(options=options):
                self.assertEqual(self.publish(admin, **options)[0], 400)
        self.assertEqual(self.invoke("surfaces", cookie=admin)[2], {"surfaces": []})

    def test_republish_revises_scope_and_prunes_removed_widget_grants(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        staff, _ = self.login("sound", PASSWORD)
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.grant(admin, widgets="level,meter")[0], 200)
        before = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        path = self.base / "surfaces.db"
        path.write_bytes(path.read_bytes().replace(b"level,gain,Out1,-45,-6", b"level,gain,Out1,-44,-6"))
        modified = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        self.assertNotEqual(modified["revision"], before["revision"])
        self.assertEqual(self.publish(admin, json=json.dumps(PROFILE | {"widgets": [PROFILE["widgets"][1]]}),
                                      policy="")[0], 200)
        republished = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        self.assertNotEqual(republished["revision"], modified["revision"])
        self.assertEqual(republished["widgets"], ["meter"])
        self.assertEqual(self.save_area(admin, device="rack-b", min_gain="-30")[0], 200)
        moved = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        self.assertNotEqual(moved["revision"], republished["revision"])
        self.assertEqual((moved["device"], moved["min_gain"]), ("rack-b", -30))
        self.assertEqual(self.invoke("areas", {"action": "delete", "id": "foyer"}, admin)[0], 409)

    def test_fixed_device_surface_cannot_follow_a_reassigned_area(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin, device="rack-a")[0], 200)
        self.assertEqual(self.save_area(admin, id="stage", device="rack-b")[0], 200)
        binding = PROFILE["profile"]["bindings"][0] | {"deviceId": "rack-a"}
        fixed = PROFILE | {"profile": PROFILE["profile"] | {"bindings": [binding]}}
        self.assertEqual(self.publish(admin, area="stage", json=json.dumps(fixed))[0], 400)
        self.assertEqual(self.publish(admin, json=json.dumps(fixed))[0], 200)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        self.assertEqual(self.grant(admin)[0], 200)
        staff, _ = self.login("sound", PASSWORD)

        def write_status(surface):
            return subprocess.run([self.runner, self.base, self.runtime, "surface-write"], env={
                "HTTP_COOKIE": staff, "TEST_SURFACE": surface["id"], "TEST_REVISION": surface["revision"],
            }).returncode

        original = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        self.assertEqual(write_status(original), 0)
        self.assertEqual(self.save_area(admin, device="rack-b")[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[2], {"surfaces": []})
        admin_record = self.invoke("surfaces", cookie=admin)[2]["surfaces"][0]
        self.assertEqual(admin_record["device"], "rack-b")
        self.assertEqual(write_status(original), 3)
        self.assertEqual(write_status(admin_record), 3)
        self.assertEqual(self.publish(admin, action="delete")[0], 200)

    def test_publish_rejects_malformed_and_conflicting_binding_device_ids(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        sample = PROFILE["profile"]["bindings"][0]
        cases = [[sample | {"deviceId": value}] for value in (None, {}, "rack a", "")]
        cases += [[sample | {"deviceId": "rack-a"}, sample | {"deviceId": "rack-b", "channel": "Out3"}]]
        for bindings in cases:
            with self.subTest(bindings=bindings):
                surface = PROFILE | {"profile": PROFILE["profile"] | {"bindings": bindings}}
                self.assertEqual(self.publish(admin, json=json.dumps(surface))[0], 400)
        duplicate = json.dumps(PROFILE).replace('"deviceId": "@selected"', '"deviceId": "rack-b", "deviceId": "rack-a"')
        self.assertEqual(self.publish(admin, json=duplicate)[0], 400)

    def test_deleted_users_and_surfaces_cannot_recover_their_old_grants(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.grant(admin)[0], 200)
        staff, _ = self.login("sound", PASSWORD)
        self.assertEqual(self.invoke("users", {"action": "delete", "username": "sound"}, admin)[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[0], 401)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        staff, _ = self.login("sound", PASSWORD)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[2], {"surfaces": []})

        self.assertEqual(self.grant(admin)[0], 200)
        self.assertEqual(self.publish(admin, action="delete")[0], 200)
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[2], {"surfaces": []})

    def test_large_publish_and_concurrent_grants_preserve_the_registry(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        for username in ["sound", "lights"]:
            self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD, username=username)[0], 200)
        self.assertEqual(self.publish(admin, json=" " * 4000 + json.dumps(PROFILE))[0], 200)
        with ThreadPoolExecutor(max_workers=2) as pool:
            work = [pool.submit(self.grant, admin, username=username) for username in ["sound", "lights"]]
            self.assertEqual([result.result()[0] for result in work], [200, 200])
        self.assertEqual({grant["username"] for grant in self.invoke("surface-grants", cookie=admin)[2]["grants"]},
                         {"sound", "lights"})
        path = self.base / "surfaces.db"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        path.chmod(0o644)
        self.assertEqual(self.invoke("surfaces", cookie=admin)[0], 503)


if __name__ == "__main__":
    unittest.main()
