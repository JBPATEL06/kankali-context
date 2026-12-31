import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import { getUser, resolveGithubConfig } from "@/lib/users";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken, movePath as moveDrivePath } from "@/lib/drive-fs";
import { movePath as moveGitPath } from "@/lib/git-fs";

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
    const body = (await req.json()) as {
      source?: string;
      fromPath?: string;
      toPath?: string;
    };
    const source = body.source || "drive";
    const fromPath = body.fromPath?.trim();
    const toPath = body.toPath?.trim();

    if (!fromPath || !toPath) {
      return NextResponse.json(
        { error: "Both 'fromPath' and 'toPath' are required." },
        { status: 400 }
      );
    }

    if (source === "drive") {
      if (!user.googleRefreshTokenEnc) {
        return NextResponse.json({ error: "Google Drive is not linked." }, { status: 400 });
      }
      const accessToken = await refreshGoogleToken(decrypt(user.googleRefreshTokenEnc));
      const result = await moveDrivePath(accessToken, fromPath, toPath);
      return NextResponse.json({ success: true, source: "drive", moved: result.moved });
    }

    if (source === "git") {
      const cfg = resolveGithubConfig(user);
      if (!cfg) {
        return NextResponse.json({ error: "GitHub is not connected." }, { status: 400 });
      }
      const result = await moveGitPath(cfg, fromPath, toPath);
      return NextResponse.json({ success: true, source: "git", moved: result.moved });
    }

    return NextResponse.json({ error: "Invalid source. Use 'drive' or 'git'." }, { status: 400 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /not found/i.test(msg)
      ? 404
      : /already exists|identical|cannot move/i.test(msg)
        ? 400
        : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
