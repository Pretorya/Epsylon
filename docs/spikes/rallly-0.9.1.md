# Public build inputs in a workspace (#297)

At [the pinned revision](https://github.com/lukevella/rallly/tree/969fc6ecdbf21f27697ca29260a8a8f0ebbfd07f)
run `epsylon doctor --cwd apps/web --env-file ../public.env --json`.
For each pass use a fresh file containing only the two public inputs from
`inputs()` in `scripts/benchmark/configure.mjs`. On the unmodified checkout
the new diagnostic returned these results.

| Name | Schema in apps/web | Shared URL default | Configured |
| --- | --- | --- | --- |
| NEXT_PUBLIC_COOKIE_DOMAIN | src/env.ts:281 | invalid | matches bare domain syntax |
| NEXT_PUBLIC_SELF_HOSTED | src/env.ts:254 | invalid | matches boolean string syntax |

Both schema fields are optional. The switch controls standalone output in
`next.config.ts`. Check the intended deployment mode explicitly. A format
match cannot select the mode or confirm domain registrability.

## Configured replay

Built the CLI from `0b4d6d7` and ran the existing isolated harness with
`bash scripts/benchmark/run.sh --allow-public-builds NEW_OUTPUT_DIRECTORY --postgres lukevella/rallly`.
See [sanitized evidence](rallly-0.9.1.json). Only the configured pass
enables self-hosting, supplies the bare domain and sets
`outputFileTracingRoot` to the workspace root. Keep those changes outside
the [assisted score](assisted-0.9.1.md).

The web and migration images built with workspace tracing configured.
The offline probe still failed with HTTP 500 and Prisma P1001. On the
isolated PostgreSQL network the separate migration job completed 186 of
186 migrations. Both `/` and `/login` returned HTTP 200 and the
`instance_licenses` check passed. The independent `epsylon check` exited 1
on `third-party-data-eu`. The harness verified cleanup and no image tags
remained for this run.
