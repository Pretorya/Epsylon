import { put } from "@vercel/blob";

export async function POST(request: Request): Promise<Response> {
  const configured = process.env.BLOB_READ_WRITE_TOKEN !== undefined;
  if (!configured) {
    return new Response("blob storage is not configured", { status: 500 });
  }
  const blob = await put("uploads/file.txt", await request.text(), { access: "public" });
  return Response.json({ url: blob.url });
}
