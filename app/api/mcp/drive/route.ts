/**
 * Kankali Drive MCP — free-form file/folder CRUD & SDLC context management on the user's Google Drive App Data folder.
 * Endpoint: https://kankali-context.vercel.app/mcp/Drive
 *
 * Auth: Bearer <mcpApiKey> | OAuth JWT | X-API-Key
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { getUser, getUserByMcpKey } from "@/lib/users";
import { appOrigin, resolveBearerToUid } from "@/lib/oauth";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken } from "@/lib/drive-fs";
import { verifyMasterToken } from "@/lib/master-token";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import type { UserRecord } from "@/types";
import {
  readNoticeSchema,
  toolReadNotice,
  readIndexSchema,
  toolReadIndex,
  readOutlineSchema,
  toolReadOutline,
  listTreeSchema,
  toolListTree,
  readFileSchema,
  toolReadFile,
  writeFileSchema,
  toolWriteFile,
  deletePathSchema,
  toolDeletePath,
  searchFilesSchema,
  toolSearchFiles,
  projectUpsertSchema,
  toolProjectUpsert,
  projectCodebaseNoteSchema,
  toolProjectCodebaseNote,
  projectGetSchema,
  toolProjectGet,
  projectListSchema,
  toolProjectList,
  currentSessionSetSchema,
  toolCurrentSessionSet,
  currentSessionGetSchema,
  toolCurrentSessionGet,
  uploadFileSchema,
  toolUploadFile,
  createUploadUrlSchema,
  toolCreateUploadUrl,
  movePathSchema,
  toolMovePath,
} from "@/lib/tools-drive";

interface RequestContext {
  user: UserRecord | null;
  accessToken: string | null;
  authError: string | null;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

function getRequestContext(): RequestContext {
  return requestContext.getStore() ?? { user: null, accessToken: null, authError: null };
}

export const maxDuration = 30;

function extractApiKey(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  const keyHeader = req.headers.get("x-api-key")?.trim();
  if (keyHeader) return keyHeader;

  const url = new URL(req.url);
  return url.searchParams.get("token") || url.searchParams.get("key") || null;
}

function unauthorizedResponse(message: string, req?: Request): Response {
  const origin = appOrigin(req);
  const meta = `${origin}/.well-known/oauth-protected-resource/mcp/drive`;
  const resource = `${origin}/mcp/drive`;
  return new Response(
    JSON.stringify({
      error: "unauthorized",
      error_description: message,
      resource,
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "WWW-Authenticate": `Bearer realm="kankali", error="invalid_token", error_description="${message.replace(/"/g, "'")}", resource_metadata="${meta}"`,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "WWW-Authenticate",
      },
    }
  );
}

class AuthRequiredError extends Error {
  constructor(message = "Authentication required") {
    super(message);
    this.name = "AuthRequiredError";
  }
}

async function resolveCaller(req: Request): Promise<{
  user: UserRecord;
  accessToken: string;
}> {
  const key = extractApiKey(req);
  if (!key)
    throw new AuthRequiredError(
      "Authentication required. Connect via OAuth, Master URL token, or pass Bearer MCP API key."
    );

  let user: UserRecord | null = null;

  if (key.startsWith("km_")) {
    const verified = verifyMasterToken(key);
    if (!verified.valid || !verified.uid) {
      throw new AuthRequiredError(verified.error || "Invalid or expired Master token.");
    }
    user = await getUser(verified.uid);
  } else {
    const oauth = await resolveBearerToUid(key);
    if (oauth) {
      user = await getUser(oauth.uid);
      if (!user) {
        throw new AuthRequiredError("OAuth token valid but user not found. Sign in again.");
      }
    } else if (key.split(".").length === 3) {
      throw new AuthRequiredError(
        "OAuth access token invalid or expired. Reconnect the connector."
      );
    } else {
      user = await getUserByMcpKey(key);
    }
  }

  if (!user) {
    throw new AuthRequiredError(
      "Invalid or rotated MCP API key. Reconnect OAuth or copy the current key from Settings."
    );
  }

  if (!user.googleRefreshTokenEnc) {
    throw new Error(
      "Google Drive App Data not connected. Open https://kankali-context.vercel.app/settings and Connect Google Drive."
    );
  }

  let refreshToken: string;
  try {
    refreshToken = decrypt(user.googleRefreshTokenEnc);
  } catch {
    throw new Error("Failed to decrypt Google Drive token. Please reconnect Google Drive.");
  }

  const accessToken = await refreshGoogleToken(refreshToken);
  return { user, accessToken };
}

function isPublicMethod(method: string | undefined): boolean {
  if (!method) return false;
  if (method.startsWith("notifications/")) return true;
  if (method === "ping") return true;
  return false;
}

async function peekJsonRpcMethod(req: Request): Promise<string | undefined> {
  try {
    const body = (await req.clone().json()) as { method?: string };
    return body?.method;
  } catch {
    return undefined;
  }
}

function withUser<T extends z.ZodTypeAny>(
  _schema: T,
  fn: (
    accessToken: string,
    args: z.infer<T>,
    user: UserRecord
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  }>
) {
  return async (args: z.infer<T>) => {
    try {
      const { user, accessToken, authError } = getRequestContext();
      if (!accessToken || !user) {
        const detail =
          authError ||
          "Unauthorized: OAuth or Authorization: Bearer <mcpApiKey> required.";
        return {
          content: [{ type: "text" as const, text: detail }],
          isError: true,
          structuredContent: { error: detail },
        };
      }
      return await fn(accessToken, args, user);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
        structuredContent: { error: message },
      };
    }
  };
}

const MUST =
  "REQUIRED: call read_notice before other tools. Prefer short .md files. Update index.md when structure changes.";

const handler = createMcpHandler((server) => {
  server.registerTool(
    "read_notice",
    {
      description:
        "Read NOTICE.md (how to use this Google Drive context vault). MUST be called first every session. Bootstraps NOTICE.md + index.md if missing.",
      inputSchema: readNoticeSchema.shape,
    },
    withUser(readNoticeSchema, async (accessToken) => toolReadNotice(accessToken))
  );

  server.registerTool(
    "read_index",
    {
      description: `${MUST} Read index.md — catalog of paths and purposes.`,
      inputSchema: readIndexSchema.shape,
    },
    withUser(readIndexSchema, async (accessToken) => toolReadIndex(accessToken))
  );

  server.registerTool(
    "read_outline",
    {
      description:
        "Inspect Table of Contents & Anchors of a document (e.g. ## [anchor] Title) with line numbers and sizes to save tokens.",
      inputSchema: readOutlineSchema.shape,
    },
    withUser(readOutlineSchema, async (accessToken, args) => toolReadOutline(accessToken, args))
  );

  server.registerTool(
    "list_tree",
    {
      description: `${MUST} List files/folders at a path (optional recursive).`,
      inputSchema: listTreeSchema.shape,
    },
    withUser(listTreeSchema, async (accessToken, args) => toolListTree(accessToken, args))
  );

  server.registerTool(
    "read_file",
    {
      description: `${MUST} Read any file by path relative to drive root.`,
      inputSchema: readFileSchema.shape,
    },
    withUser(readFileSchema, async (accessToken, args) => toolReadFile(accessToken, args))
  );

  server.registerTool(
    "write_file",
    {
      description: `${MUST} Create or update a file. Prefer .md. AI chooses structure.`,
      inputSchema: writeFileSchema.shape,
    },
    withUser(writeFileSchema, async (accessToken, args) => toolWriteFile(accessToken, args))
  );

  server.registerTool(
    "delete_path",
    {
      description: `${MUST} Delete a file or folder (recursive for folders). Requires two-step confirmation token. Cannot delete NOTICE.md.`,
      inputSchema: deletePathSchema.shape,
    },
    withUser(deletePathSchema, async (accessToken, args, user) => toolDeletePath(accessToken, args, user.uid))
  );

  server.registerTool(
    "search_files",
    {
      description: `${MUST} Keyword search across files in the drive vault.`,
      inputSchema: searchFilesSchema.shape,
    },
    withUser(searchFilesSchema, async (accessToken, args) => toolSearchFiles(accessToken, args))
  );

  server.registerTool(
    "project_upsert",
    {
      description: `${MUST} Create/update project/<slug> status.md, docs/ (overview, plan, audit), codebase/, and resources/.`,
      inputSchema: projectUpsertSchema.shape,
    },
    withUser(projectUpsertSchema, async (accessToken, args) => toolProjectUpsert(accessToken, args))
  );

  server.registerTool(
    "project_codebase_note",
    {
      description: `${MUST} Write technical note under project/<slug>/codebase/ (not docs prose).`,
      inputSchema: projectCodebaseNoteSchema.shape,
    },
    withUser(projectCodebaseNoteSchema, async (accessToken, args) => toolProjectCodebaseNote(accessToken, args))
  );

  server.registerTool(
    "project_get",
    {
      description: `${MUST} Read project folder. Supports section parameter: status | docs | codebase | resources | all.`,
      inputSchema: projectGetSchema.shape,
    },
    withUser(projectGetSchema, async (accessToken, args) => toolProjectGet(accessToken, args))
  );

  server.registerTool(
    "project_list",
    {
      description: `${MUST} List all project slugs with one-line status.`,
      inputSchema: projectListSchema.shape,
    },
    withUser(projectListSchema, async (accessToken) => toolProjectList(accessToken))
  );

  server.registerTool(
    "current_session_set",
    {
      description: `${MUST} Overwrite session/current.md (live curated state only). Token pressure or explicit store.`,
      inputSchema: currentSessionSetSchema.shape,
    },
    withUser(currentSessionSetSchema, async (accessToken, args) => toolCurrentSessionSet(accessToken, args))
  );

  server.registerTool(
    "current_session_get",
    {
      description: `${MUST} Read session/current.md. Call after read_notice on session start.`,
      inputSchema: currentSessionGetSchema.shape,
    },
    withUser(currentSessionGetSchema, async (accessToken) => toolCurrentSessionGet(accessToken))
  );

  server.registerTool(
    "upload_file",
    {
      description:
        "Upload an image, video, or binary file to Google Drive AppData via base64 (<=3.5 MB) or HTTPS source_url (<=25 MB, 20s timeout).",
      inputSchema: uploadFileSchema.shape,
    },
    withUser(uploadFileSchema, async (accessToken, args) => toolUploadFile(accessToken, args))
  );

  server.registerTool(
    "create_upload_url",
    {
      description:
        "Create a direct Google Drive resumable upload URL for large videos or files (up to 500 MB) without serverless body limits.",
      inputSchema: createUploadUrlSchema.shape,
    },
    withUser(createUploadUrlSchema, async (accessToken, args) =>
      toolCreateUploadUrl(accessToken, args)
    )
  );

  server.registerTool(
    "move_path",
    {
      description: "Move or rename a file or folder in Google Drive AppData.",
      inputSchema: movePathSchema.shape,
    },
    withUser(movePathSchema, async (accessToken, args) => toolMovePath(accessToken, args))
  );
});

async function wrappedHandler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, X-API-Key, Accept, Mcp-Session-Id",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
      },
    });
  }

  const rateLimit = await checkRateLimit(req, "mcp:drive", {
    windowMs: 60_000,
    maxRequests: 120,
  });
  if (!rateLimit.allowed) {
    return rateLimitResponse(rateLimit.retryAfterSeconds);
  }

  const method = await peekJsonRpcMethod(req);
  const publicMethod = isPublicMethod(method);

  let user: UserRecord | null = null;
  let accessToken: string | null = null;
  let authError: string | null = null;

  try {
    const resolved = await resolveCaller(req);
    user = resolved.user;
    accessToken = resolved.accessToken;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    authError = msg;

    const isAuth =
      err instanceof AuthRequiredError ||
      msg === "UNAUTHORIZED" ||
      /authentication required|oauth access token|invalid or rotated mcp|api key|unauthorized/i.test(
        msg
      );

    if (!publicMethod && isAuth) {
      return unauthorizedResponse(msg, req);
    }
  }

  if (!publicMethod && !user) {
    return unauthorizedResponse(
      authError ||
        "Authentication required. Reconnect Kankali connector (OAuth) or pass Bearer MCP API key.",
      req
    );
  }

  return requestContext.run({ user, accessToken, authError }, async () => {
    const res = await handler(req);
    const headers = new Headers(res.headers);
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
    return new Response(res.body, { status: res.status, headers });
  });
}

export { wrappedHandler as GET, wrappedHandler as POST, wrappedHandler as DELETE };
