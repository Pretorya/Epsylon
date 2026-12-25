import { message } from "@example/shared";
import pg from "pg";

export const dynamic = "force-dynamic";

export async function GET() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("SELECT 1");
    return new Response(message);
  } finally {
    await client.end();
  }
}
