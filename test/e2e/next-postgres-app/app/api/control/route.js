export const dynamic = "force-dynamic";

export function GET() {
  const value = process.env.CONTROL_SECRET;
  if (!value?.trim()) return new Response(null, { status: 503 });
  return new Response("ok");
}
