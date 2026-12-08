import type { ManifestV1 } from "../manifest/schema.js";

/** One line per table, `schema.table count`, exact (not the `pg_stat` estimate). */
const COUNT_ROWS_SQL =
  "SELECT table_schema || '.' || table_name || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1";

/** Asks for the URL without echoing it, so it stays out of the terminal and the shell history. */
const PROMPT_URL =
  "read -rsp 'Source database URL (direct connection): ' SOURCE_DATABASE_URL && echo && export SOURCE_DATABASE_URL";

/** The Compose Postgres service written by `plan` (`docker.ts`). */
const TARGET_IMAGE_MAJOR = 16;
const TARGET_USER = "epsylon";
const TARGET_DB = "epsylon";

interface CopySource {
  /** Who probably hosts the database today, from the manifest. */
  label: string;
  /** How to set `SOURCE_DATABASE_URL`, or `null` when libpq `PG*` variables are used. */
  exportLine: string | null;
  note: string | null;
}

/**
 * "Copy the data" section of `MIGRATION.md` (#115). The copy stays manual: the commands read
 * connection strings from variables and never contain a value.
 */
export function postgresCopySection(manifest: ManifestV1): string {
  if (!manifest.database.postgres.detected) {
    return "No Postgres database was detected, so there is no data to copy.\n";
  }
  const source = copySource(manifest);
  const uuid = manifest.target.coolify.applicationUuid ?? "<application uuid>";
  const filter = `name=postgres-${uuid}`;
  // libpq PG* variables need no URL argument.
  const conn = source.exportLine === null ? "" : '"$SOURCE_DATABASE_URL" ';
  const lines: string[] = [
    `Source: ${source.label}. The target is the Compose \`postgres\` service (Postgres ${TARGET_IMAGE_MAJOR}, user \`${TARGET_USER}\`, database \`${TARGET_DB}\`), which is not published outside the Coolify server. Epsylon does not copy data; run these steps yourself.`,
    "",
    "### Before the copy",
    "",
    "- **Freeze writes.** Put the app in maintenance or read-only mode on Vercel, or rows written after the dump are lost.",
    `- **Versions.** \`pg_dump\` must be at least the source server's version, and \`pg_restore\` refuses a dump from a newer major than ${TARGET_IMAGE_MAJOR}. Check the source with \`psql ${conn}-c 'SHOW server_version'\`; if it is newer than ${TARGET_IMAGE_MAJOR}, change the \`postgres\` image in \`.epsylon/docker-compose.yml\` to that major before the first deploy.`,
    `- **Extensions.** List them with \`psql ${conn}-c 'SELECT extname FROM pg_extension'\`. \`postgres:${TARGET_IMAGE_MAJOR}-alpine\` has the contrib extensions, not \`pgvector\` or \`postgis\`: use an image that ships them.`,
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
    "### 2. Restore into the Coolify service",
    "",
    "Deploy once first so the `postgres` service exists and is healthy. Then copy the dump to the Coolify server and restore it inside the container:",
    "",
    "```bash",
    "scp epsylon.dump root@<coolify server>:/tmp/epsylon.dump",
    "ssh root@<coolify server>",
    `container=$(docker ps --filter '${filter}' --format '{{.Names}}' | head -n 1)`,
    'docker cp /tmp/epsylon.dump "$container":/tmp/epsylon.dump',
    `docker exec "$container" pg_restore --no-owner --no-privileges --clean --if-exists --exit-on-error -U ${TARGET_USER} -d ${TARGET_DB} /tmp/epsylon.dump`,
    'docker exec "$container" rm /tmp/epsylon.dump && rm /tmp/epsylon.dump',
    "```",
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
    "On the Coolify server, in the session of step 2, against the target:",
    "",
    "```bash",
    `COUNT_ROWS="${COUNT_ROWS_SQL}"`,
    `docker exec "$container" psql -U ${TARGET_USER} -d ${TARGET_DB} -At -c "$COUNT_ROWS" > /tmp/target-counts.txt`,
    "```",
    "",
    "Copy `/tmp/target-counts.txt` back and compare: `diff source-counts.txt target-counts.txt` prints nothing when every table matches.",
    "",
    "Delete your local `epsylon.dump` once the counts match: it holds all the data.",
  );
  return `${lines.join("\n")}\n`;
}

function copySource(manifest: ManifestV1): CopySource {
  const names = new Set(manifest.database.postgres.hints.envVarNames);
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
