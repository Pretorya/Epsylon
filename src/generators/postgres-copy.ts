import { DIRECT_URL_NAMES } from "../manifest/environment.js";
import { manifestHost } from "../manifest/host.js";
import { postgresImage, postgresMajor } from "../manifest/postgres.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { databaseName } from "../targets/postgres.js";
import { POSTGRES_DB, POSTGRES_USER } from "./docker.js";
import { dokployImportSteps, inDokployDatabase } from "./dokploy-runbook.js";

/** One line per table, `schema.table count`, exact (not the `pg_stat` estimate). */
const COUNT_ROWS_SQL =
  "SELECT table_schema || '.' || table_name || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1";

/** Asks for the URL without echoing it, so it stays out of the terminal and the shell history. */
const PROMPT_URL =
  "read -rsp 'Source database URL (direct connection): ' SOURCE_DATABASE_URL && echo && export SOURCE_DATABASE_URL";

/** The standalone database `deploy` creates (ADR-0011, `targets/postgres.ts`). */
const TARGET_USER = POSTGRES_USER;
const TARGET_DB = POSTGRES_DB;

interface CopySource {
  /** Who probably hosts the database today, from the manifest. */
  label: string;
  /** How to set `SOURCE_DATABASE_URL`, or `null` when libpq `PG*` variables are used. */
  exportLine: string | null;
  note: string | null;
}

/**
 * "Copy the data" section of `MIGRATION.md` (#115, ADR-0011). The copy stays manual: the commands
 * read connection strings and the token from variables and never contain a value.
 */
export function postgresCopySection(manifest: ManifestV1): string {
  if (!manifest.database.postgres.detected) {
    if (manifest.database.postgres.hints.envVarNames.length > 0) {
      return "Managed Postgres is disabled. Check the application's database settings and arrange any data transfer separately.\n";
    }
    return "No Postgres database was detected, so there is no data to copy.\n";
  }
  const major = postgresMajor(manifest);
  const source = copySource(manifest);
  const host = manifestHost(manifest);
  // libpq PG* variables need no URL argument.
  const conn = source.exportLine === null ? "" : '"$SOURCE_DATABASE_URL" ';
  const lines: string[] = [
    `Source: ${source.label}. The target is the standalone ${host.label} Postgres that \`epsylon deploy\` creates (\`${databaseName(manifest)}\`, Postgres ${major}, user \`${TARGET_USER}\`, database \`${TARGET_DB}\`), which is not published outside the ${host.label} server. Epsylon does not copy data; run these steps yourself.`,
    "",
    "### Before the copy",
    "",
    "- **Freeze writes.** Put the app in maintenance or read-only mode on Vercel, or rows written after the dump are lost.",
    `- **Versions.** Check the source with \`psql ${conn}-c 'SHOW server_version'\` before the first deploy. If it is newer than Postgres ${major}, set \`database.postgres.major\` to match the source, then run \`epsylon plan\` again. Use \`pg_dump\` and \`pg_restore\` from the target major. Epsylon never upgrades an existing database.`,
    `- **Extensions.** List them with \`psql ${conn}-c 'SELECT extname FROM pg_extension'\`. The official \`${postgresImage(major)}\` image does not include pgvector or PostGIS. Epsylon cannot select a custom image. Resolve these dependencies before importing.`,
    "- **Direct connection.** Use the non-pooled URL: `pg_dump` does not work through a transaction pooler (Neon `-pooler` hosts, Supabase port `6543`).",
  ];
  if (source.note !== null) {
    lines.push(`- ${source.note}`);
  }
  lines.push(
    "",
    "### 1. Dump the source",
    "",
    "From a machine that can reach the source database:",
    "",
    "```bash",
  );
  if (source.exportLine !== null) {
    lines.push(source.exportLine);
  }
  lines.push(
    `pg_dump --format=custom --no-owner --no-privileges ${source.exportLine === null ? "" : '--dbname="$SOURCE_DATABASE_URL" '}--file=epsylon.dump`,
    "```",
    "",
    `### 2. Import into the ${host.label} database`,
    "",
    ...(host.id === "dokploy" ? dokployImportSteps(manifest) : importSteps(manifest)),
    "",
    "### 3. Check the row counts",
    "",
    "The same query counts the rows of every table. On your machine, against the source:",
    "",
    "```bash",
    `COUNT_ROWS="${COUNT_ROWS_SQL}"`,
    `psql ${conn}-At -c "$COUNT_ROWS" > source-counts.txt`,
    "```",
    "",
    ...(host.id === "dokploy" ? dokployCountSteps() : coolifyCountSteps(manifest)),
    "",
    "Delete your local `epsylon.dump` once the counts match: it holds all the data.",
  );
  return `${lines.join("\n")}\n`;
}

