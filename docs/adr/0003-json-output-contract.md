# ADR-0003: Machine-readable CLI output (`--json`)

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md) |

## Context

Every command accepts `--json` for CI and agent-driven workflows. The skeleton
currently emits `{ "command", "status": "not_implemented" }`. We need a stable,
versioned envelope before commands gain real data payloads.

## Decision

### Envelope (all commands)

Stdout is a **single JSON object** per invocation (one line or pretty-printed —
default **one JSON line** for CI). Structure:

```json
{
  "schemaVersion": 1,
  "command": "init",
  "status": "success",
  "data": {},
  "errors": []
}
```

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `schemaVersion` | integer | yes | Envelope version (not manifest version) |
| `command` | string | yes | Subcommand name |
| `status` | string | yes | See status enum below |
| `data` | object | no | Command-specific payload when `status` is `success` or partial |
| `errors` | array | no | Structured errors when `status` is `error` or `partial` |

**Status enum (MVP):**

- `success` — completed; exit code `0`
- `error` — failed; exit code `1` (or domain-specific non-zero)
- `partial` — some checks or steps failed but output is usable; exit code `1`
- `not_implemented` — command stub; exit code `2` (existing `EXIT_NOT_IMPLEMENTED`)

Each error item:

```json
{
  "code": "MANIFEST_INVALID",
  "message": "human-readable summary",
  "path": "optional.json.pointer"
}
```

### Versioning policy

- **Breaking changes** to the envelope or to a command’s `data` shape require:
  - incrementing `schemaVersion` and/or
  - a **major** semver bump of the `epsylon` npm package.
- Minor semver may add optional `data` fields without breaking consumers.
- Document per-command `data` shapes in ADR appendices or `docs/schemas/` as they
  are implemented.

### Human vs JSON

- With `--json`, **no** unrelated human prose on stdout (stderr may carry logs later).
- Without `--json`, human-readable output remains the default.

### Current stub

Until commands are implemented, stubs must use the full envelope:

```json
{
  "schemaVersion": 1,
  "command": "plan",
  "status": "not_implemented",
  "errors": []
}
```

## Consequences

- Implement `src/output/json.ts` (or similar) as the single serializer.
- CLI tests assert envelope shape for every command.
- Agent skills can depend on `schemaVersion` and `status` without parsing logs.