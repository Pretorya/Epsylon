# ADR-0008: Encryption-at-rest field in the manifest

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-06 |
| **Depends on** | [ADR-0002](./0002-manifest-and-epsylon-yaml.md), [ADR-0004](./0004-manifest-v1-and-init.md), [ADR-0005](./0005-compliance-check-contract.md) |

## Context

The bundled rule `encryption-at-rest` (severity `warning`, evidence `declared`)
can never pass or fail. Manifest v1 has no field for it, so the evaluator always
returns `unverifiable` with "Manifest v1 does not declare encryption at rest."
Its remediation, "Declare how the database volume is encrypted at rest", names
no key the user could set.

Epsylon cannot observe disk encryption from the repository. Whether a volume is
encrypted depends on the host: the provider's block storage, LUKS on the server,
or encryption inside the application. Like the hosting region and the backup
destination, it can only be declared.

The 0.2 roadmap issue called this "manifest 1.1". ADR-0004 says `schemaVersion`
is a positive integer, incremented only when a released Epsylon can no longer
read older manifests. An optional field does not meet that bar.

## Decision

### Field

Add an optional block to `compliance`, shaped like `backup` and `logging`:

```yaml
compliance:
  hosting:
    region: FR
  encryption:            # optional block
    atRest: provider     # provider | host | application | none | null
```

| Value | Meaning |
| --- | --- |
| `provider` | The hosting provider encrypts the volumes that hold data (for example encrypted block storage) |
| `host` | The server encrypts its disks itself (for example LUKS or dm-crypt) |
| `application` | Data is encrypted before it is written (for example `pgcrypto` or an application key) |
| `none` | Data volumes are not encrypted at rest |
| `null` | Not declared yet |

The declaration covers every volume that holds application data: the Compose
Postgres volume and any other named data volume. Per-volume declarations are out
of scope.

An enum, rather than a boolean, records *how* the data is protected, which is what
a reviewer asks next. Free text is rejected so `check` can evaluate the value.

### Rule outcome

`encryption-at-rest` keeps severity `warning` and evidence `declared`.

| `compliance.encryption.atRest` | Outcome |
| --- | --- |
| Block or key absent, or `null` | `unverifiable` |
| `none` | `fail` |
| `provider`, `host`, `application` | `pass` (message names the declared method) |

The remediation names the key: set `compliance.encryption.atRest` in
`epsylon.yaml` to `provider`, `host`, or `application`.

### Version

- `schemaVersion` stays **1**. The block is optional, and every existing v1 file
  stays valid without change. No migration.
- `init` does not write the block, as for `backup` and `logging` (ADR-0004).
  The rule's remediation points to the key.
- The JSON Schema export (`docs/schemas/epsylon.manifest.schema.json`) gains the
  optional property.

## Consequences

- `encryption-at-rest` can pass or fail for the first time; `check` and
  `COMPLIANCE.md` show it as "Declared in epsylon.yaml", not verified.
- **Forward compatibility.** The manifest schema is strict: Epsylon 0.1.0 rejects
  a manifest that contains `compliance.encryption` as an unknown key. A project
  that sets the field needs Epsylon 0.1.1 or later, where it shipped. The CI
  template pins a version (`docs/ci/github-actions.md`); the 0.1.1 changelog says so.
- Detecting encryption from the host (Coolify, provider APIs) stays out of scope.
- Issue #66 implements this ADR: schema, JSON Schema export, evaluator, rule
  remediation, and tests for a manifest with and without the block.
