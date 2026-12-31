/**
 * Kankali Master Unified MCP Server — dual-cloud AI memory vault (Google Drive + GitHub).
 * Endpoint: https://kankali-context.vercel.app/mcp/master
 *
 * Auth: Bearer <masterToken> | Bearer <mcpApiKey> | ?token=<masterToken>
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createMcpHandler } from "mcp-handler";
import { z } from "zod";
import { getUser, getUserByMcpKey, resolveGithubConfig } from "@/lib/users";
import { appOrigin, resolveBearerToUid } from "@/lib/oauth";
import { decrypt } from "@/lib/crypto";
import { refreshGoogleToken } from "@/lib/drive-fs";
import { verifyMasterToken } from "@/lib/master-token";
import { checkRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import type { UserRecord } from "@/types";
import {
  type MasterContext,
  type ToolResult,
  masterReadNoticeSchema,
  toolMasterReadNotice,
  masterReadIndexSchema,
  toolMasterReadIndex,
  masterReadOutlineSchema,
  toolMasterReadOutline,
  masterListTreeSchema,
  toolMasterListTree,
  masterReadFileSchema,
  toolMasterReadFile,
  masterWriteFileSchema,
  toolMasterWriteFile,
  masterDeletePathSchema,
  toolMasterDeletePath,
  masterSearchFilesSchema,
  toolMasterSearchFiles,
  masterProjectUpsertSchema,
  toolMasterProjectUpsert,
  masterProjectCodebaseNoteSchema,
  toolMasterProjectCodebaseNote,
  masterProjectGetSchema,
  toolMasterProjectGet,
  masterProjectListSchema,
  toolMasterProjectList,
  masterCurrentSessionSetSchema,
  toolMasterCurrentSessionSet,
  masterCurrentSessionGetSchema,
  toolMasterCurrentSessionGet,
  masterUploadFileSchema,
  toolMasterUploadFile,
  masterCreateUploadUrlSchema,
  toolMasterCreateUploadUrl,
  masterMovePathSchema,
  toolMasterMovePath,
} from "@/lib/tools-master";

interface RequestContext {
  user: UserRecord | null;
  masterCtx: MasterContext | null;
  authError: string | null;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

function getRequestContext(): RequestContext {
  return requestContext.getStore() ?? { user: null, masterCtx: null, authError: null };
}

export const maxDuration = 30;

function extractApiKey(req: Request): string | null {
  const url = new URL(req.url);
  const queryToken = url.searchParams.get("token") || url.searchParams.get("key");
  if (queryToken && (queryToken.startsWith("km_") || queryToken.startsWith("kk_"))) {
    return queryToken.trim();
  }

  const auth = req.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  const apiKeyHeader = req.headers.get("x-api-key")?.trim();
  if (apiKeyHeader) return apiKeyHeader;

  return queryToken?.trim() || null;
}

function unauthorizedResponse(message: string, req?: Request): Response {
  const origin = appOrigin(req);
  const meta = `${origin}/.well-known/oauth-protected-resource/mcp/master`;
  const resource = `${origin}/mcp/master`;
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
        "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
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

function isPublicMethod(method: string | undefined): boolean {
  if (!method) return false;
  if (method === "initialize" || method === "initialized") return true;
  if (
    method === "tools/list" ||
    method === "prompts/list" ||
    method === "resources/list" ||
    method === "resources/templates/list"
  )
    return true;
  if (method.startsWith("notifications/")) return true;
  if (method === "ping") return true;
  return false;
}

async function isPublicRequest(req: Request): Promise<boolean> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "DELETE") {
    return true;
  }
  try {
    const body = (await req.clone().json()) as
      | { method?: string }
      | Array<{ method?: string }>;
    if (Array.isArray(body)) {
      return body.length > 0 && body.every((item) => isPublicMethod(item?.method));
    }
    return isPublicMethod(body?.method);
  } catch {
    return false;
  }
}

async function resolveCaller(req: Request): Promise<{
  user: UserRecord;
  masterCtx: MasterContext;
}> {
  const key = extractApiKey(req);
  if (!key) {
    throw new AuthRequiredError(
      "No Master MCP API Key or Bearer token provided. Pass Authorization: Bearer <key> or ?token=<token>."
    );
  }

  let user: UserRecord | null = null;

  // 1. Signed Master Token with Expiration
  if (key.startsWith("km_")) {
    const verified = verifyMasterToken(key);
    if (!verified.valid || !verified.uid) {
      throw new AuthRequiredError(verified.error || "Invalid or expired Master MCP token.");
    }
    user = await getUser(verified.uid);
  } else {
    // 2. Standard API key or OAuth Token
    const oauthUid = await resolveBearerToUid(key);
    if (oauthUid) {
      user = await getUser(oauthUid.uid);
    } else {
      user = await getUserByMcpKey(key);
    }
  }

  if (!user) {
    throw new AuthRequiredError("Invalid Master MCP Key: no matching user account found.");
  }

  // If GitHub PAT expiration date is in the past, disable gitCfg so Drive-only users are not blocked with 401.
  let gitTokenExpired = false;
  if (user.tokenExpiresAt) {
    const exp = new Date(user.tokenExpiresAt).getTime();
    if (!Number.isNaN(exp) && Date.now() > exp) {
      gitTokenExpired = true;
    }
  }

  let driveToken: string | null = null;
  if (user.googleRefreshTokenEnc) {
    try {
      const refreshToken = decrypt(user.googleRefreshTokenEnc);
      driveToken = await refreshGoogleToken(refreshToken);
    } catch {
      // ignore
    }
  }

  const gitCfg = gitTokenExpired ? null : resolveGithubConfig(user);

  return {
    user,
    masterCtx: {
      gitCfg,
      driveToken,
      uid: user.uid,
    },
  };
}

function withMaster<T extends z.ZodTypeAny>(
  _schema: T,
  fn: (
    ctx: MasterContext,
    args: z.infer<T>,
    user: UserRecord
  ) => Promise<ToolResult>
) {
  return async (args: z.infer<T>) => {
    try {
      const { user, masterCtx, authError } = getRequestContext();
      if (!masterCtx || !user) {
        const detail =
          authError ||
          "Unauthorized: Master MCP key or Bearer token required.";
        return {
          content: [{ type: "text" as const, text: detail }],
          isError: true,
          structuredContent: { error: detail },
        };
      }
      return await fn(masterCtx, args, user);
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

const handler = createMcpHandler((server) => {
  // 1. read_notice
  server.registerTool(
    "read_notice",
    {
      description:
        "MANDATORY first call in every session. Returns protocol rules for Kankali Master Unified Vault.",
      inputSchema: masterReadNoticeSchema.shape,
    },
    withMaster(masterReadNoticeSchema, async () => toolMasterReadNotice())
  );

  // 2. read_index
  server.registerTool(
    "read_index",
    {
      description: "Read index catalog mapping file paths to their purpose across vaults.",
      inputSchema: masterReadIndexSchema.shape,
    },
    withMaster(masterReadIndexSchema, async (ctx, args) => toolMasterReadIndex(ctx, args))
  );

  // 3. read_outline (TOC & Anchors)
  server.registerTool(
    "read_outline",
    {
      description:
        "Inspect Table of Contents & Anchors of a document (e.g. ## [anchor] Title) with line numbers and sizes to save tokens.",
      inputSchema: masterReadOutlineSchema.shape,
    },
    withMaster(masterReadOutlineSchema, async (ctx, args) => toolMasterReadOutline(ctx, args))
  );

  // 4. list_tree
  server.registerTool(
    "list_tree",
    {
      description:
        "List files and directories across vaults. Set target='drive' | 'git' | 'both'.",
      inputSchema: masterListTreeSchema.shape,
    },
    withMaster(masterListTreeSchema, async (ctx, args) => toolMasterListTree(ctx, args))
  );

  // 4. read_file
  server.registerTool(
    "read_file",
    {
      description:
        "Read file content from Google Drive or GitHub. Set target='drive' | 'git' or leave blank for auto-detect.",
      inputSchema: masterReadFileSchema.shape,
    },
    withMaster(masterReadFileSchema, async (ctx, args) => toolMasterReadFile(ctx, args))
  );

  // 5. write_file
  server.registerTool(
    "write_file",
    {
      description:
        "Write file to storage. Specify target='drive' | 'git' | 'both' (default 'both').",
      inputSchema: masterWriteFileSchema.shape,
    },
    withMaster(masterWriteFileSchema, async (ctx, args) => toolMasterWriteFile(ctx, args))
  );

  // 6. delete_path
  server.registerTool(
    "delete_path",
    {
      description:
        "Delete file or folder. Requires two-step HMAC confirmation token. Set target='drive' | 'git' | 'both'.",
      inputSchema: masterDeletePathSchema.shape,
    },
    withMaster(masterDeletePathSchema, async (ctx, args) => toolMasterDeletePath(ctx, args))
  );

  // 7. search_files
  server.registerTool(
    "search_files",
    {
      description: "Search for files by query across Drive, GitHub, or both.",
      inputSchema: masterSearchFilesSchema.shape,
    },
    withMaster(masterSearchFilesSchema, async (ctx, args) => toolMasterSearchFiles(ctx, args))
  );

  // 8. project_upsert
  server.registerTool(
    "project_upsert",
    {
      description:
        "Scaffold complete SDLC structure for a project. Set target='drive' | 'git' | 'both'.",
      inputSchema: masterProjectUpsertSchema.shape,
    },
    withMaster(masterProjectUpsertSchema, async (ctx, args) => toolMasterProjectUpsert(ctx, args))
  );

  // 9. project_codebase_note
  server.registerTool(
    "project_codebase_note",
    {
      description:
        "Append or create an architecture note under project/<slug>/codebase/<note_name>.md.",
      inputSchema: masterProjectCodebaseNoteSchema.shape,
    },
    withMaster(masterProjectCodebaseNoteSchema, async (ctx, args) =>
      toolMasterProjectCodebaseNote(ctx, args)
    )
  );

  // 10. project_get
  server.registerTool(
    "project_get",
    {
      description:
        "Retrieve project SDLC documentation with optional section scoping ('status'|'docs'|'codebase'|'resources'|'all').",
      inputSchema: masterProjectGetSchema.shape,
    },
    withMaster(masterProjectGetSchema, async (ctx, args) => toolMasterProjectGet(ctx, args))
  );

  // 11. project_list
  server.registerTool(
    "project_list",
    {
      description: "List all projects across connected cloud vaults.",
      inputSchema: masterProjectListSchema.shape,
    },
    withMaster(masterProjectListSchema, async (ctx, args) => toolMasterProjectList(ctx, args))
  );

  // 12. current_session_set
  server.registerTool(
    "current_session_set",
    {
      description: "Save active conversation snapshot. Set target='drive' | 'git' | 'both'.",
      inputSchema: masterCurrentSessionSetSchema.shape,
    },
    withMaster(masterCurrentSessionSetSchema, async (ctx, args) =>
      toolMasterCurrentSessionSet(ctx, args)
    )
  );

  // 13. current_session_get
  server.registerTool(
    "current_session_get",
    {
      description: "Read active conversation snapshot from vault.",
      inputSchema: masterCurrentSessionGetSchema.shape,
    },
    withMaster(masterCurrentSessionGetSchema, async (ctx, args) =>
      toolMasterCurrentSessionGet(ctx, args)
    )
  );

  // 14. upload_file
  server.registerTool(
    "upload_file",
    {
      description:
        "Upload an image, video, or binary file via base64 (<=3.5 MB) or HTTPS source_url (<=25 MB, 20s timeout). Defaults to Google Drive for media.",
      inputSchema: masterUploadFileSchema.shape,
    },
    withMaster(masterUploadFileSchema, async (ctx, args) => toolMasterUploadFile(ctx, args))
  );

  // 15. create_upload_url
  server.registerTool(
    "create_upload_url",
    {
      description:
        "Create a direct Google Drive resumable upload URL for large videos or files (up to 500 MB).",
      inputSchema: masterCreateUploadUrlSchema.shape,
    },
    withMaster(masterCreateUploadUrlSchema, async (ctx, args) =>
      toolMasterCreateUploadUrl(ctx, args)
    )
  );

  // 16. move_path
  server.registerTool(
    "move_path",
    {
      description: "Move or rename a file or folder. Set target='drive' | 'git' | 'both'.",
      inputSchema: masterMovePathSchema.shape,
    },
    withMaster(masterMovePathSchema, async (ctx, args) => toolMasterMovePath(ctx, args))
  );
});

async function routeWithAuth(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type, Authorization, X-API-Key, Accept, Mcp-Session-Id",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
      },
    });
  }

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
      },
    });
  }

  const rateLimit = await checkRateLimit(req, "mcp:master", {
    windowMs: 60_000,
    maxRequests: 120,
  });
  if (!rateLimit.allowed) {
    return rateLimitResponse(rateLimit.retryAfterSeconds);
  }

  const publicMethod = await isPublicRequest(req);

  let caller: { user: UserRecord; masterCtx: MasterContext } | null = null;
  let authError: string | null = null;

  try {
    caller = await resolveCaller(req);
  } catch (err: unknown) {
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

  // tools/call without resolved user must not soft-fail — force reauth
  if (!publicMethod && !caller?.user) {
    return unauthorizedResponse(
      authError || "Authentication required. Pass Authorization: Bearer <token> or ?token=<token>",
      req
    );
  }

  return requestContext.run(
    {
      user: caller?.user ?? null,
      masterCtx: caller?.masterCtx ?? null,
      authError,
    },
    async () => {
      const res = await handler(req);
      const headers = new Headers(res.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    }
  );
}

export const GET = routeWithAuth;
export const HEAD = routeWithAuth;
export const POST = routeWithAuth;
export const DELETE = routeWithAuth;
export const OPTIONS = routeWithAuth;
