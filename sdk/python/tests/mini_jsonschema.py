# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""A small JSON Schema validator for the keywords the exported ACP schema uses (stdlib only)."""

import re
from typing import Any, List

TYPES = {
    "object": lambda value: isinstance(value, dict),
    "array": lambda value: isinstance(value, list),
    "string": lambda value: isinstance(value, str),
    "integer": lambda value: isinstance(value, int) and not isinstance(value, bool),
    "number": lambda value: isinstance(value, (int, float)) and not isinstance(value, bool),
    "boolean": lambda value: isinstance(value, bool),
    "null": lambda value: value is None,
}
KNOWN = {
    "$schema",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "propertyNames",
    "anyOf",
    "oneOf",
    "const",
    "enum",
    "items",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "description",
}


def unknown_keywords(schema: Any) -> List[str]:
    found = []
    if isinstance(schema, dict):
        for key, value in schema.items():
            if key not in KNOWN:
                found.append(key)
            if key == "properties" and isinstance(value, dict):
                for inner in value.values():
                    found.extend(unknown_keywords(inner))
            elif key in ("items", "additionalProperties", "propertyNames"):
                found.extend(unknown_keywords(value))
            elif key in ("anyOf", "oneOf"):
                for inner in value:
                    found.extend(unknown_keywords(inner))
    return found


def errors(value: Any, schema: Any, path: str = "$") -> List[str]:
    if schema is True or schema == {}:
        return []
    if schema is False:
        return [f"{path}: not allowed"]
    problems: List[str] = []
    expected = schema.get("type")
    if expected is not None:
        names = expected if isinstance(expected, list) else [expected]
        if not any(TYPES[name](value) for name in names):
            return [f"{path}: expected {expected}"]
    if "const" in schema and value != schema["const"]:
        problems.append(f"{path}: expected {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        problems.append(f"{path}: not one of {schema['enum']}")
    if isinstance(value, str):
        if len(value) < schema.get("minLength", 0) or len(value) > schema.get("maxLength", float("inf")):
            problems.append(f"{path}: length")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            problems.append(f"{path}: pattern {schema['pattern']}")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if value < schema.get("minimum", float("-inf")) or value > schema.get("maximum", float("inf")):
            problems.append(f"{path}: range")
    if isinstance(value, list):
        if len(value) < schema.get("minItems", 0) or len(value) > schema.get("maxItems", float("inf")):
            problems.append(f"{path}: item count")
        if "items" in schema:
            for index, item in enumerate(value):
                problems.extend(errors(item, schema["items"], f"{path}[{index}]"))
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        for name in schema.get("required", []):
            if name not in value:
                problems.append(f"{path}.{name}: required")
        for name, item in value.items():
            if name in properties:
                problems.extend(errors(item, properties[name], f"{path}.{name}"))
            elif "additionalProperties" in schema:
                problems.extend(errors(item, schema["additionalProperties"], f"{path}.{name}"))
            if "propertyNames" in schema:
                problems.extend(errors(name, schema["propertyNames"], f"{path}.<key>"))
    if "anyOf" in schema and not any(not errors(value, option, path) for option in schema["anyOf"]):
        problems.append(f"{path}: matches no anyOf option")
    if "oneOf" in schema and sum(1 for option in schema["oneOf"] if not errors(value, option, path)) != 1:
        problems.append(f"{path}: must match exactly one oneOf option")
    return problems
