# MVP implementation — GitHub issues

Track implementation on GitHub under the **MVP implementation** milestone.

### Metadata (milestone + `area:*` labels)

The Cursor/GitHub **integration** token can open issues but **cannot** create labels or milestones (`403 Resource not accessible by integration`). Use the **repo owner** account:

```bash
gh auth login          # log in as Pretorya, not cursor[bot]
gh auth status
bash .github/scripts/create-mvp-github-metadata.sh
bash .github/scripts/assign-mvp-issue-labels.sh
```

If the script still fails, create resources in the UI (see script output) then run only `assign-mvp-issue-labels.sh`.

| Label | Color |
| --- | --- |
| `area:foundation` | `#1d76db` |
| `area:init` | `#0e8a16` |
| `area:plan` | `#fbca04` |
| `area:check` | `#d93f0b` |
| `area:deploy` | `#5319e7` |
| `type:spike` | `#c5def5` |

| # | GitHub | Title |
| --- | --- | --- |
| 01 | [#4](https://github.com/Pretorya/Epsylon/issues/4) | [MVP][foundation] src layout and JSON output envelope |
| 02 | [#6](https://github.com/Pretorya/Epsylon/issues/6) | [MVP][foundation] Manifest Zod schema v1 |
| 03 | [#5](https://github.com/Pretorya/Epsylon/issues/5) | [MVP][init] Golden fixtures |
| 04 | [#7](https://github.com/Pretorya/Epsylon/issues/7) | [MVP][init] Detectors: stack |
| 05 | [#8](https://github.com/Pretorya/Epsylon/issues/8) | [MVP][init] Detectors: Postgres and env |
| 06 | [#9](https://github.com/Pretorya/Epsylon/issues/9) | [MVP][init] Detectors: Vercel |
| 07 | [#10](https://github.com/Pretorya/Epsylon/issues/10) | [MVP][init] Command init |
| 08 | [#11](https://github.com/Pretorya/Epsylon/issues/11) | [MVP][plan] Generators Docker/compose |
| 09 | [#12](https://github.com/Pretorya/Epsylon/issues/12) | [MVP][plan] Command plan |
| 10 | [#13](https://github.com/Pretorya/Epsylon/issues/13) | [MVP][check] Rules loader |
| 11 | [#14](https://github.com/Pretorya/Epsylon/issues/14) | [MVP][check] Evaluators static |
| 12 | [#15](https://github.com/Pretorya/Epsylon/issues/15) | [MVP][check] Evaluators declared |
| 13 | [#16](https://github.com/Pretorya/Epsylon/issues/16) | [MVP][check] Command check |
| 14 | [#17](https://github.com/Pretorya/Epsylon/issues/17) | [MVP][deploy] Coolify spike |
| 15 | [#18](https://github.com/Pretorya/Epsylon/issues/18) | [MVP][deploy] Command deploy |

Close or ignore [#3](https://github.com/Pretorya/Epsylon/issues/3) (permission probe).

Canonical specs: [`docs/adr/README.md`](../adr/README.md).