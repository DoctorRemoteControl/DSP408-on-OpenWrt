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
    def test_enable_and_revoke_commit_together_even_on_conflict_or_write_failure(self):
        admin = self.prepare_sharing("sound")
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.grant(admin)[0], 200)
        self.assertEqual(self.invoke("users", dict(action="enabled", username="sound", enabled="0"), admin)[0], 200)
        def user():
            return next(u for u in self.invoke("users", cookie=admin)[2]["users"] if u["username"] == "sound")
        edit = dict(action="save", username="sound", role="surface", enabled="1", area="",
                    recipient_revision=user()["recipient_revision"])
        revision = self.published_revision(admin)
        def save(rev):
            return self.invoke("users", dict(edit, assignments=f"foyer-volume:{rev}:level:"), admin)[0]
        self.assertEqual(save("0" * 64), 409)
        self.assertFalse(user()["enabled"])
        blocker = self.base / ".accounts.tmp"
        blocker.mkdir()
        self.assertGreaterEqual(save(revision), 500)
        self.assertFalse(user()["enabled"])
        self.assertEqual(self.shared_widgets(admin), {"sound": ["level"]})
        blocker.rmdir()
        self.assertEqual(save(revision), 200)
        self.assertTrue(user()["enabled"])
        self.assertEqual(self.shared_widgets(admin), {})

    def test_inline_publication_and_multiple_grants_are_one_change(self):
        from urllib.parse import quote
        admin = self.prepare_sharing("sound")
        self.assertEqual(self.publish(admin)[0], 200)
        draft = quote(json.dumps(PROFILE | {"id": "second"}))
        existing = f"foyer-volume:{self.published_revision(admin)}::level"
        new = f"second:new::meter:foyer:{self.foyer_scope}:{draft}:level,gain,Out1,-45,-6"
        def create(rows):
            return self.invoke("users", dict(action="create", username="staff", role="surface", password=PASSWORD,
                                             enabled="1", assignments="\n".join(rows)), admin)[0]
        self.assertEqual(create([new, existing + "bad"]), 400)
        self.assertEqual(len(self.invoke("surfaces", cookie=admin)[2]["surfaces"]), 1)
        self.assertEqual(create([existing, new]), 200)
        staff, _ = self.login("staff", PASSWORD)
        self.assertEqual({s["id"]: s["widgets"] for s in self.invoke("surfaces", cookie=staff)[2]["surfaces"]},
                         {"foyer-volume": ["level"], "second": ["meter"]})

    def test_reader_completes_interrupted_account_commit_before_access(self):
        admin = self.prepare_sharing("sound")
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.grant(admin)[0], 200)
        db = self.base / "surfaces.db"
        enabled = (self.base / "accounts.tsv").read_bytes()
        self.assertEqual(self.invoke("users", dict(action="enabled", username="sound", enabled="0"), admin)[0], 200)
        for path, data in [(".permissions-surfaces.next", db.read_bytes().split(b"grant\t")[0]),
                           (".permissions-accounts.next", enabled)]:
            file = self.base / path
            file.touch(mode=0o600)
            file.write_bytes(data)
        self.assertEqual(self.shared_widgets(admin), {})
        self.assertEqual((self.base / "accounts.tsv").read_bytes(), enabled)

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

    def prepare_sharing(self, *usernames):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        for username in usernames:
            self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD, username=username)[0], 200)
        self.foyer_scope = self.area_revisions(admin)["foyer"]
        users = self.invoke("users", cookie=admin)[2]["users"]
        self.recipients = {user["username"]: user["recipient_revision"] for user in users if user["role"] == "surface"}
        return admin

    def area_revisions(self, admin):
        return {area["id"]: area["scope_revision"] for area in self.invoke("areas", cookie=admin)[2]["areas"]}

    def share(self, admin, **options):
        return self.publish(admin, **({"action": "share", "scope_revision": self.foyer_scope} | options))

    def change(self, username, previous, widgets):
        return f"{username}:{self.recipients[username]}:{previous}:{widgets}"

    def published_revision(self, admin):
        return self.invoke("surfaces", cookie=admin)[2]["surfaces"][0]["revision"]

    def shared_widgets(self, admin):
        grants = self.invoke("surface-grants", cookie=admin)[2]["grants"]
        return {grant["username"]: grant["widgets"] for grant in grants}

    def level_write_status(self, staff, surface):
        return subprocess.run([self.runner, self.base, self.runtime, "surface-write"], env={
            "HTTP_COOKIE": staff, "TEST_SURFACE": surface["id"], "TEST_REVISION": surface["revision"],
        }).returncode

    def test_direct_functions_persist_preserve_and_revoke_with_the_account(self):
        admin, _ = self.login()
        rows = "rack-a|gain|Out1,Out3|-40|-6\nrack-b|matrix-route-InA|Out8|0|1"
        create = dict(action="create", username="sound", role="surface", enabled="1", password=PASSWORD,
                      functions=rows, manage_accounts="0")
        status, _, created = self.invoke("users", create, admin)
        self.assertEqual(status, 200, created)
        revision = created["recipient_revision"]
        expected = [dict(device="rack-a", operation="gain", channels=["Out1", "Out3"], min=-40, max=-6),
                    dict(device="rack-b", operation="matrix-route-InA", channels=["Out8"], min=0, max=1)]
        cookie, session = self.login("sound", PASSWORD)
        self.assertEqual((session["functions"], session["manage_accounts"], session["recipient_revision"]),
                         (expected, False, revision))
        roster = self.invoke("users", cookie=admin)[2]["users"][1]
        self.assertEqual((roster["functions"], roster["manage_accounts"]), (expected, False))
        update = dict(action="save", username="sound", role="surface", recipient_revision=revision)
        self.assertEqual(self.invoke("users", update, admin)[2]["recipient_revision"], revision)
        self.assertEqual(self.invoke("session", cookie=cookie)[2], session)
        self.assertEqual(self.invoke("users", update | {"functions": ""}, admin)[0], 200)
        self.assertEqual(self.invoke("users", update | {"manage_accounts": "1"}, admin)[0], 409)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.assertEqual(self.login("sound", PASSWORD)[1]["functions"], [])

    def test_removed_device_permissions_can_be_kept_or_removed_during_other_edits(self):
        admin = self.prepare_sharing("sound")
        save = dict(action="save", username="sound", role="surface")
        dormant = "old-rack|gain|Out1,Out3|-30|-6"
        self.assertEqual(self.invoke("users", save | {"functions": dormant}, admin, allowed_devices="old-rack,rack-a")[0], 200)

        def edit(*rows):
            return self.invoke("users", save | {"functions": "\n".join(rows)}, admin, allowed_devices="rack-a")[0]

        active = "rack-a|mute|Out8|0|1"
        self.assertEqual(edit(active, "old-rack|gain|Out3,Out1|-30.0|-6.00"), 200)
        cookie, kept = self.login("sound", PASSWORD)
        self.assertEqual(kept["functions"][1], dict(device="old-rack", operation="gain", channels=["Out1", "Out3"],
                                                    min=-30, max=-6))
        for changed in ("old-rack|gain|Out1|-30|-6", "old-rack|gain|Out1,Out3|-40|-6",
                        "old-rack|gain|Out1,Out3|-30|-7", "old-rack|mute|Out1|0|1"):
            with self.subTest(changed=changed):
                self.assertEqual(edit(active, changed), 400)
        self.assertEqual(edit(active, dormant, "old-rack|gain|Out5|-30|-6"), 400)
        self.assertEqual(self.invoke("session", cookie=cookie)[2], kept)
        self.assertEqual(edit(active), 200)
        self.assertEqual(edit(active, dormant), 400)

    def test_direct_function_validation_is_atomic(self):
        admin = self.prepare_sharing("sound")
        save = dict(action="save", username="sound", role="surface")
        original = "rack-a|limiter|Out3|-30|-12"
        self.assertEqual(self.invoke("users", save | {"functions": original}, admin)[0], 200)
        staff, session = self.login("sound", PASSWORD)
        for row in ("rack-b|gain|Out1|-30|0", "rack-a|unknown|Out2|0|1", "rack-a|gain|*|-60|0",
                    "rack-a|gain|Out2,Out2|-30|0", "rack-a|gain|Out2|-70|0", "rack-a|gain|Out2|0|-1",
                    "rack-a|limiter|InA|-30|-10", "rack-a|matrix-gain-InE|Out2|-30|0",
                    "rack-a|peq-gain-9|InA|-2|2", "rack-a|gate-attack|Out2|3|5", "rack-a|gain|Out2|nan|0",
                    "rack-a|gain|Out2|-10|1\nrack-a|gain|Out2,Out3|-5|3",
                    "\n".join(f"d{n}|gain|Out1|-20|0" for n in range(129))):
            with self.subTest(row=row):
                devices = ",".join(f"d{n}" for n in range(129)) if row.startswith("d0|") else "rack-a"
                self.assertEqual(self.invoke("users", save | {"functions": row}, admin, allowed_devices=devices)[0], 400)
        for bad in ({"manage_accounts": "true"}, {"manage_accounts": "1", "role": "admin"},
                    {"functions": original, "role": "admin"}):
            self.assertEqual(self.invoke("users", save | bad, admin)[0], 400)
        self.assertEqual(self.invoke("session", cookie=staff)[2], session)
        path = self.base / "accounts.tsv"
        path.write_text(path.read_text().replace("limiter", "unknown-leaf"))
        self.assertEqual(self.invoke("session", cookie=staff)[0], 503)

    def test_concurrent_function_and_management_edits_compare_the_reviewed_account(self):
        admin = self.prepare_sharing("sound")
        reviewed = self.recipients["sound"]
        base = dict(action="save", username="sound", role="surface", recipient_revision=reviewed)
        edits = [{"functions": "rack-a|gain|Out3|-21|-6"}, {"manage_accounts": "1"}]
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(lambda edit: self.invoke("users", base | edit, admin)[0], edits))
        self.assertEqual(sorted(statuses), [200, 409])
        _, session = self.login("sound", PASSWORD)
        self.assertEqual((len(session["functions"]), session["manage_accounts"]),
                         (1, False) if statuses[0] == 200 else (0, True))

    def test_failed_permissions_save_keeps_existing_sessions_and_assignments(self):
        admin = self.prepare_sharing("sound")
        staff, session = self.login("sound", PASSWORD)
        (self.base / ".accounts.tmp").mkdir()
        update = dict(action="save", username="sound", role="surface", recipient_revision=session["recipient_revision"],
                      functions="rack-a|mute|Out1|0|1", manage_accounts="1")
        self.assertEqual(self.invoke("users", update, admin)[0], 503)
        self.assertEqual(self.invoke("session", cookie=staff)[2], session)
        self.assertEqual(self.invoke("users", cookie=staff)[0], 403)

    def test_account_manager_administers_only_ordinary_recipients(self):
        admin = self.prepare_sharing("manager", "other-manager", "crew")
        self.assertEqual(self.save_user(admin, role="admin", area="", username="super", password=PASSWORD)[0], 200)
        self.assertEqual(self.save_user(admin, username="legacy", password=PASSWORD)[0], 200)
        for name in ("manager", "other-manager"):
            self.assertEqual(self.invoke("users", dict(action="save", username=name, role="surface",
                                                       manage_accounts="1"), admin)[0], 200)
        manager, session = self.login("manager", PASSWORD)
        self.assertIs(session["manage_accounts"], True)
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=manager)[2]["surfaces"], [])
        self.assertEqual(self.invoke("surface-catalog", cookie=manager)[2]["surfaces"][0]["widgets"], ["level", "meter"])
        self.assertEqual(self.invoke("surface-grants", cookie=manager)[0], 200)
        self.assertEqual(self.invoke("areas", cookie=manager)[0], 200)
        self.assertEqual(self.save_area(manager, id="stage")[0], 403)
        self.assertEqual(self.publish(manager)[0], 403)
        self.assertEqual(self.invoke("users", cookie=manager)[0], 200)
        new_user = dict(action="create", username="support", role="surface", enabled="1", password=PASSWORD)
        self.assertEqual(self.invoke("users", new_user, manager)[0], 200)
        self.assertEqual(self.grant(manager, username="support")[0], 200)
        self.assertEqual(self.grant(manager, username="support", action="delete")[0], 200)
        self.assertEqual(self.invoke("users", new_user | {"role": "admin", "username": "x"}, manager)[0], 403)
        self.assertEqual(self.invoke("users", new_user | {"manage_accounts": "1", "username": "x"}, manager)[0], 403)
        for name in ("dsp", "super", "manager", "other-manager", "legacy"):
            for action in ("delete", "password", "enabled", "save"):
                with self.subTest(name=name, action=action):
                    self.assertEqual(self.invoke("users", new_user | {"username": name, "action": action}, manager)[0], 403)
            self.assertEqual(self.grant(manager, username=name)[0], 403)
        self.assertEqual(self.invoke("users", dict(action="save", username="support", role="surface",
                                                   functions="rack-a|mute|Out1|0|1"), manager)[0], 200)
        self.assertEqual(self.invoke("users", dict(action="delete", username="support"), manager)[0], 200)
        self.assertEqual(self.invoke("users", dict(action="save", username="manager", role="surface",
                                                   manage_accounts="0"), admin)[0], 200)
        self.assertEqual(self.invoke("users", cookie=manager)[0], 401)

    def test_new_publication_requires_the_reviewed_target_area(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.publish(admin, action="share", revision="new", grants="")[0], 400)
        areas = self.invoke("areas", cookie=admin)[2]["areas"]
        scope = areas[0]["scope_revision"]
        self.assertRegex(scope, r"^[0-9a-f]{64}$")
        for field, value in [("device", "rack-b"), ("channels", "Out1"), ("min_gain", "-35"), ("max_gain", "-5")]:
            with self.subTest(field=field):
                self.assertEqual(self.save_area(admin, **{field: value})[0], 200)
                self.assertEqual(self.publish(admin, action="share", revision="new", grants="", scope_revision=scope)[0], 409)
                self.assertEqual(self.invoke("surfaces", cookie=admin)[2]["surfaces"], [])
        self.assertEqual(self.save_area(admin, name="New display name")[0], 200)
        self.assertEqual(self.publish(admin, action="share", revision="new", grants="", scope_revision=scope)[0], 200)

    def test_moving_a_surface_checks_the_target_scope_and_preserves_existing_grants_on_conflict(self):
        admin = self.prepare_sharing("sound")
        self.assertEqual(self.save_area(admin, id="stage", device="rack-b")[0], 200)
        target = self.area_revisions(admin)["stage"]
        self.assertEqual(self.share(admin, revision="new", grants=self.change("sound", "", "level"))[0], 200)
        revision = self.published_revision(admin)
        self.assertEqual(self.save_area(admin, id="stage", device="rack-c")[0], 200)
        self.assertEqual(self.share(admin, area="stage", revision=revision, scope_revision=target,
                                    grants=self.change("sound", "level", ""))[0], 409)
        surface = self.invoke("surfaces", cookie=admin)[2]["surfaces"][0]
        self.assertEqual((surface["area"], surface["revision"]), ("foyer", revision))
        self.assertEqual(self.shared_widgets(admin), {"sound": ["level"]})

    def test_recreated_recipient_cannot_inherit_a_pending_share_or_account_edit(self):
        admin = self.prepare_sharing("sound", "lights")
        old = self.recipients["sound"]
        users = self.invoke("users", cookie=admin)[2]["users"]
        self.assertNotIn("recipient_revision", next(user for user in users if user["role"] == "admin"))
        self.assertEqual(self.invoke("users", {"action": "delete", "username": "sound"}, admin)[0], 200)
        created = self.save_user(admin, role="surface", area="", password=PASSWORD)[2]["recipient_revision"]
        self.assertNotEqual(created, old)
        self.assertEqual(self.publish(admin)[0], 200)
        revision = self.published_revision(admin)
        self.assertEqual(self.share(admin, revision=revision, grants="\n".join([
            self.change("lights", "", "meter"), self.change("sound", "", "level"),
        ]))[0], 409)
        self.assertEqual(self.grant(admin, previous="", recipient_revision=old)[0], 409)
        self.assertEqual(self.shared_widgets(admin), {})
        self.assertEqual(self.published_revision(admin), revision)
        action = {"action": "enabled", "username": "sound", "enabled": "0"}
        self.assertEqual(self.invoke("users", action | {"recipient_revision": old}, admin)[0], 409)
        updated = self.invoke("users", action | {"recipient_revision": created}, admin)[2]["recipient_revision"]
        self.assertNotEqual(updated, created)
        self.assertEqual(self.grant(admin, previous="", recipient_revision=created)[0], 409)
        self.assertEqual(self.grant(admin, previous="", recipient_revision=updated)[0], 200)
        self.assertEqual(self.grant(admin, action="delete", recipient_revision=created)[0], 409)
        self.assertEqual(self.shared_widgets(admin), {"sound": ["level"]})

    def test_grant_only_sharing_keeps_an_open_operator_surface_and_enforces_new_grants(self):
        admin = self.prepare_sharing("sound", "lights")
        self.assertEqual(self.share(admin, revision="new", grants=self.change("sound", "", "level"))[0], 200)
        sound, _ = self.login("sound", PASSWORD)
        opened = self.invoke("surfaces", cookie=sound)[2]["surfaces"][0]
        revision = opened["revision"]
        self.assertEqual(self.level_write_status(sound, opened), 0)
        self.assertEqual(self.share(admin, revision=revision, grants=self.change("lights", "", "level"))[0], 200)
        self.assertEqual(self.level_write_status(sound, opened), 0)
        lights, _ = self.login("lights", PASSWORD)
        self.assertEqual(self.level_write_status(lights, opened), 0)
        self.assertEqual(self.share(admin, revision=revision, grants=self.change("sound", "level", "meter"))[0], 200)
        self.assertEqual(self.level_write_status(sound, opened), 3)
        self.assertEqual(self.level_write_status(lights, opened), 0)
        self.assertEqual(self.share(admin, revision=revision, grants=self.change("sound", "level", ""))[0], 409)
        self.assertEqual(self.shared_widgets(admin), {"sound": ["meter"], "lights": ["level"]})

    def test_changed_publications_and_legacy_save_invalidate_old_revisions_even_after_reverting(self):
        admin = self.prepare_sharing()
        self.assertEqual(self.save_area(admin, id="stage", device="rack-b", channels="*")[0], 200)
        self.assertEqual(self.publish(admin)[0], 200)
        for change in [
            {"area": "stage", "scope_revision": self.area_revisions(admin)["stage"]},
            {"json": json.dumps(PROFILE | {"name": "Revised"})},
            {"policy": "level,gain,Out1,-40,-10"},
        ]:
            with self.subTest(change=change):
                original = self.published_revision(admin)
                self.assertEqual(self.share(admin, revision=original, grants="", **change)[0], 200)
                changed = self.published_revision(admin)
                self.assertNotEqual(changed, original)
                self.assertEqual(self.share(admin, revision=changed, grants="")[0], 200)
                self.assertNotEqual(self.published_revision(admin), original)
        original = self.published_revision(admin)
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertNotEqual(self.published_revision(admin), original)

    def test_share_compares_original_grants_and_only_assigns_selected_new_widgets(self):
        admin = self.prepare_sharing("sound", "lights", "crew")
        initial = "\n".join([self.change("sound", "", "meter,level"), self.change("lights", "", "level,meter"),
                             self.change("crew", "", "level")])
        self.assertEqual(self.share(admin, revision="new", grants=initial)[0], 200)
        revision = self.published_revision(admin)
        revised = PROFILE | {"widgets": [PROFILE["widgets"][0], PROFILE["widgets"][1] | {"id": "new-meter"}]}
        changes = "\n".join([self.change("sound", "level,meter", "level,new-meter"), self.change("crew", "level", "")])
        self.assertEqual(self.share(admin, revision=revision, json=json.dumps(revised), grants=changes)[0], 200)
        self.assertNotEqual(self.published_revision(admin), revision)
        self.assertEqual(self.shared_widgets(admin), {"sound": ["level", "new-meter"], "lights": ["level"]})

    def test_share_rolls_back_publication_and_all_changed_grants_on_error(self):
        admin = self.prepare_sharing("sound", "lights")
        self.assertEqual(self.publish(admin)[0], 200)
        self.assertEqual(self.grant(admin)[0], 200)
        revision = self.published_revision(admin)
        path = self.base / "surfaces.db"
        original = path.read_bytes()
        revised = json.dumps(PROFILE | {"name": "Edited"})
        for second_row, expected in [
            (self.change("sound", "", "level,meter"), 409),
            (self.change("sound", "level", "unknown"), 400),
            (self.change("sound", "level", "*"), 400),
            (self.change("sound", "*", "level"), 400),
            (self.change("lights", "", "level"), 400),
            (f"dsp:{self.recipients['sound']}::level", 409),
            (f"missing:{self.recipients['sound']}::level", 409),
            ("sound::level:meter", 400),
            ("sound:invalid:level:meter", 400),
            ("sound:level", 400),
            (self.change("sound", "level", "level,level"), 400),
        ]:
            grants = "\n".join([self.change("lights", "", "meter"), second_row])
            with self.subTest(grants=grants):
                self.assertEqual(self.share(admin, revision=revision, json=revised, grants=grants)[0],
                                 expected)
                self.assertEqual(path.read_bytes(), original)
        for fields, expected in [
            ({"revision": "new", "grants": ""}, 409),
            ({"revision": "0" * 64, "grants": ""}, 409),
            ({"grants": ""}, 400), ({"revision": revision}, 400),
            ({"revision": revision, "grants": "", "area": "missing"}, 409),
        ]:
            with self.subTest(fields=fields):
                self.assertEqual(self.share(admin, json=revised, **fields)[0], expected)
                self.assertEqual(path.read_bytes(), original)
        staff, _ = self.login("sound", PASSWORD)
        self.assertEqual(self.share(staff, revision=revision, grants="")[0], 403)

    def test_concurrent_publications_reject_the_stale_revision(self):
        admin = self.prepare_sharing("sound")
        revision = "new"
        for names in [("Morning", "Evening"), ("Concert", "Rehearsal")]:
            with ThreadPoolExecutor(max_workers=2) as pool:
                work = [pool.submit(self.share, admin, revision=revision, grants="",
                                    json=json.dumps(PROFILE | {"name": name})) for name in names]
                self.assertEqual(sorted(job.result()[0] for job in work), [200, 409])
            revision = self.published_revision(admin)
        self.assertEqual(self.shared_widgets(admin), {})

    def test_account_grant_editor_compares_the_publication_and_previous_selection(self):
        admin = self.prepare_sharing("sound")
        self.assertEqual(self.publish(admin)[0], 200)
        revision = self.published_revision(admin)
        with ThreadPoolExecutor(max_workers=2) as pool:
            work = [pool.submit(self.grant, admin, revision=revision, previous="", widgets=widgets)
                    for widgets in ("level", "meter")]
            self.assertEqual(sorted(job.result()[0] for job in work), [200, 409])
        assigned = self.shared_widgets(admin)["sound"][0]
        self.assertEqual(self.grant(admin, previous=assigned, widgets="meter,level")[0], 200)
        self.assertEqual(self.grant(admin, action="delete", previous=assigned)[0], 409)
        self.assertEqual(self.publish(admin)[0], 200)
        for action in ["save", "delete"]:
            with self.subTest(action=action):
                self.assertEqual(self.grant(admin, action=action, revision=revision, previous="level,meter")[0], 409)
        self.assertEqual(self.shared_widgets(admin), {"sound": ["level", "meter"]})
        self.assertEqual(self.grant(admin, action="delete", previous="level,meter",
                                    revision=self.published_revision(admin))[0], 200)

    def test_staff_get_only_granted_widgets_across_several_areas(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_area(admin, id="stage", device="rack-b", channels="*")[0], 200)
        self.assertEqual(self.save_user(admin, role="surface", area="", password=PASSWORD)[0], 200)
        staff, session = self.login("sound", PASSWORD)
        self.assertEqual(session, {"username": "sound", "role": "surface", "area": None, "manage_accounts": False,
                                   "functions": [], "recipient_revision": session["recipient_revision"]})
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

    def test_policy_requires_physical_selectors_both_matrix_channels_and_field_bounds(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin, channels="InC,Out1")[0], 200)
        for leaf, channel, minimum, maximum, valid in (
            ("matrix-route-InC", "Out1", 0, 1, True), ("matrix-route-InA", "Out1", 0, 1, False),
            ("matrix-gain-InC", "InC", -60, 0, False), ("matrix-gain-InC", "Out1", -60, 1, False),
            ("peq-type-9", "Out1", 0, 8, True), ("peq-type-9", "InC", 0, 8, False),
            ("peq-q-02", "Out1", 1, 2, False), ("peq-frequency-2", "Out1", 20, 20000, True),
            ("mute", "Out1", 0, 2, False), ("delay", "InC", 0, 681, False),
            ("compressor-threshold", "Out1", -90, 20, False), ("compressor-type", "InC", 0, 9, True),
            ("limiter", "Out1", -90, 20, True), ("limiter-release", "Out1", 10, 3000, True),
        ):
            with self.subTest(leaf=leaf, channel=channel):
                policy = f"level,{leaf},{channel},{minimum},{maximum}"
                self.assertEqual(self.publish(admin, policy=policy)[0], 200 if valid else 400)
                if valid:
                    self.assertEqual(self.publish(admin, policy=policy + "\n" + policy)[0], 400)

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

        original = self.invoke("surfaces", cookie=staff)[2]["surfaces"][0]
        self.assertEqual(self.level_write_status(staff, original), 0)
        self.assertEqual(self.save_area(admin, device="rack-b")[0], 200)
        self.assertEqual(self.invoke("surfaces", cookie=staff)[2], {"surfaces": []})
        admin_record = self.invoke("surfaces", cookie=admin)[2]["surfaces"][0]
        self.assertEqual(admin_record["device"], "rack-b")
        self.assertEqual(self.level_write_status(staff, original), 3)
        self.assertEqual(self.level_write_status(staff, admin_record), 3)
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
