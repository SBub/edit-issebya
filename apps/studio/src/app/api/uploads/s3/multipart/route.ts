import { answer, badRequest, jsonBody, uploadDeps, uploadPrefix } from "@/lib/upload-routes";
import { createUpload } from "@/lib/upload-server";

export const dynamic = "force-dynamic";

// Creates the reel and its multipart upload. Body (Uppy's Companion protocol):
// `{ filename, type, metadata: { bytes, cleanOnly } }`.
export async function POST(request: Request) {
  const body = await jsonBody(request);
  if (!body) return badRequest();
  const metadata = (typeof body.metadata === "object" && body.metadata) || {};
  const bytes = Number((metadata as Record<string, unknown>).bytes);
  // Uppy sends metadata as strings; the flag is on only for true.
  const flag = (metadata as Record<string, unknown>).cleanOnly;
  const result = await createUpload(
    { ...(await uploadDeps()), prefix: uploadPrefix() },
    {
      name: body.filename,
      type: body.type,
      bytes,
      cleanOnly: flag === true || flag === "true",
    },
  );
  return answer(result, ({ key, uploadId }) => ({ key, uploadId }));
}
