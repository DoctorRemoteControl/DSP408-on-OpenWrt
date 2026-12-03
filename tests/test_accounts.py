#!/usr/bin/env python3

import concurrent.futures
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile
import unittest
import urllib.parse

from run_web_service import service_archive


ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "https://c50.example.test"
ADMIN_PASSWORD = "synthetic-bootstrap-password"


class AccountApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        work = tempfile.TemporaryDirectory()
        cls.addClassCleanup(work.cleanup)
        harness = Path(work.name) / "account-test.c"
        harness.write_text(
            '#define _POSIX_C_SOURCE 200809L\n'
            '#include "dsp408-accounts.h"\n'
            '#include <crypt.h>\n'
            '#include <stdio.h>\n'
            '#include <stdlib.h>\n'
            '#include <string.h>\n'
            'int main(int argc, char **argv) {\n'
            '    if (argc == 3 && !strcmp(argv[1], "hash")) {\n'
            '        const char *hash = crypt(argv[2], "$6$synthetic-test$");\n'
            '        return hash && puts(hash) >= 0 ? 0 : 1;\n'
            '    }\n'
            '    if (argc != 4)\n'
            '        return 2;\n'
            '    if (!strcmp(argv[3], "surface-write"))\n'
            '        return dsp_surface_write_allowed(argv[1], argv[2], getenv("HTTP_COOKIE"),\n'
            '            getenv("TEST_SURFACE"), getenv("TEST_REVISION"), "level", "gain", "Out1", -20) ? 0 : 3;\n'
            '    if (!strcmp(argv[3], "resolve")) {\n'
            '        struct dsp_account account;\n'
            '        if (!dsp_account_session(argv[1], argv[2], getenv("HTTP_COOKIE"), &account))\n'
            '            return 3;\n'
            '        printf("%s,%s,%s,%s,%.1f,%.1f\\n", account.username, account.area, account.device,\n'
            '               account.channels, account.min_gain, account.max_gain);\n'
            '        return 0;\n'
            '    }\n'
            '    return run_account_cgi(argv[1], argv[2], argv[3]);\n'
            '}\n',
            encoding="ascii",
        )
        cls.runner = Path(work.name) / "account-test"
        subprocess.run(
            shlex.split(os.environ.get("CC", "cc")) + [
                "-std=c11", "-Wall", "-Wextra", "-Wpedantic", "-Werror",
                "-ffunction-sections", "-fdata-sections", "-Wl,--gc-sections", f"-I{ROOT}",
                "-o", str(cls.runner), str(harness), str(ROOT / "dsp408-accounts.c"),
                str(ROOT / "dsp408-sha256.c"), str(ROOT / "dsp408-state.c"), str(ROOT / "dsp408-mapping.c"), "-lcrypt", "-lm",
            ],
            check=True,
        )

    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.base = Path(work.name) / "base"
        self.runtime = Path(work.name) / "run"
        self.base.mkdir(mode=0o700)
        self.runtime.mkdir(mode=0o700)
        self.set_admin_password(ADMIN_PASSWORD)

    def set_admin_password(self, password):
        password_hash = subprocess.check_output([self.runner, "hash", password], text=True)
        credential_file = self.base / "httpd.auth"
        credential_file.touch(mode=0o600)
        credential_file.write_text(f"/:dsp:{password_hash}", encoding="ascii")

    def invoke(self, route, fields=None, cookie="", request_origin=ORIGIN, origin=ORIGIN, raw=None,
               allowed_devices=None, remote_addr="192.0.2.1"):
        body = urllib.parse.urlencode(fields).encode("ascii") if fields is not None else raw
        environment = dict(
            PATH_INFO=route if route.startswith("/") else f"/v1/account/{route}",
            REQUEST_METHOD="GET" if body is None else "POST",
            HTTP_COOKIE=cookie, HTTP_ORIGIN=request_origin, QUERY_STRING="", REMOTE_ADDR=remote_addr,
        )
        if body is not None:
            environment |= {
                "CONTENT_LENGTH": str(len(body)),
                "CONTENT_TYPE": "application/x-www-form-urlencoded;charset=UTF-8",
            }
        if allowed_devices is not None:
            environment["DSP408_ALLOWED_DEVICES"] = allowed_devices
        output = subprocess.run(
            [self.runner, self.base, self.runtime, origin], input=body or b"",
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=environment, check=True,
        )
        self.assertEqual(output.stderr, b"")
        raw_headers, raw_payload = output.stdout.decode().split("\r\n\r\n", 1)
        headers = dict(line.split(": ", 1) for line in raw_headers.split("\r\n"))
        self.assertEqual(headers["Cache-Control"], "no-store")
        return int(headers["Status"][:3]), headers, json.loads(raw_payload)

    def login(self, username="dsp", password=ADMIN_PASSWORD):
        status, headers, session = self.invoke("login", {"username": username, "password": password})
        self.assertEqual(status, 200, session)
        set_cookie = headers["Set-Cookie"]
        for attribute in ("Secure", "HttpOnly", "SameSite=Strict", "Path=/"):
            self.assertIn(attribute, set_cookie.split("; "))
        cookie = set_cookie.split(";", 1)[0]
        self.assertTrue(cookie.startswith("dsp408_session="))
        return cookie, session

    def save_area(self, admin, **options):
        fields = dict(action="save", id="foyer", name='Empfang "Süd" \\ Foyer', device="rack-a",
                      channels="Out1,Out3", min_gain="-40.5", max_gain="-3") | options
        return self.invoke("areas", fields, admin)

    def save_user(self, admin, **options):
        fields = dict(action="save", username="sound", role="volume", area="foyer",
                      enabled="1", password="synthetic /ä&+pass") | options
        return self.invoke("users", fields, admin)

    def test_bootstrap_cookie_and_logout(self):
        self.assertEqual(self.invoke("session")[0], 401)
        self.assertEqual(self.invoke("login", {"username": "dsp", "password": "bad"})[0], 401)
        self.assertEqual(self.invoke("login", {"username": "dsp", "password": ADMIN_PASSWORD},
                                     request_origin="https://elsewhere.test")[0], 403)
        self.assertEqual(self.invoke("login", {"username": "dsp", "password": ADMIN_PASSWORD},
                                     request_origin="")[0], 403)
        self.assertEqual(self.invoke("login", {"username": "dsp", "password": ADMIN_PASSWORD},
                                     request_origin="http://c50.example.test",
                                     origin="http://c50.example.test")[0], 403)
        admin, session = self.login()
        self.assertEqual(session, {"username": "dsp", "role": "admin", "area": None})
        self.assertEqual(self.invoke("session", cookie="other=1; " + admin)[2], session)
        self.assertEqual(self.invoke("session", cookie=admin + "; " + admin)[0], 401)
        status, headers, _ = self.invoke("logout", {}, cookie=admin)
        self.assertEqual(status, 200)
        self.assertIn("Max-Age=0", headers["Set-Cookie"])
        self.assertEqual(self.invoke("session", cookie=admin)[0], 401)

    def test_admin_login_uses_the_installed_password_and_reserves_the_alias(self):
        legacy, _ = self.login()
        cookie, account = self.login("admin", ADMIN_PASSWORD)
        self.assertEqual(account["role"], "admin")
        self.assertEqual(self.invoke("session", cookie=legacy)[0], 200)
        self.assertEqual(self.invoke("login", {"username": "admin", "password": "admin"})[0], 401)
        self.assertEqual(self.save_user(cookie, username="admin", role="admin", area="")[0], 403)
        self.assertEqual(self.invoke("users", {"action": "delete", "username": "admin"}, cookie)[0], 403)

    def test_fresh_c50_account_install_has_an_editable_admin_login(self):
        auth = (self.base / "httpd.auth").read_text()
        archive = service_archive(b"binary", None, b"certificate", b"key",
                                  auth.strip().removeprefix("/:dsp:"), accounts=True)
        with tarfile.open(fileobj=BytesIO(archive)) as bundle:
            for name in ("standalone-web", "accounts-enabled", "accounts.tsv"):
                self.assertEqual(bundle.getmember(name).mode, 0o600)
            self.assertEqual(bundle.extractfile("httpd.auth").read(), auth.encode())
            accounts = self.base / "accounts.tsv"
            accounts.touch(mode=0o600)
            accounts.write_bytes(bundle.extractfile("accounts.tsv").read())
        cookie, session = self.login("admin", "admin")
        self.assertEqual(session, {"username": "admin", "role": "admin", "area": None})
        self.assertEqual(self.login()[1]["role"], "admin")
        self.assertEqual(self.invoke("users", dict(action="password", username="admin",
                                                  password=ADMIN_PASSWORD), cookie)[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.assertEqual(self.invoke("login", {"username": "admin", "password": "admin"})[0], 401)
        self.assertEqual(self.login("admin", ADMIN_PASSWORD)[1], session)

    def test_a_legacy_user_named_admin_keeps_their_login_and_role(self):
        router_admin, _ = self.login()
        self.assertEqual(self.save_area(router_admin)[0], 200)
        self.assertEqual(self.save_user(router_admin, username="legacy-name")[0], 200)
        path = self.base / "accounts.tsv"
        path.write_text(path.read_text().replace("user\tlegacy-name\t", "user\tadmin\t", 1))
        self.assertEqual(self.invoke("login", {"username": "admin", "password": ADMIN_PASSWORD})[0], 401)
        cookie, account = self.login("admin", "synthetic /ä&+pass")
        self.assertEqual((account["username"], account["role"], account["area"]["id"]), ("admin", "volume", "foyer"))
        self.assertEqual(self.invoke("users", cookie=cookie)[0], 403)
        self.assertEqual(self.save_user(router_admin, username="admin", role="read", password="")[0], 200)
        self.assertEqual(self.login("admin", "synthetic /ä&+pass")[1]["role"], "read")

    def test_create_conflicts_preserve_the_existing_account_and_area_limits(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin, action="create", max_gain="-6")[0], 200)
        self.assertEqual(self.save_user(admin, action="create")[0], 200)
        staff, session = self.login("sound", "synthetic /ä&+pass")
        self.assertEqual(session["area"]["max_gain"], -6)
        self.assertEqual(self.save_area(admin, action="create", name="Replacement", channels="Out8", max_gain="0")[0], 409)
        self.assertEqual(self.save_user(admin, action="create", role="admin", area="", password="other")[0], 409)
        self.assertEqual(self.invoke("session", cookie=staff)[2], session)
        self.assertEqual(self.login("sound", "synthetic /ä&+pass")[1], session)
        self.assertEqual(self.invoke("login", {"username": "sound", "password": "other"})[0], 401)

    def test_password_and_status_actions_preserve_current_rights_and_revoke_old_sessions(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        cookie, original = self.login("sound", "synthetic /ä&+pass")
        change = {"action": "password", "username": "sound", "password": "synthetic reset value"}
        self.assertEqual(self.invoke("users", change, cookie)[0], 403)
        self.assertEqual(self.invoke("users", change | {"password": ""}, admin)[0], 400)
        self.assertEqual(self.invoke("users", change, admin)[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.assertEqual(self.invoke("login", {"username": "sound", "password": "synthetic /ä&+pass"})[0], 401)
        cookie, after = self.login("sound", change["password"])
        self.assertEqual(after, original)
        toggle = {"action": "enabled", "username": "sound", "enabled": "0"}
        self.assertEqual(self.invoke("users", toggle, admin)[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.assertEqual(self.invoke("login", {"username": "sound", "password": change["password"]})[0], 401)
        self.assertEqual(self.invoke("users", toggle | {"enabled": "1"}, admin)[0], 200)
        self.assertEqual(self.login("sound", change["password"])[1], original)
        self.assertEqual(self.invoke("session", cookie=admin)[0], 200)

    def test_rights_only_changes_preserve_the_account_status(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        self.assertEqual(self.invoke("users", {"action": "enabled", "username": "sound", "enabled": "0"}, admin)[0], 200)
        rights = {"action": "save", "username": "sound", "role": "read", "area": "foyer"}
        self.assertEqual(self.invoke("users", rights, admin)[0], 200)
        self.assertEqual(self.invoke("users", rights | {"enabled": ""}, admin)[0], 400)
        users = self.invoke("users", cookie=admin)[2]["users"]
        self.assertEqual([(user["enabled"], user["role"]) for user in users if user["username"] == "sound"], [(False, "read")])
        self.assertEqual(self.invoke("users", rights | {"username": "new", "password": "synthetic initial value"}, admin)[0], 400)

    def test_live_area_scope_and_account_authorization(self):
        admin, _ = self.login()
        self.assertEqual(self.invoke("users")[0], 401)
        self.assertEqual(self.invoke("users", cookie=admin)[2], {"users": [
            {"username": "dsp", "role": "admin", "area": None, "enabled": True, "bootstrap": True},
        ]})
        self.assertEqual(self.invoke("users", {"action": "delete", "username": "dsp"}, admin)[0], 403)
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        cookie, status = self.login("sound", "synthetic /ä&+pass")
        self.assertEqual(status, {"username": "sound", "role": "volume", "area": {
            "id": "foyer", "name": 'Empfang "Süd" \\ Foyer', "device": "rack-a",
            "channels": "Out1,Out3", "min_gain": -40.5, "max_gain": -3,
        }})
        self.assertEqual(self.invoke("users", cookie=cookie)[0], 403)
        self.assertEqual(self.invoke("areas", cookie=cookie)[0], 403)
        self.assertEqual(self.save_area(admin, channels="Out8", min_gain="-25")[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[2]["area"]["channels"], "Out8")
        resolved = subprocess.check_output(
            [self.runner, self.base, self.runtime, "resolve"], env={"HTTP_COOKIE": cookie}, text=True,
        )
        self.assertEqual(resolved, "sound,foyer,rack-a,Out8,-25.0,-3.0\n")
        self.assertEqual(self.invoke("areas", {"action": "delete", "id": "foyer"}, admin)[0], 409)
        self.assertEqual(self.invoke("users", {"action": "delete", "username": "sound"}, admin)[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.assertEqual(self.invoke("areas", {"action": "delete", "id": "foyer"}, admin)[0], 200)

    def test_revisions_and_session_storage(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        cookie, _ = self.login("sound", "synthetic /ä&+pass")
        token = cookie.split("=", 1)[1]
        persisted = "".join(path.read_text(encoding="ascii") for path in self.runtime.iterdir())
        self.assertNotIn(token, persisted)
        self.assertIn(hashlib.sha256(token.encode()).hexdigest(), persisted)
        for path in self.runtime.iterdir():
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.save_user(admin, role="read", password="")[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        cookie, _ = self.login("sound", "synthetic /ä&+pass")
        self.assertEqual(self.save_user(admin, role="read", password="new draft password")[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        cookie, _ = self.login("sound", "new draft password")
        self.assertEqual(self.save_user(admin, role="read", enabled="0", password="")[0], 200)
        self.assertEqual(self.save_user(admin, role="read", enabled="1", password="")[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie)[0], 401)
        self.set_admin_password("rotated synthetic password")
        self.assertEqual(self.invoke("session", cookie=admin)[0], 401)
        self.login(password="rotated synthetic password")

    def test_rejects_malformed_forms_and_incompatible_areas(self):
        admin, _ = self.login()
        for channels in ("Out1,Out1", "Out1,", "Out1, Out8", "Out0", "InE"):
            with self.subTest(channels=channels):
                self.assertEqual(self.save_area(admin, channels=channels)[0], 400)
        self.assertEqual(self.save_area(admin, channels="*")[0], 200)
        self.assertEqual(self.save_user(admin)[0], 400)
        self.assertEqual(self.save_user(admin, role="tech")[0], 200)
        self.assertEqual(self.save_area(admin, channels="Out1")[0], 409)
        for gain in ("nan", "0x1p0", "13", "-61", "3,2"):
            with self.subTest(gain=gain):
                self.assertEqual(self.save_area(admin, max_gain=gain)[0], 400)
        self.assertEqual(self.invoke("login", raw=b"username=dsp&username=dsp&password=test")[0], 400)
        self.assertEqual(self.invoke("login", raw=b"username=dsp%00suffix&password=test")[0], 400)
        self.assertEqual(self.invoke("login", raw=b"username=dsp&password=%ZZ")[0], 400)
        self.assertEqual(self.invoke("areas", cookie=admin, raw=b"action=save&id=x&name=%FF")[0], 400)
        self.assertEqual(self.save_area(admin, name=b"invalid \xff UTF-8")[0], 400)

    def test_parallel_writes_preserve_both_accounts(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(lambda name: self.save_user(admin, username=name)[0], ("a", "b")))
        self.assertEqual(statuses, [200, 200])
        self.assertEqual({user["username"] for user in self.invoke("users", cookie=admin)[2]["users"]},
                         {"dsp", "a", "b"})

    def test_expiry_and_limit_per_account(self):
        sessions = [self.login()[0] for _ in range(9)]
        self.assertEqual(self.invoke("session", cookie=sessions[0])[0], 401)
        self.assertEqual(self.invoke("session", cookie=sessions[-1])[0], 200)
        path = self.runtime / "sessions.tsv"
        lines = path.read_text().splitlines()
        self.assertEqual(len(lines), 8)
        lines[-1] = lines[-1].rsplit("\t", 1)[0] + "\t1"
        path.write_text("\n".join(lines) + "\n")
        self.assertEqual(self.invoke("session", cookie=sessions[-1])[0], 401)
        self.login()
        self.assertEqual(len(path.read_text().splitlines()), 8)

    def test_device_allowlist_matches_exactly_and_applies_to_live_sessions(self):
        admin, _ = self.login()
        fields = dict(action="save", id="foyer", name="Foyer", device="rack-a",
                      channels="Out1", min_gain="-40", max_gain="-3")
        self.assertEqual(self.invoke("areas", fields, admin, allowed_devices="rack-aa,rack-c")[0], 400)
        self.assertEqual(self.invoke("areas", fields, admin, allowed_devices="rack-aa,rack-a")[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        cookie, _ = self.login("sound", "synthetic /ä&+pass")
        self.assertEqual(self.invoke("session", cookie=cookie, allowed_devices="rack-a,rack-aa")[0], 200)
        self.assertEqual(self.invoke("session", cookie=cookie, allowed_devices="rack-aa")[0], 401)
        self.assertEqual(self.invoke("session", cookie=admin, allowed_devices="rack-aa")[0], 200)

    def test_rejects_non_private_store(self):
        admin, _ = self.login()
        self.assertEqual(self.save_area(admin)[0], 200)
        self.assertEqual(self.save_user(admin)[0], 200)
        path = self.base / "accounts.tsv"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        path.chmod(0o644)
        self.assertEqual(self.invoke("session", cookie=admin)[0], 503)
        path.chmod(0o600)
        self.assertEqual(self.invoke("session", cookie=admin)[0], 200)
        archived = self.base / "synthetic-accounts.tsv"
        path.rename(archived)
        path.symlink_to(archived)
        self.assertEqual(self.invoke("session", cookie=admin)[0], 503)

    def test_login_throttle_is_per_address_and_does_not_invalidate_sessions(self):
        admin, _ = self.login()
        for index in range(8):
            user = "dsp" if index % 2 else "unknown-user"
            self.assertEqual(self.invoke("login", {"username": user, "password": "bad"})[0], 401)
        credentials = {"username": "dsp", "password": ADMIN_PASSWORD}
        status, headers, _ = self.invoke("login", credentials)
        self.assertEqual(status, 429)
        self.assertIn(int(headers["Retry-After"]), range(1, 61))
        self.assertEqual(self.invoke("login", credentials, remote_addr="192.0.2.2")[0], 200)
        self.assertEqual(self.invoke("session", cookie=admin)[0], 200)

    def test_openssl_bootstrap_credential(self):
        password_hash = subprocess.check_output(
            ["openssl", "passwd", "-6", "-salt", "synthetic.test", ADMIN_PASSWORD], text=True,
        )
        (self.base / "httpd.auth").write_text(f"/:dsp:{password_hash}", encoding="ascii")
        self.login()


if __name__ == "__main__":
    unittest.main()
