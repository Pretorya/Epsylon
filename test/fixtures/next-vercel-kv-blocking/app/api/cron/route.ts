export function GET() {
  const configured = process.env.KV_REST_API_TOKEN !== undefined;
  return Response.json({ configured });
}
