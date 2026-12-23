# ADR-0001: Canonical architecture and stack

| | |
| --- | --- |
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Supersedes** | Informal architecture in `docs/cadrage-mvp.md` §4 (French) |

## Context

Epsylon is a CLI that helps teams migrate **Vercel-hosted Next.js applications
using PostgreSQL** to **self-hosted infrastructure via Coolify**, with
**technical** (not legal) compliance checks oriented toward EU sovereignty and
good security hygiene.

The repository currently has a thin Commander-based skeleton (`init`, `plan`,
`check`, `deploy`) and design documents in French. We need one English,
version-controlled description of the stack, repository layout, and runtime
architecture before implementing detectors and generators.

## Decision

### Product boundary (MVP)

| In scope | Out of scope (MVP) |
| --- | --- |
| Vercel → Coolify migration path | Dokploy (later via `Target` interface; see [ADR-0012](./0012-dokploy-as-a-second-host.md)) |
| Next.js + Postgres | Other frameworks or databases |
| Generated config + written runbook | Automated data copy or DNS cutover |
| Technical compliance report | GDPR certification |
| `deploy` via Coolify API (Compose app, secrets, TLS domain) | Server provisioning or French hoster connectors |

Coolify is the only deployment **target** implementation; code must depend on
a `Target` abstraction (`validate`, `deploy`, `status`) so Dokploy can be added
later without rewriting commands.

### Stack

| Layer | Choice |
| --- | --- |
| Language | TypeScript (ES modules) |
| Runtime | **Node.js ≥ 24** (see `package.json` `engines`) |
| Package manager | pnpm |
| Distribution | **npm / `npx` only** — no standalone binary for MVP |
| CLI framework | **Commander** for command tree, flags, and `--json` |
| Interactive UX | **@clack/prompts** only when a command needs prompts; default non-interactive with flags |
| Test runner | Vitest |
| Lint / format | Biome |
| Build | `tsc` → `dist/` (published `files`) |
| License | Apache-2.0 |

### Pipeline architecture

User repository is the input. The CLI is a pure pipeline with a single manifest
pivot:

```text
user repo
    │
    ▼
detectors ──► epsylon.yaml (repo root) ──► generators ──► .epsylon/*
                │                              │
                └──────── rules (check) ◄──────┘
                            │
                     report (+ optional deploy)
                            │
                            ▼
                     CoolifyTarget (API)
```

- **Detectors** — One module per concern (framework, database, env vars, Vercel
  specifics). Read files; emit manifest fragments. **No Railpack/Nixpacks** in MVP:
  custom, deterministic detection for Next.js, Postgres, and Vercel signals only.
- **Generators** — Pure functions `manifest → files`. Tested with Vitest snapshots.
- **Rules** — Bundled YAML rule definitions (`rules/*.yaml` in the package) plus
  TypeScript evaluators. See ADR-0001 consequences.
- **Commands** — Thin orchestration in `commands/` calling the layers above.
- **Targets** — `targets/coolify/` implements `Target` using Coolify API v4:
  create or link a **Docker Compose** application, set environment secrets, and
  attach a public domain with TLS. No server provisioning.

### Repository layout (`src/`)

Code is organized **by layer**, not by command:

```text
src/
  cli.ts                 # entry
  program.ts             # Commander setup
  commands/              # init, plan, check, deploy handlers
  detectors/             # stack + Vercel detection
  manifest/              # Zod schema, parse, merge, write epsylon.yaml
  generators/            # Dockerfile, compose, MIGRATION.md
  rules/                 # loaders + evaluators (YAML in package root rules/)
  targets/
    target.ts            # Target interface
    coolify/             # Coolify client + CoolifyTarget
  output/                # human + JSON formatters, shared envelope
```

Bundled compliance rule files live at **`rules/*.yaml`** at package root (shipped
in the npm tarball via `package.json` `files`: `dist` and `rules` — see
[ADR-0006](./0006-deploy-packaging-and-governance.md)).

### Generated artefacts in the user repo

| Path | Role |
| --- | --- |
| `epsylon.yaml` | Manifest pivot at **repository root**; written by `init`, editable by user; read by `plan`, `check`, `deploy` |
| `.epsylon/` | **Default output directory** for `plan`: `Dockerfile`, `docker-compose.yml`, `MIGRATION.md`, and other generated files |

Users may add `.epsylon/` to `.gitignore` or commit it; the ADR does not mandate
versioning of generated files. Overrides via a future `--out` flag are reserved
but not required for MVP.

### Implementation order

1. Manifest schema and example fixtures (ADR-0002).
2. `init` (detectors → `epsylon.yaml`).
3. `plan` (generators → `.epsylon/`).
4. `check` (bundled rules + report).
5. Coolify API validation spike, then `deploy` (Compose app + secrets + domain).

### Documentation language

**Canonical docs are English** (`docs/adr/`, README, code comments). User-facing
guides may be bilingual later; internal French design docs are migrated
progressively and must align with ADRs.

## Consequences

**Positive**

- Clear module boundaries and testability (pure generators, snapshot tests).
- Deterministic `init` without coupling to Railpack beta behaviour.
- `Target` isolates Coolify API churn.
- `.epsylon/` keeps generated noise out of the repo root except the manifest.

**Negative / risks**

- Custom Next.js/Vercel detection must be maintained as frameworks evolve.
- Commander plus optional Clack is two UX libraries; keep Clack out of non-interactive paths.
- Coolify API surface must be verified before `deploy`; ADR assumes Compose-based
  apps are supported in v4.
- Node 24-only limits audience until we explicitly widen `engines`.

**Follow-ups**

- Implement bundled `rules/*.yaml` per [ADR-0006](./0006-deploy-packaging-and-governance.md).
- NPM package name availability (`epsylon`) remains a release checklist item.