"""Output schema validation and SDK mapping (issue #2722).

An output schema is a JSON Schema object the CLI turns into a ``StructuredOutput`` tool;
the result arrives as ``ResultMessage.structured_output``.
"""

import json

MAX_OUTPUT_SCHEMA_BYTES = 64 * 1024


def validate_output_schema(schema: object) -> None:
    """Raise ValueError unless *schema* is a usable JSON Schema whose root is an object."""
    if schema is None:
        return
    if not isinstance(schema, dict):
        raise ValueError("output_schema must be a JSON object")
    if schema.get("type") != "object":
        raise ValueError('output_schema must describe an object (root "type": "object")')
    try:
        size = len(json.dumps(schema))
    except (TypeError, ValueError) as e:
        raise ValueError(f"output_schema is not valid JSON: {e}") from e
    if size > MAX_OUTPUT_SCHEMA_BYTES:
        raise ValueError(f"output_schema is larger than {MAX_OUTPUT_SCHEMA_BYTES // 1024} KB")
    # jsonschema is a hard dependency of claude-agent-sdk and mcp.
    from jsonschema import Draft202012Validator
    from jsonschema.exceptions import SchemaError
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError as e:
        raise ValueError(f"output_schema is not a valid JSON Schema: {e.message}") from e


def output_format_for(schema: dict | None) -> dict | None:
    """The ``ClaudeAgentOptions.output_format`` value for a stored schema (None = unset)."""
    if not schema:
        return None
    return {"type": "json_schema", "schema": schema}


def structured_output_status(subtype: str | None, structured_output: object) -> str:
    """Outcome of a turn of a session that has an output schema (issue #2722).

    ``returned``; ``invalid`` when the CLI gave up retrying non-matching output
    (``error_max_structured_output_retries``); ``missing`` when the turn ended without a
    result, which is how a launch path or model that cannot produce one shows up.
    """
    if structured_output is not None:
        return "returned"
    if subtype == "error_max_structured_output_retries":
        return "invalid"
    return "missing"
