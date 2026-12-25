# Bundled compliance rules

YAML rule definitions shipped in the npm package (see `package.json` `files`).

| File            | Purpose                                                   |
| --------------- | --------------------------------------------------------- |
| `*.yaml` (root) | Rule metadata and evaluator keys (ADR-0005)               |
| `catalog/`      | Lists for static checks (e.g. third-party SaaS, ADR-0006) |

Implement evaluators in `src/rules/`; rule IDs must match [ADR-0006](../docs/adr/0006-deploy-packaging-and-governance.md).

## Adding a third-party service

`third-party-data-eu` compares exact package names in the root `package.json`
under `dependencies` and `devDependencies`. It cannot see transitive dependencies,
script tags, direct HTTP calls or SDK configuration. A match prompts a review.
The check cannot determine whether the SDK sends data or where it goes.

1. Look up the service's regional options in its official documentation.
   Check whether the region covers storage, processing, delivery or only some
   of those operations. Note any limitations, such as plan or endpoint restrictions.
2. Edit [the catalogue](catalog/third-party-saas.yaml). Add packages for an
   existing service to its `aliases` list so all matches share one finding.
   For a new service, add one entry under `packages` using this example as a template.

   ```yaml
   - service: Example Analytics
     name: "@example/browser"
     aliases: ["@example/node"]
     category: analytics
     defaultSeverity: warning
     guidance: EU hosting is available. Verify the workspace region and SDK endpoint.
     source: https://example.org/docs/regions
     checkedAt: "2026-12-25"
   ```

3. Use a unique service name and exact npm names. Omit `aliases` for one
   package. Wildcards and duplicate names are rejected. Give an actionable
   check in `guidance`, link the provider's page over HTTPS and record the
   actual review date in `YYYY-MM-DD` format. Update both the guidance and
   date when rechecking an entry. Keep statements about legal compliance out
   of the catalogue.
4. Test a direct match and an alias in `test/rules/static.test.ts`. Run
   `pnpm exec vitest run test/rules/catalog.test.ts test/rules/static.test.ts test/check.test.ts`.
   Check that the service appears once and a similar unlisted name does not match.

The rule has severity `warning`. A failed warning makes `check` exit 1 even
without `--strict`. Document new matches in the changelog so CI users can
review the impact. The existing object storage region check runs independently.
