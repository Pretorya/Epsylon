# Epsylon

CLI that migrates a Vercel-hosted Next.js + Postgres app to a self-hosted Coolify in the EU.
TypeScript ES modules, Node.js >= 24, pnpm, Commander, Zod, Vitest, Biome. Published on npm as
`epsylon`; the repository is public.

## Commands

```bash
pnpm dev <command>        # run the CLI from source, e.g. pnpm dev plan --json
pnpm vitest run test/plan.test.ts   # one test file
pnpm format               # Biome, writes fixes
pnpm lint && pnpm typecheck && pnpm test && pnpm build   # run before calling work done
pnpm schema:export        # after any change to src/manifest/schema.ts
```

Files in `test/generators/snapshots/` are plain files compared with `readFileSync`: `vitest -u` does not
update them. Edit them by hand when a change to generated output is intended.

`pnpm test:coverage` enforces a floor: raise it, never lower it. `pnpm test:compose` needs Docker.
`pnpm test:coolify` creates and deletes resources on a real Coolify: run it only when asked.

## Architecture

```text
user repo -> detectors -> epsylon.yaml -> generators -> .epsylon/*
                               |-> rules (check) -> report
                               `-> targets/coolify (deploy, status)
```

| Path                   | Role                                                                       |
| ---------------------- | -------------------------------------------------------------------------- |
| `src/commands/`        | Thin orchestration and output, one file per command                        |
| `src/detectors/`       | Read the user's repo, return manifest fragments                            |
| `src/manifest/`        | Zod schema, read/write of `epsylon.yaml`, `init --update` merge            |
| `src/generators/`      | Pure functions, manifest to files (Dockerfile, Compose, `MIGRATION.md`)    |
| `src/rules/`, `rules/` | Evaluators in TypeScript; rule definitions in YAML, shipped in the package |
| `src/targets/`         | `target.ts`: interface; `create.ts` picks a host; `coolify/`, `dokploy/`   |
| `src/output/`          | Human output and the JSON envelope                                         |
| `test/fixtures/`       | Sample user repos ignored by Biome and `tsc`. Compose builds `next-prisma` |

## Decisions

`docs/adr/` is canonical and wins over the older French notes (`docs/cadrage-mvp.md`,
`docs/cheminement-et-choix.md`). Read the matching ADR before changing an area:

| Area                                          | ADR              |
| --------------------------------------------- | ---------------- |
| Layers, stack, scope                          | 0001             |
| Manifest, `init`, `init --update`             | 0002, 0004, 0010 |
| `--json` output and exit codes                | 0003             |
| `check`, rules, `--strict`                    | 0005, 0006, 0008 |
| `deploy`, credentials, private git, packaging | 0006, 0007       |
| Vercel crons                                  | 0009             |
| Postgres and backups                          | 0011             |
| Dokploy as a host                             | 0012             |
| Database migrations and build secrets         | 0013             |

Observed Coolify API behaviour is in `docs/spikes/`; check there before assuming an endpoint works.
A new architecture decision needs a new ADR.

## Rules

- With `--json`, stdout is one envelope written by `writeJsonEnvelope()` and nothing else. Adding
  an optional `data` field is fine; changing or removing one is a breaking change.
- Commands write through `ProgramIO`, never directly to `process.stdout` or `console`.
- A host's API calls and formats stay in its own `src/targets/<host>/`; what commands need from a host goes
  through the `Target` interface. Outside `src/targets/`, get a target from `createTarget()` and read
  `target.*` with `manifestHost()`.
- Except `deploy.integration.test.ts`, tests never reach the network: pass a
  fake `fetch` through the command's dependencies.
- Never print, log or write a secret's value: names only.
- `deploy` changes or deletes only the Coolify resources Epsylon manages.
- `check` reports technical gaps. Never write that it certifies GDPR compliance.
- Code, comments, commits and docs are in English. `README.md`, `docs/deploy.md` and
  `docs/deploy-dokploy.md` have French versions (`*.fr.md`): update both together.

## Git

Full workflow in [CONTRIBUTING.md](CONTRIBUTING.md).

- One `<type>/<topic>` branch per piece of work, created from an up-to-date `dev`, documentation
  included. Pull requests target `dev`, then `dev` -> `main`.
- Never commit or push directly to `main`.
- Conventional Commits, such as `feat(status): ...` or `fix(deploy): ...`. Put `Closes #123` in the
  pull request or a commit; the issue closes on the merge into `dev`.
