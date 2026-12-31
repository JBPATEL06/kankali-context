import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import { getUser } from "@/lib/users";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken, createResumableUploadSession, safePath } from "@/lib/drive-fs";
import { MAX_RESUMABLE_BYTES, inferMimeType, validateMimeType } from "@/lib/media-utils";

export const maxDuration = 20;

export async function POST(req: Request) {
  const session = await getServerSession(authOptions);
  const uid = (session?.user as { uid?: string } | undefined)?.uid;
  if (!uid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const user = await getUser(uid);
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }
  if (!user.googleRefreshTokenEnc) {
    return NextResponse.json({ error: "Google Drive is not linked." }, { status: 400 });
  }

  try {
    const body = (await req.json()) as {
      path?: string;
      mimeType?: string;
      sizeBytes?: number;
    };

    if (!body.path || typeof body.path !== "string") {
      return NextResponse.json({ error: "Path is required." }, { status: 400 });
    }
    if (body.sizeBytes != null && (body.sizeBytes <= 0 || body.sizeBytes > MAX_RESUMABLE_BYTES)) {
      return NextResponse.json(
        { error: `File size must be between 1 byte and ${MAX_RESUMABLE_BYTES / (1024 * 1024)} MB.` },
        { status: 413 }
      );
    }

    const mimeCheck = validateMimeType(inferMimeType(body.path, body.mimeType));
    if (!mimeCheck.ok) {
      return NextResponse.json({ error: mimeCheck.error }, { status: 415 });
    }

    const accessToken = await refreshGoogleToken(decrypt(user.googleRefreshTokenEnc));
    const origin = req.headers.get("origin") || undefined;
    const result = await createResumableUploadSession(
      accessToken,
      safePath(body.path),
      mimeCheck.mime,
      body.sizeBytes,
      origin,
      15_000
    );

    return NextResponse.json({
      success: true,
      uploadUrl: result.uploadUrl,
      path: result.path,
      method: result.method,
      mimeType: mimeCheck.mime,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /timed out/i.test(msg) ? 504 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
