"""Compare the console's field definitions with the API it calls."""

from hashlib import sha256
import json
from pathlib import Path
from struct import pack
import subprocess
import unittest

from api_contract import query_schema, request_schema, validate


class UIContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        script = Path(__file__).with_name("ui_contract.mjs")
        cls.ui = json.loads(subprocess.check_output(["node", "--experimental-default-type=module", script]))

    def test_pinned_shared_console_assets(self):
        web = Path(__file__).resolve().parents[1] / "web"
        manifest = json.loads((web / "console-ui.json").read_text())
        self.assertRegex(manifest["revision"], r"^[a-f0-9]{40}$")
        for name in ("index.html", "settings-host.js", "settings-eq-editor.js"):
            self.assertIn(name, manifest["sha256"])
        flat_assets = {entry.name for entry in web.iterdir() if entry.is_file()}
        host_assets = {"openapi.json", "console-ui.json", "console-adapter.js", "account-session.js"}
        self.assertEqual(flat_assets, set(manifest["sha256"]) | host_assets)
        for name, expected in manifest["sha256"].items():
            with self.subTest(asset=name):
                self.assertEqual(Path(name).name, name)
                self.assertFalse((web / name).is_symlink())
                self.assertEqual(sha256((web / name).read_bytes()).hexdigest(), expected)

    def test_packaged_console_includes_the_shared_assistant_contract(self):
        from run_web_preview import web_assets

        self.assertIn("assistant-tools.json", web_assets())

    def assert_field_matches(self, field, schema):
        if "choices" in field:
            choices = [choice[0] if isinstance(choice, list) else choice for choice in field["choices"]]
            allowed = schema.get("enum")
            if allowed is None:
                self.assertEqual(schema["type"], "integer")
                allowed = range(schema["minimum"], schema["maximum"] + 1)
            self.assertCountEqual(choices, map(str, allowed))
            return

        self.assertEqual(field.get("min"), schema.get("minimum"))
        self.assertEqual(field.get("max"), schema.get("maximum"))
        self.assertEqual(field.get("maxLength"), schema.get("maxLength"))
        if schema["type"] == "string":
            self.assertEqual(field["type"], "text")
            self.assertEqual(field.get("required", True), schema.get("minLength", 0) > 0)
        else:
            self.assertEqual(field["type"], "number")
        if schema["type"] == "integer":
            self.assertEqual(field.get("step"), schema.get("multipleOf", 1))

    def test_edit_fields_match_documented_limits(self):
        for name, fields in self.ui["forms"].items():
            properties = request_schema(name)["properties"]
            for key, field in fields.items():
                with self.subTest(operation=name, field=key):
                    if name == "preset-store" and key == "value":
                        # The LAN editor displays 19 slots. The API schema also covers USB.
                        choices = field["choices"]
                        self.assertCountEqual(choices, (f"U{slot:02}" for slot in range(1, 20)))
                        for choice in choices:
                            validate(properties[key], choice, "LAN preset store slot")
                    else:
                        self.assert_field_matches(field, properties[key])

    def test_input_eq_bands_match_channel_specific_limits(self):
        schema = request_schema("peq")
        limits = schema["properties"]["value"] | schema["allOf"][0]["then"]["properties"]["value"]
        self.assert_field_matches({"choices": self.ui["inputEqBands"]}, limits)

    def test_raw_dynamics_outside_supported_limits_are_read_only(self):
        self.assertEqual(self.ui["dynamicsEditing"], {
            "limiterInRange": True, "limiterUnknownRatio": False, "compressorUnknownKnee": False,
        })

    def test_fir_upload_and_diagnostics_match_documented_limits(self):
        self.assert_field_matches(self.ui["firWindowField"], query_schema("get", "fir-window", "value"))
        self.assert_field_matches(self.ui["firImportName"], query_schema("post", "fir-upload", "value"))
        self.assertEqual(self.ui["firImportSize"], request_schema("fir-upload", "text/plain")["maxLength"])

    def test_fir_backup_downloads_preserve_signed_zero_and_float32_extremes(self):
        example = self.ui["firBackupExample"]
        taps = example["text"].splitlines()
        self.assertEqual(len(taps), 512)
        self.assertEqual(taps[:3], ["-0.0", "1.40129846e-45", "3.40282347e+38"])
        data = json.loads(example["json"])
        self.assertEqual(data["name"], 'FIR"\\')
        self.assertEqual(pack("<512f", *data["coefficients"]), pack("<512f", *map(float, taps)))


if __name__ == "__main__":
    unittest.main()
