# Umami build inputs (#314)

The [pinned Umami checkout](https://github.com/umami-software/umami/tree/71b7be542490e6b7b342e4cf6873af592fbc1833)
offers two independent approvals in `epsylon fix --build-inputs`. Neither
approval runs application code or contacts a database.

| Input | Evidence | Review |
| --- | --- | --- |
| DATABASE_URL | `scripts/check-env.js` checks presence by default unless SKIP_DB_CHECK or DATABASE_TYPE is set. | Use only a synthetic URL on an isolated benchmark builder. The check establishes neither connectivity nor migration success. |
| SKIP_BUILD_GEO | `scripts/build-geo.js` exits successfully before both GeoLite downloads when the flag is nonempty. | Optional. Choose it only if the image can omit the City and ASN databases. Even a nonempty string spelling false takes the skip branch. |

The [detector](../../src/detectors/umami-inputs.ts) checks the selected
PostgreSQL application at the workspace root, the serial package command
before or after the migration split, the named script commands and the
SHA-256 hashes of both scripts after CRLF normalization. It checks the
source observations as well. A second consumer of the GeoLite flag makes
the optional exception ambiguous. The [MIT-licensed fixtures](../../test/fixtures/umami-inputs)
are read as data in offline tests. Changes to these files require review.

## Reproduce

Use a fresh disposable checkout at the pinned revision. Review the
migration job in #313 separately. In the application directory, inspect
the list and the first proposed diff.

```sh
epsylon init
epsylon fix --build-inputs
epsylon fix --build-input DATABASE_URL
```

If approved, apply the returned ID. Review the next diff against the
updated manifest. Substitute the newly returned ID for the last command.

```sh
epsylon fix --build-input DATABASE_URL --apply DATABASE_PREVIEW_ID
epsylon fix --build-input SKIP_BUILD_GEO
epsylon fix --build-input SKIP_BUILD_GEO --apply GEO_PREVIEW_ID
epsylon fix --build-inputs
epsylon plan
```

On the pin, the first edit inserts `build: true` on the existing private
database declaration. The second adds an optional private declaration with
build access. Each approval requires a secret mount at build time. The
existing runtime settings remain intact and the new flag also becomes
available at runtime. APP_SECRET stays at runtime. SKIP_DB_CHECK and
SKIP_DB_MIGRATION receive no preview.

The initial plan still refused the migration hook after both approvals.
A separate diagnostic copy with the `check:db` invocation removed from
the build produced both required BuildKit mounts and no further proposals.
An ID issued before the other edit failed. This checks input handling
only. Never remove a database check without reviewing an equivalent job.
The image and PostgreSQL replay belongs to #315.

**Keep the database approval confined to the disposable copy.** A BuildKit
mount is available to all code running in the build step. The local
`epsylon build` guard still rejects database inputs. The isolated benchmark
uses its own Docker runner with synthetic inputs. Never supply a production
URL. Discard the benchmark copy before deployment.
