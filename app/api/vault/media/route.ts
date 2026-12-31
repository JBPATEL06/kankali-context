import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import { getUser, resolveGithubConfig } from "@/lib/users";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken, readBinaryFile as readDriveBinary } from "@/lib/drive-fs";
import { readBinaryFile as readGitBinary } from "@/lib/git-fs";
import { inferMimeType } from "@/lib/media-utils";

export const maxDuration = 30;

export async function GET(req: Request) {
  const session = await getServerSession(authOptions);
  const uid = (session?.user as { uid?: string } | undefined)?.uid;
  if (!uid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const user = await getUser(uid);
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const { searchParams } = new URL(req.url);
  const source = searchParams.get("source") || "drive";
  const path = searchParams.get("path");
  if (!path) {
    return NextResponse.json({ error: "Missing 'path' query parameter." }, { status: 400 });
  }

  try {
    if (source === "drive") {
      if (!user.googleRefreshTokenEnc) {
        return NextResponse.json({ error: "Google Drive is not linked." }, { status: 400 });
      }
      const accessToken = await refreshGoogleToken(decrypt(user.googleRefreshTokenEnc));
      const file = await readDriveBinary(accessToken, path, 25_000);
      if (!file) {
        return NextResponse.json({ error: `File not found: ${path}` }, { status: 404 });
      }
      const mime = file.mimeType === "application/octet-stream" ? inferMimeType(path) : file.mimeType;
      return new Response(new Uint8Array(file.buffer), {
        status: 200,
        headers: {
          "Content-Type": mime,
          "Content-Length": String(file.buffer.byteLength),
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    if (source === "git") {
      const cfg = resolveGithubConfig(user);
      if (!cfg) {
        return NextResponse.json({ error: "GitHub is not connected." }, { status: 400 });
      }
      const file = await readGitBinary(cfg, path);
      if (!file) {
        return NextResponse.json({ error: `File not found: ${path}` }, { status: 404 });
      }
      return new Response(new Uint8Array(file.buffer), {
        status: 200,
        headers: {
          "Content-Type": inferMimeType(path),
          "Content-Length": String(file.buffer.byteLength),
          "Cache-Control": "private, max-age=60",
        },
      });
    }

    return NextResponse.json({ error: "Invalid source. Use 'drive' or 'git'." }, { status: 400 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /timed out/i.test(msg) ? 504 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
