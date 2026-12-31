/**
 * Shared media/binary upload validation, SSRF protection, and timeout helpers.
 */

export const MAX_GIT_BINARY_BYTES = 4 * 1024 * 1024; // 4 MB (Vercel & GitHub safe limit)
export const MAX_MCP_BASE64_BYTES = 3_500_000; // ~3.5 MB decoded (~4.6 MB base64, under Vercel 4.5 MB body)
export const MAX_URL_FETCH_BYTES = 25 * 1024 * 1024; // 25 MB for server-side URL fetch -> Drive
export const MAX_RESUMABLE_BYTES = 500 * 1024 * 1024; // 500 MB direct-to-Drive resumable upload

export const ALLOWED_MEDIA_MIME_TYPES = new Set([
  // Images
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  // Videos
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
  "video/ogg",
  // Documents / Audio
  "application/pdf",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/mp4",
  "application/octet-stream",
]);

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
};

export function inferMimeType(path: string, explicitMime?: string): string {
  if (explicitMime) {
    const clean = explicitMime.split(";")[0].trim().toLowerCase();
    if (clean) return clean;
  }
  const ext = path.split(".").pop()?.toLowerCase() || "";
  return EXT_TO_MIME[ext] || "application/octet-stream";
}

export function isImageMime(mime: string): boolean {
  return mime.startsWith("image/");
}

export function isVideoMime(mime: string): boolean {
  return mime.startsWith("video/");
}

export function validateMimeType(mime: string): { ok: true; mime: string } | { ok: false; error: string } {
  const clean = mime.split(";")[0].trim().toLowerCase();
  if (!ALLOWED_MEDIA_MIME_TYPES.has(clean)) {
    return {
      ok: false,
      error: `Unsupported file type "${clean}". Allowed: PNG, JPEG, WEBP, GIF, AVIF, MP4, WEBM, MOV, MKV, PDF, MP3, WAV.`,
    };
  }
  return { ok: true, mime: clean };
}

/**
 * SSRF guard for AI-provided source_url downloads.
 */
export function validateExternalMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid source_url: must be a valid HTTPS URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Invalid source_url: only HTTPS URLs are allowed.");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^0\./.test(host)
  ) {
    throw new Error("Blocked source_url: private or local network addresses are not permitted.");
  }

  return parsed;
}

export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs = 20_000,
  label = "Request"
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, {
      ...init,
      signal: controller.signal,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadUrlToBuffer(
  rawUrl: string,
  maxBytes = MAX_URL_FETCH_BYTES,
  timeoutMs = 20_000
): Promise<{ buffer: Buffer; mimeType: string }> {
  const url = validateExternalMediaUrl(rawUrl);
  const res = await fetchWithTimeout(
    url.toString(),
    { method: "GET", redirect: "follow" },
    timeoutMs,
    "Downloading source_url"
  );

  if (!res.ok) {
    throw new Error(`Failed to fetch source_url: HTTP ${res.status} ${res.statusText}`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = parseInt(contentLengthHeader, 10);
    if (!Number.isNaN(declared) && declared > maxBytes) {
      throw new Error(
        `File too large (${(declared / (1024 * 1024)).toFixed(1)} MB). Max server-fetch size is ${(maxBytes / (1024 * 1024)).toFixed(0)} MB. Use create_upload_url for larger videos.`
      );
    }
  }

  if (!res.body) {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new Error(`File exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit.`);
    }
    return {
      buffer: Buffer.from(arr),
      mimeType: res.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream",
    };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Downloaded file exceeded ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit. Use create_upload_url for larger videos.`
        );
      }
      chunks.push(value);
    }
  }

  return {
    buffer: Buffer.concat(chunks),
    mimeType: res.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream",
  };
}
