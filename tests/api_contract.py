"""Validate data against the schemas served with the DSP408 console."""

import json
from pathlib import Path

from jsonschema import Draft202012Validator, ValidationError


DOCUMENT = json.loads((Path(__file__).resolve().parents[1] / "web/openapi.json").read_bytes())
API_PATH = "/cgi-bin/dsp/v1"
FORM = "application/x-www-form-urlencoded"


def operation(method, name):
    path = f"{API_PATH}/{name}" if name else API_PATH
    return DOCUMENT["paths"][path][method]


def resolve(schema):
    if "$ref" not in schema:
        return schema
    reference = schema["$ref"]
    if not reference.startswith("#/"):
        raise ValueError(f"Expected a local OpenAPI reference, got {reference}")
    value = DOCUMENT
    for key in reference[2:].split("/"):
        value = value[key.replace("~1", "/").replace("~0", "~")]
    return value


def request_schema(name, content_type=FORM):
    return operation("post", name)["requestBody"]["content"][content_type]["schema"]


def query_schema(method, name, key):
    return next(item["schema"] for item in operation(method, name)["parameters"]
                if item.get("in") == "query" and item["name"] == key)


def validate(schema, value, label):
    # OpenAPI stores its reusable JSON Schemas under components.
    validator = Draft202012Validator({**schema, "components": DOCUMENT["components"]})
    try:
        validator.validate(value)
    except ValidationError as exc:
        path = ".".join(map(str, exc.absolute_path)) or "$"
        raise AssertionError(f"{label} {path}: {exc.message}") from exc


def validate_response(method, name, status, value):
    response = resolve(operation(method, name)["responses"][str(status)])
    schema = response["content"]["application/json"]["schema"]
    validate(schema, value, f"{method.upper()} {name or API_PATH} HTTP {status}")


def reject_non_json_number(value):
    raise ValueError(f"{value} is not a JSON number")
