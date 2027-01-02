# Automatic build replay

The fourth independent pass produced **1 image out of 10** with
`epsylon build --auto`. Stripe Starter also builds in the
[assisted pass](assisted-0.9.1.md). Count it separately in each mode.
The [original matrix](public-apps-0.9.md) stays frozen. This pass made
no HTTP requests to running images and ran no PostgreSQL checks.

## Results

All ten initializations matched the [#292 digests](assisted-0.9.1.json).
Three temporary copies received standalone edits. No application reached
the configuration step with standalone already enabled. Seven refusals
occurred before Docker. The [per-pin report](automatic-0.9.1.json) records
the CLI revision, image ID, temporary actions, integrity and cleanup.

| Application | Temporary edit | Result |
| --- | --- | --- |
| Stripe Starter | Updated next.config.ts | Built, inspected and removed the local image |
| SaaS Starter | Updated next.config.ts | Page data collection required POSTGRES_URL |
| Chatbot | None | Plan refused a conditional migration |
| ixartz | None | Plan refused a direct migration |
| Spliit | None | Plan refused an install migration |
| Prisma Demo | Updated next.config.ts | SWC download failed on the restricted network |
| Umami | None | Plan refused the conditional database check |
| BoxyHQ | None | Plan refused the direct schema push |
| Rallly | None | Automatic configuration refused in apps/web |
| Taxonomy | None | Automatic configuration refused |

## Reproduce

Use a disposable Linux Docker host with no production access. Build the
CLI from the reported revision with Node 24 and use the benchmark scripts
from this change. Keep raw logs private. Only publish the scored report
after the launcher exits successfully.

```sh
pnpm build
out=$(mktemp -d)/automatic
bash scripts/benchmark/run.sh --allow-public-builds "$out" --automatic &&
  node scripts/benchmark/automatic.mjs "$out" "$(git rev-parse HEAD)"
```

Append an owner/repository to the launcher for a single diagnostic run.
The scorer requires all ten pins. The launcher extracts fresh archives,
starts with Stripe Starter, and supplies the shared synthetic defaults.
It adds no approvals, configured values, artifact downloads or smoke flags.
The Docker wrapper selects the internal builder, base mirror and restricted
proxy used for package installation. It captures the actual temporary
Dockerfile before the CLI removes its workspace. The separate `check`
runs on the original project after the build and does not determine the score.

A counted image requires a successful CLI build, an inspected image ID,
the expected migration command where applicable, no logged migration skip,
unchanged source, complete workspace cleanup and removal of the local tag.
The risk categories come from the pin list. Each flagged pin must return
`PLAN_INVALID` before invoking Docker. A migration command in a Dockerfile
does not establish that the database has been migrated.
