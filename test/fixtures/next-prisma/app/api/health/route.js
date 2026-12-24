import { PrismaClient } from "@prisma/client";

export const dynamic = "force-dynamic";

export async function GET() {
  const prisma = new PrismaClient();
  try {
    const [row] = await prisma.$queryRaw`SELECT 1 AS result`;
    return new Response(row.result === 1 ? "ok\n" : "unexpected result\n");
  } finally {
    await prisma.$disconnect();
  }
}
