# Architecture Decision Records

This directory is the **canonical** technical documentation for Epsylon. All new
architecture and stack decisions are recorded here in English.

Older French design notes in [`docs/cadrage-mvp.md`](../cadrage-mvp.md) and
[`docs/cheminement-et-choix.md`](../cheminement-et-choix.md) remain useful context
but must not contradict ADRs. When they conflict, the ADR wins; migrate or update
the French docs when behaviour is implemented.

## Index

| ADR | Title | Status |
| --- | --- | --- |
| [0001](./0001-canonical-architecture-and-stack.md) | Canonical architecture and stack | Accepted |
| [0002](./0002-manifest-and-epsylon-yaml.md) | Manifest (`epsylon.yaml`) and validation | Accepted |
| [0003](./0003-json-output-contract.md) | Machine-readable CLI output (`--json`) | Accepted |

## Format

Each ADR uses:

- **Status** — Proposed, Accepted, Deprecated, Superseded
- **Context** — Forces and constraints
- **Decision** — What we chose
- **Consequences** — Trade-offs and follow-ups

```bash
# Next number: 0004
```