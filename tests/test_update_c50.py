import fcntl
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tarfile
import tempfile
import time
from threading import Event, Thread
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from install_web_service import fetch as fetch_service, service_access, verify_service
from run_web_preview import PROJECT
from run_web_service import cgi_wrapper, console_files, procd_script, version_web_pages

sys.path.insert(0, str(PROJECT / "tools"))
import update_c50
from update_c50 import build_release, package_release, receive, run_update, verify_web_files


class UpdateTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory(prefix="dsp408-update-test-")
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)

    def test_accepts_existing_credentials_and_prefers_the_english_access_file(self):
        (self.root / "DSP408-Zugang.txt").write_text("Passwort: example1\n")
        with patch("install_web_service.ssl.create_default_context", return_value=object()):
            _, authorization = service_access(self.root)
            self.assertEqual(authorization, "Basic ZHNwOmV4YW1wbGUx")
            (self.root / "DSP408-access.txt").write_text("Password: example2\n")
            _, authorization = service_access(self.root)
            self.assertEqual(authorization, "Basic ZHNwOmV4YW1wbGUy")

    def test_build_uses_only_the_requested_git_commit(self):
        project = self.root / "source"
        project.mkdir()
        web = project / "web"
        web.mkdir()
        (web / "openapi.json").write_text('{"openapi": "3.1.0"}')
        for name in ("index.html", "app.js", "settings.js", "style.css"):
            (web / name).write_text("<body></body>" if name == "index.html" else name)
        (project / "dsp408-wlan.sh").write_text("#!/bin/sh\n")
        (project / "Makefile").write_text(
            'test:\n\ttrue\n'
            'all:\n\tmkdir -p $(BUILD_DIR)\n\tprintf built > $(BUILD_DIR)/dsp408-info\n'
            '.DEFAULT_GOAL := all\n')
        git = ["git", "-C", str(project), "-c", "user.name=Test", "-c", "user.email=test@localhost"]
        for command in (["init", "-q"], ["add", "."], ["commit", "-qm", "baseline"]):
            subprocess.run(git + command, check=True)
        (web / "app.js").write_text("uncommitted")
        compiler = self.root / "bin" / "mipsel-openwrt-linux-musl-gcc"
        compiler.parent.mkdir()
        compiler.touch(mode=0o700)
        revision = subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip()
        module = web / "settings-routing.js"
        module.write_text("export const routes = [];")
        icons = web / "control-icons.svg"
        icons.write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg"/>')
        wlan = web / "wlan"
        wlan.mkdir()
        (wlan / "index.html").write_text("<body>Wi-Fi</body>")
        (wlan / "wlan.css").write_text("/* Wi-Fi */")
        (wlan / "wlan.js").write_text("// Wi-Fi")
        launcher = project / "dspctl"
        launcher.write_text("#!/bin/sh\n")
        handler = project / "dsp408-page"
        handler.write_text("#!/bin/sh\n# committed page handler\n")
        subprocess.run(git + ["add", str(module), str(icons), str(launcher), str(wlan), str(handler)], check=True)
        subprocess.run(git + ["commit", "-qm", "modular console"], check=True)
        handler.write_text("uncommitted")

        release = build_release(project, "HEAD", self.root, 8443)
        self.assertEqual(release.files["www/wlan.html"][0], b'<body data-live-edit-port="8443">Wi-Fi</body>')
        self.assertEqual(release.files["www/wlan.css"], (b"/* Wi-Fi */", 0o644))
        self.assertEqual(release.files["www/wlan.js"], (b"// Wi-Fi", 0o644))
        self.assertEqual(release.files["www/app.js"][0], b"app.js")
        self.assertEqual(release.files["dsp408-info"][0], b"built")
        self.assertEqual(release.files["www/settings-routing.js"][0], b"export const routes = [];")
        self.assertEqual(release.files["www/control-icons.svg"], (icons.read_bytes(), 0o644))
        self.assertEqual(release.files["dspctl"], (b"#!/bin/sh\n", 0o700))
        self.assertEqual(release.files.get("dsp408-page"), (b"#!/bin/sh\n# committed page handler\n", 0o755))

        previous = build_release(project, revision, self.root, 8443)
        self.assertEqual(previous.files["www/app.js"], (b"app.js", 0o644))
        for name in ("www/console-ui.json", "www/live.html", "www/live.js"):
            self.assertNotIn(name, previous.files)
        self.assertNotIn("www/wlan.html", previous.files)
        self.assertNotIn("www/settings-routing.js", previous.files)
        self.assertNotIn("www/control-icons.svg", previous.files)
        self.assertNotIn("dspctl", previous.files)
        self.assertNotIn("dsp408-page", previous.files)
        self.assertEqual(json.loads(previous.files["www/release.json"][0])["git_commit"], revision)

    def test_full_console_includes_every_pinned_asset_with_router_flags_at_the_entry(self):
        web = PROJECT / "web"
        manifest = json.loads((web / "console-ui.json").read_bytes())["sha256"]
        files = console_files(b"binary", 8443)
        for name, digest in manifest.items():
            with self.subTest(name=name):
                data, mode = files["www/" + name]
                self.assertEqual(mode, 0o644)
                if name == "index.html":
                    opening = b'<body data-live-console="true" data-live-metering="true" data-live-edit-port="8443"'
                    self.assertIn(opening, data)
                    data = data.replace(opening, b"<body", 1)
                if name.endswith(".html"):
                    data = re.sub(rb'(?m)^ *<script type="importmap">[^\n]*</script>\n', b"", data)
                    data = re.sub(rb'(\.(?:js|css))\?v=[0-9a-f]{12}', rb'\1', data)
                self.assertEqual(sha256(data).hexdigest(), digest)

    def test_router_packs_the_complete_openapi_document_without_pretty_printing(self):
        source = (PROJECT / "web/openapi.json").read_bytes()
        packed = console_files(b"binary", 8443)["www/openapi.json"][0]
        self.assertEqual(json.loads(packed), json.loads(source))
        self.assertEqual(len(packed.splitlines()), 1)

    def test_account_console_versions_entry_assets_and_lazy_channel_modules(self):
        files = console_files(b"binary", 8443)

        def revision(name):
            return sha256(files[f"www/{name}"][0]).hexdigest()[:12]

        for name, script in (("devices.html", "app.js"), ("index.html", "app.js"),
                             ("login.html", "login.js"), ("accounts.html", "accounts.js"),
                             ("operator.html", "accounts.js")):
            page = files[f"www/{name}"][0].decode()
            entry = f'<script type="module" src="./{script}?v={revision(script)}"'
            css = f'href="./style.css?v={revision("style.css")}"'
            self.assertIn(entry, page)
            self.assertIn(css, page)
            mapping = re.search(r'<script type="importmap">(.*?)</script>', page)
            self.assertIsNotNone(mapping)
            self.assertLess(mapping.start(), page.index(entry))
            imports = json.loads(mapping[1])["imports"]
            modules = ["account-session.js", "language.js"]
            if name == "login.html":
                self.assertEqual(set(imports), {"./account-session.js", "./language.js", "./login.js"})
            else:
                modules.extend(["settings-channel.js", "settings-forms.js", "console-adapter.js"])
            for module in modules:
                self.assertEqual(imports[f"./{module}"], f"./{module}?v={revision(module)}")

    def test_static_pages_version_nested_imports_but_keep_the_full_map_for_lazy_loading(self):
        files = {
            "www/page.html": (b'<script type="module" src="./start.js"></script>', 0o644),
            "www/start.js": (b'import "../child.js";', 0o644),
            "www/child.js": (b"export { a } from './leaf.js';", 0o644),
            "www/leaf.js": (b'export const a = 1;', 0o644),
            "www/other.js": (b'export const b = 2;', 0o644),
        }

        def page():
            assets = files.copy()
            version_web_pages(assets)
            return assets["www/page.html"][0]

        self.assertIn(b"./leaf.js?v=", page())
        self.assertNotIn(b"./other.js", page())
        files["www/leaf.js"] = (b'export const a = name => import(name);', 0o644)
        self.assertIn(b"./other.js?v=", page())

    def test_account_links_share_a_version_that_tracks_markup_and_assets(self):
        names = ("www/login.html", "www/devices.html", "www/accounts.html", "www/operator.html")

        def revision(title=b"Users", script=b"export {};", styles=b"body{}"):
            page = b'<head><link href="./style.css"><script type="module" src="./account-session.js"></script></head>'
            files = {name: (page, 0o644) for name in names}
            files["www/accounts.html"] = (page + title, 0o644)
            files["www/account-session.js"] = (script, 0o644)
            files["www/style.css"] = (styles, 0o644)
            version_web_pages(files)
            versions = {re.search(rb'<meta name="dsp408-ui-version" content="([a-f0-9]{12})">', files[name][0])[1]
                        for name in names}
            self.assertEqual(len(versions), 1)
            return versions.pop()

        baseline = revision()
        self.assertEqual(baseline, revision())
        self.assertNotEqual(baseline, revision(title=b"Updated users"))
        self.assertNotEqual(baseline, revision(script=b"export const changed = true;"))
        self.assertNotEqual(baseline, revision(styles=b"body{color:green}"))

    def test_each_installed_page_loads_the_same_versioned_theme(self):
        files = console_files(b"binary", 8443)
        theme = files.get("www/theme.css")
        self.assertIsNotNone(theme, "The offline release must include the shared theme")
        revision = sha256(theme[0]).hexdigest()[:12]
        expected = f'./theme.css?v={revision}'
        for name, (body, _) in files.items():
            if name.startswith("www/") and name.endswith(".html"):
                with self.subTest(page=name):
                    styles = re.findall(r'<link rel="stylesheet" href="([^"]+)"', body.decode())
                    self.assertEqual(styles[0], expected)
                    self.assertEqual(styles.count(expected), 1)
                    self.assertTrue(all(re.fullmatch(r'\./[\w.-]+\?v=[0-9a-f]{12}', url) for url in styles))

    def test_update_compares_the_entire_served_release_file(self):
        body = b"x" * (175 * 1024)
        files = {"www/openapi.json": (body, 0o644)}
        with patch("install_web_service.HTTPConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.read.side_effect = BytesIO(body).read
            verify_web_files(files, fetch_service)
            response.read.assert_called_once_with(len(body) + 1)
            for served in (body + b"!", body[:-1], body[:-1] + b"?"):
                with self.subTest(size=len(served)):
                    response.read.side_effect = BytesIO(served).read
                    with self.assertRaisesRegex(ValueError, "Unexpected content served for www/openapi.json"):
                        verify_web_files(files, fetch_service)

    def test_update_requires_no_store_on_html_when_release_includes_page_handler(self):
        body = b"<html>current</html>"
        files = {"www/login.html": (body, 0o644)}
        with patch("install_web_service.HTTPConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = body
            response.getheader.return_value = ""
            verify_web_files(files, fetch_service)
            files["dsp408-page"] = (b"#!/bin/sh", 0o755)
            with self.assertRaisesRegex(ValueError, "no-store.*login.html"):
                verify_web_files(files, fetch_service)
            response.getheader.return_value = "private, no-store"
            verify_web_files(files, fetch_service)

    def test_device_update_preserves_the_installed_primary_and_meter_mode(self):
        base = "/etc/dsp408"
        lock, socket = update_c50.meter_paths(base)
        instances = {"meterd": {"command": [f"{base}/dsp408-info", "--meterd",
                                             "192.0.2.77", "9762", lock, socket, "--meters-only"]}}
        devices = [{"id": "fill", "label": "Fill", "transport": "tcp", "address": "192.0.2.78"}]
        files = update_c50.device_configuration(base, "192.0.2.1", 8080, 8443, instances, devices)
        init = files["init.dsp408"][0]
        self.assertIn(f"--meterd 192.0.2.77 9762 {lock} {socket} --meters-only".encode(), init)
        self.assertIn(b"start_meter meterd-fill", init)
        self.assertIn(b'"/v1/', files["www/cgi-bin/dsp"][0])
        self.assertEqual(files["usb-required"][0], b"0\n")
        with self.assertRaisesRegex(ValueError, "primary DSP"):
            update_c50.device_configuration(base, "192.0.2.1", 8080, 8443, {}, devices)

    def account_cgi(self):
        base = str(self.root / "service")
        additional = [
            {"id": "fill", "label": "DJ's Fill", "transport": "tcp", "address": "192.0.2.78", "port": 9780},
            {"id": "usb", "label": "USB", "transport": "usb", "device": "/dev/dsp408/usb"},
        ]
        current = cgi_wrapper(base, "192.0.2.77", 9762, "192.0.2.1", 8080, 8443, devices=additional).encode()
        legacy = current.replace(update_c50.CGI_MANAGER_ROUTE, update_c50.CGI_LEGACY_ROUTE)
        return legacy.replace(update_c50.CGI_MANAGER_REGISTRY, update_c50.CGI_REGISTRY), current

    def prepare_account_update(self, wrapper, *, accounts=True, surfaces=True, init_source=b"#!/bin/sh\n",
                               page_handler=False, devices=None, inspect_transaction=None):
        args = SimpleNamespace(credentials=self.root, listen="192.0.2.1", http_port=8080, https_port=8443,
                               router="fixture", stage_dir=str(self.root / "service"), usb=True)
        files = {"dsp408-info": (b"binary", 0o700), "www/login.html": (b"login", 0o644)}
        if surfaces:
            files["www/surface-operator.js"] = (b"operator", 0o644)
            files["www/account-functions.js"] = (b"functions", 0o644)
        if page_handler:
            files["dsp408-page"] = (b"#!/bin/sh\n", 0o755)
        if devices is not None:
            files["www/devices.html"] = (b"devices", 0o644)
        release = update_c50.release_with_manifest("test-commit", files)
        payload = []
        commands = []
        installed = Path(args.stage_dir) / "www/cgi-bin/dsp"
        installed.parent.mkdir(parents=True, exist_ok=True)
        installed.write_bytes(wrapper)
        init = Path(args.stage_dir) / "init.dsp408"
        init.write_bytes(init_source)
        init.chmod(0o755)
        run_local = subprocess.run
        router_upload = "/tmp/dsp408-update.AbCd1234"
        upload = self.root / "upload"

        def ssh_run(command, **kwargs):
            operation = command[-1]
            if "accounts-enabled" in operation:
                return SimpleNamespace(returncode=0 if accounts else 1)
            if router_upload in operation:
                local_operation = operation.replace(router_upload, shlex.quote(str(upload)))
                return run_local(["busybox", "sh", "-c", local_operation], **kwargs)
            return SimpleNamespace(returncode=0)

        def ssh_output(command, **kwargs):
            operation = command[-1]
            if "head -c " in operation:
                self.assertTrue(str(installed) in operation or str(init) in operation)
                return run_local(["busybox", "sh", "-c", operation], stdout=subprocess.PIPE,
                                 check=True, timeout=5).stdout
            if "ubus call service list" in operation:
                lock, socket = update_c50.meter_paths(args.stage_dir)
                command = [args.stage_dir + "/dsp408-info", "--meterd", "192.0.2.77", "9762", lock, socket]
                return json.dumps({"init.dsp408": {"instances": {"meterd": {"command": command}}}}).encode()
            self.assertIn("mktemp -d", operation)
            upload.mkdir(mode=0o700)
            return router_upload + "\n"

        def capture_transaction(command, verify):
            payload.append((upload / "release.tar").read_bytes())
            commands.append(command)
            if inspect_transaction is not None:
                inspect_transaction(command[-1], upload)

        with (patch("update_c50.service_access", return_value=(object(), "fixture")),
              patch("update_c50.fetch", return_value=(200, b"snapshot")),
              patch("update_c50.subprocess.run", side_effect=ssh_run),
              patch("update_c50.subprocess.check_output", side_effect=ssh_output),
              patch("update_c50.run_update", side_effect=capture_transaction)):
            update_c50.apply_release(args, release, devices=devices)
        with tarfile.open(fileobj=BytesIO(payload[0])) as package:
            return {name: package.extractfile(name).read() for name in package.getnames()}, commands[0][-1]

    def test_updater_stages_its_transaction_script_and_cleans_up_after_success_and_failure(self):
        wrapper, _ = self.account_cgi()

        def inspect(command, upload):
            invocation = shlex.split(command)
            self.assertEqual(invocation[:2], ["sh", "/tmp/dsp408-update.AbCd1234/update.sh"])
            self.assertEqual(invocation[5], "/tmp/dsp408-update.AbCd1234/release.tar")
            self.assertEqual((upload / "update.sh").read_bytes(), (PROJECT / "tools/update_c50.sh").read_bytes())

        def reject(command, upload):
            inspect(command, upload)
            raise RuntimeError("interrupted update")

        self.prepare_account_update(wrapper, inspect_transaction=inspect)
        self.assertFalse((self.root / "upload").exists())
        with self.assertRaisesRegex(RuntimeError, "interrupted update"):
            self.prepare_account_update(wrapper, inspect_transaction=reject)
        self.assertFalse((self.root / "upload").exists())

    def test_normal_updates_toggle_only_the_generated_html_listener_option(self):
        wrapper, _ = self.account_cgi()
        base = str(self.root / "service")
        devices = [{"id": "usb", "label": "USB", "transport": "usb", "device": "/dev/dsp408/usb"}]
        mapping = b' -i ".html=$base/dsp408-page"'
        old = procd_script(base, "192.0.2.1", 8080, 8443, "192.0.2.77", 9780,
                           meters_only=True, devices=devices).encode().replace(mapping, b"")
        new = old.replace(b" -x /cgi-bin", b" -x /cgi-bin" + mapping)
        for accounts in (False, True):
            for installed, enable, expected in ((old, True, new), (new, True, None),
                                                (new, False, old), (old, False, None)):
                with self.subTest(accounts=accounts, enabled=enable, changed=expected is not None):
                    files, command = self.prepare_account_update(
                        wrapper, accounts=accounts, init_source=installed, page_handler=enable)
                    self.assertEqual(files.get("init.dsp408"), expected)
                    if expected is not None:
                        self.assertIn(sha256(installed).hexdigest(), command)

    def test_normal_update_rejects_an_unrecognized_listener_before_replacing_it(self):
        with self.assertRaisesRegex(ValueError, "listener"):
            self.prepare_account_update(b"legacy CGI", accounts=False, page_handler=True,
                                        init_source=b"#!/bin/sh\nexec /usr/sbin/uhttpd -x /cgi-bin\n")

    def test_explicit_devices_selects_the_listener_for_the_requested_release(self):
        for handler in (False, True):
            with self.subTest(handler=handler):
                files, _ = self.prepare_account_update(b"legacy CGI", page_handler=handler, devices=[])
                self.assertEqual(b' -i ".html=$base/dsp408-page"' in files["init.dsp408"], handler)

    def test_surface_release_upgrades_only_the_legacy_cgi_and_preserves_every_device_route(self):
        legacy, current = self.account_cgi()
        files, command = self.prepare_account_update(legacy)
        path = "www/cgi-bin/dsp"
        self.assertIn(path, files)
        self.assertEqual(files[path], current)
        self.assertNotIn("init.dsp408", files)
        self.assertNotIn("usb-required", files)
        self.assertIn(path.encode() + b"\n", files["UPDATE_FILES"])
        self.assertIn(f"{sha256(current).hexdigest()}  {path}".encode(), files["SHA256SUMS"])
        self.assertEqual(json.loads(files["www/release.json"])["sha256"][path], sha256(current).hexdigest())
        self.assertIn(sha256(legacy).hexdigest(), command)

    def test_manager_registry_upgrades_an_existing_surface_installation(self):
        legacy, current = self.account_cgi()
        previous = legacy.replace(update_c50.CGI_LEGACY_ROUTE, update_c50.CGI_SURFACE_ROUTE)
        files, _ = self.prepare_account_update(previous)
        self.assertEqual(files["www/cgi-bin/dsp"], current)

    def test_surface_release_leaves_the_current_cgi_and_older_non_account_installs_alone(self):
        legacy, current = self.account_cgi()
        for wrapper, account_mode, surfaces in ((current, True, True), (b"older CGI", False, True),
                                                (legacy, True, False)):
            with self.subTest(account_mode=account_mode, surfaces=surfaces):
                files, _ = self.prepare_account_update(wrapper, accounts=account_mode, surfaces=surfaces)
                self.assertNotIn("www/cgi-bin/dsp", files)

    def test_surface_release_requires_explicit_devices_for_unknown_or_oversized_account_cgi(self):
        legacy, current = self.account_cgi()
        old_scope = b'''[ "$scope" = '*' ] || [ "$scope" = "$target" ] || reject '403 Forbidden'\n'''
        for wrapper in (b"#!/bin/sh\n" + old_scope,
                        legacy.replace(b'DSP408_ACCOUNT_DEVICE="$target"', b'DSP408_ACCOUNT_DEVICE=default'),
                        current + b"#" * (256 * 1024)):
            with self.subTest(size=len(wrapper)):
                with self.assertRaisesRegex(ValueError, "--devices"):
                    self.prepare_account_update(wrapper)

    def test_surface_update_refuses_to_replace_a_cgi_changed_after_the_archive_was_prepared(self):
        base, init = self.service()
        cgi = base / "www/cgi-bin/dsp"
        cgi.parent.mkdir()
        original, replacement = self.account_cgi()
        cgi.write_bytes(original + b"# routes changed after read\n")
        payload = self.root / "surface-update.tar"
        payload.write_bytes(package_release({"dsp408-info": (b"#!/bin/sh\n", 0o700),
                                             "www/cgi-bin/dsp": (replacement, 0o755)}))
        command = ["busybox", "sh", str(PROJECT / "tools/update_c50.sh"), str(base), str(init),
                   str(self.root / "dsp.lock"), str(payload), "", sha256(original).hexdigest()]
        with self.assertRaisesRegex(RuntimeError, "installed CGI wrapper changed"):
            run_update(command, lambda: self.fail("An outdated wrapper reached readiness"))
        self.assertEqual(cgi.read_bytes(), original + b"# routes changed after read\n")
        self.assertFalse((self.root / "events").exists())
        cgi.write_bytes(original)
        run_update(command, lambda: self.assertEqual(cgi.read_bytes(), replacement))
        self.assertEqual(cgi.read_bytes(), replacement)

    def test_device_update_replaces_and_rolls_back_the_active_init_and_cgi(self):
        base, init = self.service()
        cgi = base / "www/cgi-bin/dsp"
        cgi.parent.mkdir()
        cgi.write_bytes(b"#!/bin/sh\n# original CGI\n")
        old_init = init.read_bytes()
        new_init = b'#!/bin/sh\n# updated service\n[ "$1" != stop ]\n'
        new_cgi = b"#!/bin/sh\n# updated CGI\n"
        binary = b"#!/bin/sh\nprintf '{}\\n'\n"
        files = {"dsp408-info": (binary, 0o700), "init.dsp408": (new_init, 0o755),
                 "www/cgi-bin/dsp": (new_cgi, 0o755), "usb-required": (b"0\n", 0o600)}
        payload = self.root / "registry-update.tar"
        payload.write_bytes(package_release(files))
        command = ["busybox", "sh", str(PROJECT / "tools/update_c50.sh"), str(base), str(init),
                   str(self.root / "dsp.lock"), str(payload)]

        def verify():
            self.assertEqual(init.read_bytes(), new_init)
            self.assertEqual(cgi.read_bytes(), new_cgi)
            self.assertTrue(cgi.stat().st_mode & 0o100)

        def reject():
            verify()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            run_update(command, reject)
        self.assertEqual(init.read_bytes(), old_init)
        self.assertIn(b"original CGI", cgi.read_bytes())
        self.assertFalse((base / "usb-required").exists())
        run_update(command, verify)
        verify()

    def test_update_rejects_a_concurrently_changed_init_before_stopping_the_service(self):
        base, init = self.service()
        original = init.read_bytes()
        init.write_bytes(original + b"# local change after update preparation\n")
        command = [*self.transaction(base, init), "", "", sha256(original).hexdigest()]
        with self.assertRaisesRegex(RuntimeError, "installed init script changed"):
            run_update(command, lambda: self.fail("An outdated listener reached readiness"))
        self.assertFalse((self.root / "events").exists())

    def test_html_handler_and_listener_are_installed_and_rolled_back_together(self):
        base, init = self.service()
        old_init = init.read_bytes()
        new_init = old_init + b"# updated listener\n"
        handler = b"#!/bin/sh\n# fixture handler\n"
        files = {"dsp408-info": (b"#!/bin/sh\n", 0o700), "dsp408-page": (handler, 0o755),
                 "init.dsp408": (new_init, 0o755)}
        archive = self.root / "handler.tar"
        archive.write_bytes(package_release(files))
        command = ["busybox", "sh", str(PROJECT / "tools/update_c50.sh"), str(base), str(init),
                   str(self.root / "dsp.lock"), str(archive), "", "", sha256(old_init).hexdigest()]

        def verify():
            self.assertEqual(init.read_bytes(), new_init)
            self.assertEqual((base / "dsp408-page").read_bytes(), handler)
            self.assertEqual((base / "dsp408-page").stat().st_mode & 0o777, 0o755)

        def reject():
            verify()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            run_update(command, reject)
        self.assertEqual(init.read_bytes(), old_init)
        self.assertFalse((base / "dsp408-page").exists())
        run_update(command, verify)
        verify()

    def test_changed_public_files_get_current_http_validator_times(self):
        base, init = self.service()
        files = {"dsp408-info": (b"#!/bin/sh\n", 0o700), "www/app.js": (b"new", 0o644)}
        release = update_c50.release_with_manifest("test-commit", files)
        archive = self.root / "timestamp.tar"
        archive.write_bytes(package_release(release.files))
        before = int(time.time())
        run_update(["busybox", "sh", str(PROJECT / "tools/update_c50.sh"), str(base), str(init),
                    str(self.root / "dsp.lock"), str(archive)], lambda: None)
        for name in ("app.js", "release.json"):
            self.assertGreaterEqual((base / "www" / name).stat().st_mtime, before)

    def service(self):
        base = self.root / "service"
        (base / "www").mkdir(parents=True)
        (base / "www/app.js").write_bytes(b"old")
        (base / "www/initial-status.json").write_bytes(b"snapshot")
        (base / "server.key").write_bytes(b"local fixture")
        init = self.root / "init"
        init.write_text("#!/bin/sh\nprintf '%s\\n' \"$1\" >> " + str(self.root / "events") + "\n")
        init.chmod(0o700)
        return base, init

    def transaction(self, base, init, launcher=None, *, legacy=False):
        new = b'#!/bin/sh\nprintf "{}\\n"\n'
        files = {"www/app.js": (b"new", 0o644), "dsp408-info": (new, 0o700)}
        if launcher and not legacy:
            files["dspctl"] = ((PROJECT / "dspctl").read_bytes(), 0o700)
        archive = package_release(files)
        payload = self.root / "update.tar"
        payload.write_bytes(archive)
        command = ["busybox", "sh", str(PROJECT / "tools/update_c50.sh"), str(base), str(init),
                   str(self.root / "dsp.lock"), str(payload)]
        if launcher:
            command.append(str(launcher))
        return command

    def apply(self, base, init, verify, launcher=None, *, legacy=False):
        run_update(self.transaction(base, init, launcher, legacy=legacy), verify)

    def test_update_installs_dspctl_on_path_and_removes_new_link_on_rollback(self):
        base, init = self.service()
        launcher = self.root / "dspctl"

        def check():
            self.assertEqual(launcher.readlink(), base / "dspctl")
            subprocess.run([str(launcher), "--help"], check=True, stdout=subprocess.DEVNULL)

        def reject():
            check()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            self.apply(base, init, reject, launcher)
        self.assertFalse(launcher.is_symlink())
        self.assertFalse((base / "dspctl").exists())
        self.apply(base, init, check, launcher)
        check()

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            self.apply(base, init, reject, launcher)
        check()

    def test_downgrade_retires_dspctl_transactionally(self):
        base, init = self.service()
        launcher = self.root / "dspctl"
        self.apply(base, init, lambda: None, launcher)

        def check():
            self.assertFalse(launcher.is_symlink())
            self.assertFalse((base / "dspctl").exists())

        def reject():
            check()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            self.apply(base, init, reject, launcher, legacy=True)
        self.assertEqual(launcher.readlink(), base / "dspctl")
        self.assertTrue((base / "dspctl").is_file())
        self.apply(base, init, check, launcher, legacy=True)
        check()

    def test_downgrade_retires_only_owned_wlan_assets_and_restores_on_rollback(self):
        base, init = self.service()
        web = base / "www"
        source = PROJECT / "web/wlan"
        assets = {"wlan.html": "index.html", "wlan.css": "wlan.css", "wlan.js": "wlan.js"}
        for name, original in assets.items():
            (web / name).write_bytes((source / original).read_bytes())
        (web / "custom.js").write_text("local")

        def reject():
            self.assertFalse(any((web / name).exists() for name in assets))
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            self.apply(base, init, reject)
        for name, original in assets.items():
            self.assertEqual((web / name).read_bytes(), (source / original).read_bytes())

        self.apply(base, init, lambda: None)
        self.assertFalse(any((web / name).exists() for name in assets))
        (web / "wlan.html").write_bytes((source / "index.html").read_bytes())
        (web / "wlan.css").write_text("locally maintained style")
        (web / "wlan.js").symlink_to("custom.js")
        self.apply(base, init, lambda: None)
        self.assertFalse((web / "wlan.html").exists())
        self.assertEqual((web / "wlan.css").read_text(), "locally maintained style")
        self.assertTrue((web / "wlan.js").is_symlink())
        self.assertEqual((web / "custom.js").read_text(), "local")

    def test_partial_replacement_restores_original_inodes_on_limited_flash(self):
        base, init = self.service()
        app = base / "www/app.js"
        binary = base / "dsp408-info"
        binary.write_bytes(b"installed binary")
        binary.chmod(0o751)
        app_inode = app.stat().st_ino
        binary_inode = binary.stat().st_ino
        # Fail the second rename after the first file has already been replaced.
        with init.open("a") as script:
            script.write(f'if [ "$1" = stop ]; then rm -f "{base}"/.update.*/new/dsp408-info; fi\n')

        with self.assertRaisesRegex(RuntimeError, "^ROLLED_BACK$"):
            self.apply(base, init, lambda: self.fail("Incomplete release reached readiness"))

        self.assertEqual((app.read_bytes(), app.stat().st_ino), (b"old", app_inode))
        self.assertEqual((binary.read_bytes(), binary.stat().st_ino), (b"installed binary", binary_inode))
        self.assertEqual(binary.stat().st_mode & 0o777, 0o751)
        self.assertEqual(list(base.glob(".update.*")), [])

    def test_update_keeps_identical_flash_files_without_replacing_them(self):
        base, init = self.service()
        app = base / "www/app.js"
        app.write_bytes(b"new")
        app.chmod(0o644)
        inode = app.stat().st_ino
        self.apply(base, init, lambda: self.assertEqual(app.stat().st_ino, inode))
        self.assertEqual(app.stat().st_ino, inode)

    def test_low_space_selects_ram_before_writing_a_flash_stage(self):
        base, init = self.service()
        transaction = self.transaction(base, init)
        flag = self.root / "staging-attempt"
        script = '''df() {
    echo "Filesystem 1K-blocks Used Available Use% Mounted on"
    echo "/dev/test 1280 1279 1 99% /overlay"
}
cp() {
    for arg do case "$arg" in */new/*) touch "$staging_flag" ;; esac; done
    command cp "$@"
}
. "$0"
'''
        command = [*transaction[:2], "-c", 'staging_flag="' + str(flag) + '"\n' + script, *transaction[2:]]
        run_update(command, lambda: self.assertEqual((base / "www/app.js").read_bytes(), b"new"))
        self.assertFalse(flag.exists())

    def test_update_without_space_for_a_full_flash_stage_can_commit_or_roll_back(self):
        base, init = self.service()
        app = base / "www/app.js"
        transaction = self.transaction(base, init)
        enforce_limit = '''cp() {
    for arg do case "$arg" in */new/*) return 1 ;; esac; done
    command cp "$@"
}
. "$0"
'''
        command = [*transaction[:2], "-c", enforce_limit, *transaction[2:]]

        def verify():
            self.assertEqual(app.read_bytes(), b"new")

        def reject():
            verify()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            run_update(command, reject)
        self.assertEqual(app.read_bytes(), b"old")
        self.assertFalse((base / "dsp408-info").exists())
        run_update(command, verify)
        verify()

    def test_ram_update_reuses_space_of_a_verified_old_file_and_restores_it_on_failure(self):
        base, init = self.service()
        binary = base / "dsp408-info"
        binary.write_bytes(b"old executable")
        binary.chmod(0o751)
        transaction = self.transaction(base, init)
        # Simulate flash that fits either executable, but never both at once.
        limit = """cp() {
            case "$3" in
                */new/*) return 1 ;;
                */incoming) case "$2" in
                    */dsp408-info) if [ -e "BASE_PATH/dsp408-info" ]; then
                        echo partial > "$3"
                        return 1
                    fi ;;
                esac ;;
            esac
            command cp "$@"
        }
        . "$0"
        """.replace("BASE_PATH", str(base))
        command = [*transaction[:2], "-c", limit, *transaction[2:]]

        def ready():
            self.assertTrue(binary.read_bytes().startswith(b"#!/bin/sh"))
            self.assertEqual((base / "www/app.js").read_bytes(), b"new")

        def reject():
            ready()
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            run_update(command, reject)
        self.assertEqual(binary.read_bytes(), b"old executable")
        self.assertEqual(binary.stat().st_mode & 0o777, 0o751)
        self.assertEqual((base / "www/app.js").read_bytes(), b"old")
        run_update(command, ready)
        ready()

    def test_rollback_copies_the_original_when_a_hard_link_is_unavailable(self):
        base, init = self.service()
        app = base / "www/app.js"
        app.chmod(0o640)
        marker = self.root / "link-attempt"
        transaction = self.transaction(base, init)
        refuse_links = f'ln() {{ touch "{marker}"; return 1; }}; . "$0"'
        command = [*transaction[:2], "-c", refuse_links, *transaction[2:]]

        def reject():
            self.assertEqual(app.read_bytes(), b"new")
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            run_update(command, reject)
        self.assertTrue(marker.exists())
        self.assertEqual((app.read_bytes(), app.stat().st_mode & 0o777), (b"old", 0o640))

    def test_failed_health_check_restores_original_files(self):
        base, init = self.service()

        def reject():
            self.assertEqual((base / "www/app.js").read_bytes(), b"new")
            raise ValueError("readiness failed")

        with self.assertRaisesRegex(ValueError, "readiness failed"):
            self.apply(base, init, reject)
        self.assertEqual((base / "www/app.js").read_bytes(), b"old")
        self.assertFalse((base / "dsp408-info").exists())
        self.assertEqual((base / "server.key").read_bytes(), b"local fixture")
        self.assertEqual((self.root / "events").read_text().splitlines(), ["stop", "start", "stop", "start"])

    def test_disconnected_update_restores_service_even_with_init_output(self):
        base, init = self.service()
        with init.open("a") as script:
            script.write('printf "Service %s\\n" "$1" >&2\n')

        with subprocess.Popen(self.transaction(base, init), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, bufsize=0) as process:
            try:
                self.assertEqual(receive(process.stdout, 5), "READY")
                self.assertEqual((base / "www/app.js").read_bytes(), b"new")
                process.stdout.close()
                process.stderr.close()
                process.stdin.close()
                self.assertNotEqual(process.wait(timeout=5), 0)
            finally:
                if process.poll() is None:
                    process.kill()

        self.assertEqual((base / "www/app.js").read_bytes(), b"old")
        self.assertFalse((base / "dsp408-info").exists())
        self.assertEqual((base / "www/initial-status.json").read_bytes(), b"snapshot")
        self.assertEqual((self.root / "events").read_text().splitlines(), ["stop", "start", "stop", "start"])

    def test_verified_update_keeps_new_release_and_preserves_status(self):
        base, init = self.service()
        self.apply(base, init, lambda: self.assertEqual((base / "www/app.js").read_bytes(), b"new"))
        self.assertEqual((base / "www/app.js").read_bytes(), b"new")
        self.assertEqual((base / "www/initial-status.json").read_bytes(), b"snapshot")
        self.assertEqual((self.root / "events").read_text().splitlines(), ["stop", "start"])

    def test_update_acquires_a_short_window_in_the_settings_lock(self):
        base, init = self.service()
        lock = self.root / "dsp.lock.manual"
        started = Event()
        stop = Event()

        def simulate_sync():
            with lock.open("a+b") as handle:
                fcntl.flock(handle, fcntl.LOCK_EX)
                started.set()
                while not stop.wait(0.23):
                    fcntl.flock(handle, fcntl.LOCK_UN)
                    if stop.wait(0.035):
                        break
                    fcntl.flock(handle, fcntl.LOCK_EX)
                    if stop.wait(0.735):
                        break

        holder = Thread(target=simulate_sync)
        holder.start()
        try:
            self.assertTrue(started.wait(2))
            self.apply(base, init, lambda: self.assertEqual((base / "www/app.js").read_bytes(), b"new"))
        finally:
            stop.set()
            holder.join(2)
        self.assertFalse(holder.is_alive())
        self.assertEqual((self.root / "events").read_text().splitlines(), ["stop", "start"])

    def test_busy_settings_lock_expires_before_stopping_service(self):
        base, init = self.service()
        with (self.root / "dsp.lock.manual").open("a+b") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            with self.assertRaisesRegex(RuntimeError, "waiting for the DSP408 settings lock"):
                self.apply(base, init, lambda: self.fail("Update should be blocked"))
            with (self.root / "dsp.lock.update").open("a+b") as update_lock:
                fcntl.flock(update_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertEqual((base / "www/app.js").read_bytes(), b"old")
        self.assertFalse((self.root / "events").exists())
        with (self.root / "dsp.lock.manual").open("a+b") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_update_stops_persistent_dsp_session_before_acquiring_its_lock(self):
        base, init = self.service()
        lock = self.root / "dsp.lock"
        holder = subprocess.Popen(
            [sys.executable, "-c", "import fcntl, signal, sys; f = open(sys.argv[1], 'w'); "
             "fcntl.flock(f, fcntl.LOCK_EX); print('locked', flush=True); signal.pause()", str(lock)],
            stdout=subprocess.PIPE, text=True)

        def stop_holder():
            if holder.poll() is None:
                holder.terminate()
            holder.communicate(timeout=5)

        self.addCleanup(stop_holder)
        self.assertEqual(holder.stdout.readline().strip(), "locked")
        with init.open("a") as script:
            script.write(f'if [ "$1" = stop ]; then kill {holder.pid}; fi\n')
        self.apply(base, init, lambda: self.assertEqual((base / "www/app.js").read_bytes(), b"new"))
        self.assertEqual((self.root / "events").read_text().splitlines(), ["stop", "start"])

    def test_readiness_waits_for_https_after_http_is_already_up(self):
        https_attempts = 0
        spec = b"x" * (150 * 1024)
        served = spec

        def fetch(path, *, context=None, method="GET", **kwargs):
            nonlocal https_attempts
            if path == "/" and context is not None:
                https_attempts += 1
                if https_attempts == 1:
                    raise ConnectionRefusedError()
                return 401, b""
            if path == "/":
                return 200, b'<body data-live-edit-port="18447">'
            if path == "/initial-status.json":
                return 200, b"snapshot"
            if path == "/cgi-bin/dsp/v1":
                if method == "POST":
                    return 405, b""
                return 200, json.dumps({"write_enabled": context is not None}).encode()
            if path == "/cgi-bin/dsp/v1/capabilities":
                return 200, b"{}"
            if path == "/openapi.json":
                with patch("install_web_service.HTTPConnection") as connection:
                    response = connection.return_value.getresponse.return_value
                    response.status = 200
                    response.read.side_effect = BytesIO(served).read
                    return fetch_service(path, **kwargs)
            raise AssertionError(path)

        with patch("install_web_service.fetch", side_effect=fetch), patch("install_web_service.time.sleep"):
            verify_service(b"snapshot", object(), "local-test", https_port=18447, expected_spec=spec)
            self.assertEqual(https_attempts, 2)
            served += b"!"
            with self.assertRaisesRegex(ValueError, "matching OpenAPI"):
                verify_service(b"snapshot", object(), "local-test", https_port=18447, expected_spec=spec)

    def test_account_mode_checks_the_public_login_and_protects_the_snapshot(self):
        standalone_snapshot_status = 401

        def fetch(path, *, context=None, authorization=None, https_port, **kwargs):
            self.assertIsNotNone(context)
            if https_port == 443:
                self.assertIsNone(authorization)
                status = {"/": 200, "/cgi-bin/dsp/v1/account/session": 401, "/cgi-bin/dsp/v1/devices": 401,
                          "/initial-status.json": standalone_snapshot_status}[path]
                return status, b""
            if authorization is None:
                self.assertEqual(path, "/")
                return 401, b""
            return 200, {"/": b'<body data-live-edit-port="8443">', "/initial-status.json": b"snapshot",
                         "/cgi-bin/dsp/v1": b'{"write_enabled":true}', "/cgi-bin/dsp/v1/capabilities": b"{}",
                         "/openapi.json": b"spec"}[path]

        with patch("install_web_service.fetch", side_effect=fetch):
            verify_service(b"snapshot", object(), "local-test", accounts=True, expected_spec=b"spec")
            standalone_snapshot_status = 200
            with self.assertRaisesRegex(ValueError, "standalone account console failed"):
                verify_service(b"snapshot", object(), "local-test", accounts=True, expected_spec=b"spec")


if __name__ == "__main__":
    unittest.main()
