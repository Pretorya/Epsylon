import { connect } from "@example/database";
import { message } from "@example/shared";

export const dynamic = "force-dynamic";

export async function GET() {
  const client = connect(process.env.DATABASE_URL);
  try {
    await client.$queryRaw`SELECT 1`;
    return new Response(message);
  } finally {
    await client.$disconnect();
  }
}
