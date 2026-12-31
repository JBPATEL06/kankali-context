import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import { getUser, resolveGithubConfig } from "@/lib/users";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken, writeBinaryFile as writeDriveBinary, safePath as safeDrivePath } from "@/lib/drive-fs";
import { writeBinaryFile as writeGitBinary, safePath as safeGitPath } from "@/lib/git-fs";
import {
  MAX_GIT_BINARY_BYTES,
  inferMimeType,
  isVideoMime,
  validateMimeType,
} from "@/lib/media-utils";

export const maxDuration = 30;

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

  try {
    const form = await req.formData();
    const file = form.get("file");
    const source = String(form.get("source") || "drive");
    const rawPath = String(form.get("path") || "");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Missing 'file' in form-data." }, { status: 400 });
    }
    if (!rawPath.trim()) {
      return NextResponse.json({ error: "Target 'path' is required." }, { status: 400 });
    }
    if (file.size === 0) {
      return NextResponse.json({ error: "Cannot upload an empty file (0 bytes)." }, { status: 400 });
    }
    if (file.size > MAX_GIT_BINARY_BYTES) {
      return NextResponse.json(
        {
          error: `File exceeds 4 MB serverless limit (${(file.size / (1024 * 1024)).toFixed(2)} MB). Use Drive Resumable Upload for larger files/videos.`,
        },
        { status: 413 }
      );
    }

    const mimeCheck = validateMimeType(inferMimeType(rawPath, file.type));
    if (!mimeCheck.ok) {
      return NextResponse.json({ error: mimeCheck.error }, { status: 415 });
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (source === "drive") {
      if (!user.googleRefreshTokenEnc) {
        return NextResponse.json({ error: "Google Drive is not linked." }, { status: 400 });
      }
      const accessToken = await refreshGoogleToken(decrypt(user.googleRefreshTokenEnc));
      const written = await writeDriveBinary(accessToken, safeDrivePath(rawPath), buffer, mimeCheck.mime, 25_000);
      return NextResponse.json({
        success: true,
        source: "drive",
        path: written.path,
        size: written.size,
        mimeType: written.mimeType,
        updatedAt: written.updatedAt,
      });
    }

    if (source === "git") {
      if (isVideoMime(mimeCheck.mime)) {
        return NextResponse.json(
          { error: "GitHub does not support video uploads. Switch vault to Google Drive." },
          { status: 400 }
        );
      }
      const cfg = resolveGithubConfig(user);
      if (!cfg) {
        return NextResponse.json({ error: "GitHub is not connected." }, { status: 400 });
      }
      const written = await writeGitBinary(cfg, safeGitPath(rawPath), buffer.toString("base64"));
      return NextResponse.json({
        success: true,
        source: "git",
        path: written.path,
        size: buffer.byteLength,
        mimeType: mimeCheck.mime,
        sha: written.sha,
      });
    }

    return NextResponse.json({ error: "Invalid source. Use 'drive' or 'git'." }, { status: 400 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /timed out/i.test(msg) ? 504 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
