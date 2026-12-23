import { manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { POSTGRES_DB, POSTGRES_USER } from "./docker.js";

/**
 * Parts of `MIGRATION.md` that only exist on Dokploy (ADR-0012). Its REST API has no import and no
 * restore, so these steps run `pg_restore` in the database container over SSH. Screen names are
 * those of Dokploy v0.31.12.
 */

const RESTORE = `pg_restore -U ${POSTGRES_USER} -d ${POSTGRES_DB} --clean --if-exists --no-owner --no-privileges`;

/** Sets `DB_HOST` and `SERVER`, which every command below uses. */
export function dokployDatabaseVariables(): string[] {
  return [
    "# Internal Host, on the page of the database in Dokploy (Internal Credentials).",
    "DB_HOST=<internal host>",
    "# The machine Dokploy runs on.",
    "SERVER=root@<server>",
  ];
}

/** Runs `command` in the database container, reading stdin. `$DB_HOST` names the container. */
export function inDokployDatabase(command: string): string {
  return `ssh "$SERVER" "docker exec -i \\$(docker ps -q -f name=$DB_HOST) ${command}"`;
}

/** "Import into the database" of "Copy the data". */
export function dokployImportSteps(manifest: ManifestV1): string[] {
  const { databaseId, fields } = manifestHost(manifest);
  const intro =
    databaseId === null
      ? `Deploy once first: \`epsylon deploy\` creates the database and saves \`${fields.database}\`. `
      : "";
  return [
    `${intro}Dokploy has no import through its API, so this step needs SSH access to its server. The dump goes through the connection and is not stored there:`,
    "",
    "```bash",
    ...dokployDatabaseVariables(),
    `${inDokployDatabase(RESTORE)} < epsylon.dump`,
    "```",
    "",
    "`pg_restore` prints nothing when it succeeds. It replaces the tables that are already there.",
  ];
}

/** "Restore a backup". */
export function dokployRestoreSection(manifest: ManifestV1): string {
  const backup = manifest.target.dokploy?.backup;
  const schedule =
    backup === undefined
      ? `No backup is configured. Add a \`target.dokploy.backup\` block to \`epsylon.yaml\` and \`epsylon deploy\` keeps a Dokploy backup schedule that dumps the database to an S3 destination in the EU:

\`\`\`yaml
target:
  dokploy:
    backup:
      destinationId: "<id of a Dokploy S3 destination>"
      schedule: "0 3 * * *"
      keepLast: 30
compliance:
  backup:
    destinationRegion: FR
\`\`\`

Create the destination in Dokploy first (S3 Destinations); [docs/deploy-dokploy.md](https://github.com/Pretorya/Epsylon/blob/main/docs/deploy-dokploy.md#backups) says how to find its id. Epsylon never sees its keys.`
      : `\`epsylon deploy\` keeps a Dokploy backup schedule (\`${backup.schedule}\`) that dumps the database to the S3 destination \`${backup.destinationId}\` and keeps the last ${backup.keepLast} dumps. \`epsylon status\` shows the last run.`;
  return `## Restore a backup

${schedule}

Restoring replaces the current data. Either:

- in Dokploy, open the database, then Backups, then Restore Backup, and choose the destination and the file, under \`epsylon/<internal host>/\`. A long file name can push the Restore button out of the window: scroll the window to the right; or
- by hand, with the dump downloaded from the bucket (\`epsylon/<internal host>/…sql.gz\`) and SSH access to the server:

\`\`\`bash
${dokployDatabaseVariables().join("\n")}
gunzip -c <dump>.sql.gz | ${inDokployDatabase(RESTORE)}
\`\`\`

The file is a gzipped \`pg_dump\` archive in spite of its name: \`psql\` cannot read it.

`;
}

/** Notes added to "Environment variables". */
export const DOKPLOY_ENVIRONMENT_NOTES: readonly string[] = [
  "Dokploy writes these values to `.epsylon/.env` in its clone before the build. Add `.epsylon/.env` to the project's `.dockerignore`, so that `COPY . .` leaves it out of the build layers; the final image does not contain it.",
  "",
  "`deploy` refuses a value that contains `${`: Docker Compose would replace it.",
];
