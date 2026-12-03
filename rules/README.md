# Bundled compliance rules

YAML rule definitions shipped in the npm package (see `package.json` `files`).

| File            | Purpose                                                   |
| --------------- | --------------------------------------------------------- |
| `*.yaml` (root) | Rule metadata and evaluator keys (ADR-0005)               |
| `catalog/`      | Lists for static checks (e.g. third-party SaaS, ADR-0006) |

Implement evaluators in `src/rules/`; rule IDs must match [ADR-0006](../docs/adr/0006-deploy-packaging-and-governance.md).
