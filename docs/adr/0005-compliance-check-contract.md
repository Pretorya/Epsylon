# ADR-0005: Compliance check (`check`) contract

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Depends on** | [ADR-0001](./0001-canonical-architecture-and-stack.md), [ADR-0004](./0004-manifest-v1-and-init.md) |

## Context

ADR-0001 defines bundled YAML rules plus TypeScript evaluators. ADR-0004 fixes
manifest fields that rules consume. We still need a stable contract for per-rule
results, global CLI status, and human output before implementing `check`.

## Decision

### Rule definition (bundled)

- Rule files under **`rules/*.yaml`** in the package (ADR-0001).
- Each rule includes at least: `id`, `severity` (`error` | `warning` | `info`),
  `description`, `remediation`, and machine-oriented `evaluator` key (maps to TS).

### Per-rule result

Each evaluated rule produces:

| Field | Values |
| --- | --- |
| `outcome` | `pass` \| `fail` \| `unverifiable` \| `not_applicable` |
| `severity` | Copied from rule definition |
| `message` | Human-readable summary |
| `remediation` | From rule when `fail` or `unverifiable` |
| `evidence` | `static` \| `declared` \| `mixed` — how the rule reached its outcome |

**Semantics**

- **`static`** — conclusion from repo artefacts (compose, files, `package.json`
  scan) without trusting user declarations.
- **`declared`** — conclusion from `epsylon.yaml` `compliance.*` or manifest-only
  fields (cadrage « déclaré »).
- **`mixed`** — both static and declared inputs; message should state which part
  failed or is missing.

- **`unverifiable`** — prerequisite missing (often declarative `compliance.*` or
  unknown generated files); distinct from failure.
- **`not_applicable`** — rule does not apply to this manifest/stack.
- Declarative manifest fields (e.g. `compliance.backup` absent) lead to
  **`unverifiable`** for backup-related rules, not automatic `fail`.

`compliance.hosting.region` must be a non-empty EU code for region rules to
**pass** or **fail**; empty or null yields **`unverifiable`** with remediation to
set the field (ADR-0004).

### Global status and exit codes

When command finishes:

| Condition | JSON `status` | Exit code |
| --- | --- | --- |
| All rules `pass`, `not_applicable`, or `unverifiable` | `success` | `0` |
| Any rule `fail` with severity `warning` only (no `error` fail) | `partial` | `1` |
| Any rule `fail` with severity `error` | `error` | `1` |

`--json` `data` includes `summary` (counts per outcome) and `rules[]` with the
per-rule shape above.

### Human output (MVP)

- **Terminal only** — table or aligned text on stdout (include `evidence` column or
  suffix where helpful); no `COMPLIANCE.md` file.
- Machine-readable **`--json`** remains the sole structured export at MVP.
- No `--report` flag in MVP; Markdown file export may be added later.

**Amendment (0.2, issue #67).** `check --report [path]` also writes a Markdown
report, by default `.epsylon/COMPLIANCE.md` (a path is relative to `--cwd`).
Terminal output and `--json` are unchanged, except `data.reportPath` when a
report is written. The report is written whatever the outcome, and the exit
code does not change. It holds rule outcomes, messages and remediations, never
secret values, and states that it is not a GDPR certification.

### Strict mode

See [ADR-0006](./0006-deploy-packaging-and-governance.md): **`check --strict`**
promotes `unverifiable` outcomes on **error**-severity rules to **`fail`** for
global status. Default `check` stays permissive for early migration workflows.

### Inputs

- **`epsylon.yaml`** at repo root (required).
- Generated artefacts under **`.epsylon/`** when a rule inspects Dockerfile,
  compose, or TLS configuration; if missing, applicable rules are `unverifiable`
  with remediation pointing to `epsylon plan`.

## Consequences

- CI gates on exit code `1` when `error`-severity rules fail.
- Agents can rely on stable `outcome` enum in JSON without parsing terminal output.
- Backup/logging rules stay informative until the user extends `compliance`.