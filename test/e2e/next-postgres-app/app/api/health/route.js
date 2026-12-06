import pg from "pg";

export const dynamic = "force-dynamic";

/** Answers "ok" only when the app reaches the Compose Postgres service. */
export async function GET() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return new Response("ok\n");
  } catch (error) {
    const message = error instanceof Error ? error.message : "database error";
    return new Response(`database unreachable: ${message}\n`, { status: 503 });
  } finally {
    await client.end().catch(() => {});
  }
}
