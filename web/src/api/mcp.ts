// Same-origin OAuth 2.1 + MCP client.
// Access tokens stay strictly in memory; refresh tokens remain in HttpOnly cookies on /auth/*.

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let cachedToken: { value: string; expiresAt: number } | null = null;
let rpcId = 0;

export async function getAccessToken(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedToken && cachedToken.expiresAt - Date.now() > 30_000) {
    return cachedToken.value;
  }
  const res = await fetch("/auth/token", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (res.status === 401) {
    cachedToken = null;
    return null;
  }
  if (!res.ok) {
    throw new ApiError("Could not verify session.", res.status);
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  cachedToken = {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 300) * 1000,
  };
  return cachedToken.value;
}

export async function logout(): Promise<void> {
  cachedToken = null;
  await fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
}

export async function getHealth(): Promise<{ ok: boolean; host: string }> {
  const res = await fetch("/health", { cache: "no-store" });
  if (!res.ok) throw new ApiError("Service unhealthy", res.status);
  return (await res.json()) as { ok: boolean; host: string };
}

export async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new ApiError("Not signed in.", 401);

  const run = (bearer: string) =>
    fetch("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });

  let res = await run(token);
  if (res.status === 401) {
    const refreshed = await getAccessToken(true);
    if (!refreshed) throw new ApiError("Session expired.", 401);
    res = await run(refreshed);
  }
  if (res.status === 401) {
    cachedToken = null;
    throw new ApiError("Session expired.", 401);
  }

  const body = (await res.json()) as {
    error?: { message?: string };
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: T;
    };
  };
  if (body.error) {
    throw new ApiError(body.error.message ?? "MCP request failed.", 400);
  }
  if (body.result?.isError) {
    const msg = body.result.content?.[0]?.text ?? "Tool refused request.";
    throw new ApiError(msg, 400);
  }
  return body.result?.structuredContent as T;
}

export type Note = {
  id: string;
  title: string;
  body: string;
  created_by: string;
  created_at: string;
};

export const listNotes = () => callTool<{ notes: Note[] }>("notes_list");
export const createNote = (title: string, body: string) =>
  callTool<{ note: Note; event_id: string }>("note_create", { title, body });
export const createBackup = () =>
  callTool<{ path: string; size_bytes: number }>("backup_snapshot");