/** The counts of the target, then the comparison. */
function coolifyCountSteps(manifest: ManifestV1): string[] {
  return [
    `Against the target, in the Terminal of the database in Coolify (container \`${databaseUuidOr(manifest)}\`):`,
    "",
    "```bash",
    `psql -U ${TARGET_USER} -d ${TARGET_DB} -At -c "${COUNT_ROWS_SQL}"`,
    "```",
    "",
    "Paste the output into `target-counts.txt` and compare: `diff source-counts.txt target-counts.txt` prints nothing when every table matches.",
  ];
}

/** The same, over SSH: the query goes through stdin, so no shell on the way has to quote it. */
function dokployCountSteps(): string[] {
  return [
    "Against the target, with `DB_HOST` and `SERVER` from step 2:",
    "",
    "```bash",
    `printf '%s' "$COUNT_ROWS" | ${inDokployDatabase(`psql -U ${TARGET_USER} -d ${TARGET_DB} -At`)} > target-counts.txt`,
    "diff source-counts.txt target-counts.txt",
    "```",
    "",
    "`diff` prints nothing when every table matches.",
  ];
}

/**
 * Import steps shared with "Move Postgres out of the Compose file": the Coolify UI, or the API
 * with `COOLIFY_URL` and `COOLIFY_TOKEN` (an import needs the deploy ability).
 */
export function importSteps(
  manifest: ManifestV1,
  options: { afterDeploy?: boolean } = {},
  dump = "epsylon.dump",
): string[] {
  const uuid = databaseUuidOr(manifest);
  const intro =
    options.afterDeploy === true
      ? "Either:"
      : "Deploy once first: `epsylon deploy` creates the database and saves `target.coolify.databaseUuid`. Then either:";
  return [
    intro,
    "",
    `- in Coolify, open the database \`${databaseName(manifest)}\`, then Import backup, and upload \`${dump}\` (large files upload in chunks there); or`,
    "- through the API, with `COOLIFY_URL` and a `COOLIFY_TOKEN` that has the deploy ability:",
    "",
    "```bash",
    `DB_UUID=${uuid}`,
    `UPLOAD_ID=$(node -e 'console.log(crypto.randomUUID())')`,
    `curl -fsS -H "Authorization: Bearer $COOLIFY_TOKEN" -F "upload_id=$UPLOAD_ID" -F "file=@${dump}" "$COOLIFY_URL/api/v1/databases/$DB_UUID/imports/uploads"`,
    `curl -fsS -H "Authorization: Bearer $COOLIFY_TOKEN" -H "Content-Type: application/json" -d "{\\"source\\":\\"upload\\",\\"upload_id\\":\\"$UPLOAD_ID\\",\\"replace_existing\\":true}" "$COOLIFY_URL/api/v1/databases/$DB_UUID/imports"`,
    "```",
    "",
    "The second call answers with a `status_url`; `GET` it until `status` is `finished` with `exit_code` 0.",
  ];
}

/** The saved database id, or a placeholder naming its field in `epsylon.yaml`. */
export function databaseUuidOr(manifest: ManifestV1): string {
  const host = manifestHost(manifest);
  return host.databaseId ?? `<${host.fields.database}>`;
}

function copySource(manifest: ManifestV1): CopySource {
  const names = new Set(manifest.database.postgres.hints.envVarNames);
  const directUrl = [...DIRECT_URL_NAMES].find((name) => names.has(name));
  if (directUrl) {
    return { label: `the database in \`${directUrl}\``, exportLine: PROMPT_URL, note: null };
  }
  const vercelPostgres =
    manifest.vercel.vendorServices.some((service) => service.package === "@vercel/postgres") ||
    [...names].some((name) => name.startsWith("POSTGRES_"));
  if (vercelPostgres) {
    const direct = names.has("POSTGRES_URL_NON_POOLING")
      ? "POSTGRES_URL_NON_POOLING"
      : names.has("POSTGRES_URL")
        ? "POSTGRES_URL"
        : "POSTGRES_URL_NON_POOLING";
    return {
      label: "Vercel Postgres or a Vercel storage integration (Neon), from the `POSTGRES_*` names",
      exportLine: `vercel env pull .env.source --environment=production && set -a && . ./.env.source && set +a\nexport SOURCE_DATABASE_URL="\${${direct}}"`,
      note: "`POSTGRES_URL_NON_POOLING` is the direct URL Vercel sets; `POSTGRES_URL` goes through the pooler. Delete `.env.source` afterwards.",
    };
  }
  if (names.has("DATABASE_URL")) {
    return {
      label: "the database in `DATABASE_URL`",
      exportLine: PROMPT_URL,
      note: null,
    };
  }
  if ([...names].some((name) => name.startsWith("PG"))) {
    return {
      label: "the database in the libpq `PG*` variables",
      exportLine: null,
      note: "With `PGHOST`, `PGUSER`, `PGPASSWORD` and `PGDATABASE` set to the current database, `pg_dump` and `psql` need no URL.",
    };
  }
  return {
    label: "a Postgres package was found but no connection variable",
    exportLine: PROMPT_URL,
    note: null,
  };
}
