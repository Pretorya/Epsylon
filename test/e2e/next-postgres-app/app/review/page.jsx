import { connection } from "next/server";
import pg from "pg";

export default async function Review() {
  await connection();
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query("SELECT count(*) AS total FROM reviewed_items");
    return <main>{`reviewed items=${result.rows[0].total}`}</main>;
  } finally {
    await client.end();
  }
}
