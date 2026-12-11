// End-to-end smoke test for the mstack template MCP service:
// /health -> 401 challenge (RFC 9728) -> OAuth 2.1 metadata -> DCR
// -> dev magic-link sign-in -> PKCE + consent -> EdDSA at+jwt
// -> invalid token denial (mstack::audit) -> initialize + tools/list + skills/list
// -> note_create + notes_list + online VACUUM INTO backup_snapshot.
//
// Usage:
//   node services/template/scripts/smoke.mjs [mcp-url]
//
// Env:
//   SMOKE_EMAIL      Email used for dev magic-link sign-in (default: dev@mstack.local)
//   SMOKE_AUTH_LOG   Path to auth stdout log file (optional; falls back to `docker compose logs auth`)
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const mcpUrl = process.argv[2] ?? "http://localhost:3080/mcp";
const email = process.env.SMOKE_EMAIL ?? "dev@mstack.local";
const authLogFile = process.env.SMOKE_AUTH_LOG ?? "";
const redirectUri = "http://127.0.0.1:9999/callback";
const traceId = randomBytes(16).toString("hex");
const spanId = randomBytes(8).toString("hex");
const traceparent = `00-${traceId}-${spanId}-01`;

const timings = {};
const step = async (name, fn) => {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    timings[name] = Math.round(performance.now() - start);
  }
};
const check = (ok, message) => {
  if (!ok) throw new Error(message);
  console.log(`ok  ${message}`);
};
const b64url = (buffer) => buffer.toString("base64url");
const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString());

function readAuthLogs() {
  if (authLogFile) {
    return readFileSync(authLogFile, "utf8");
  }
  try {
    return execFileSync("docker", ["compose", "logs", "--no-color", "--tail=80", "auth"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function extractLastMagicLink(text) {
  const matches = text.match(/https?:\/\/[^\s"\\]+magic-link\/verify\?[^\s"\\]+/g);
  return matches?.at(-1) ?? "";
}

const { origin, pathname } = new URL(mcpUrl);

// 1. Health endpoint + SPA auth config.
const health = await step("health", () => fetch(`${origin}/health`).then((r) => r.json()));
check(health.ok === true, `GET /health (host=${health.host})`);

const authCfg = await step("auth/config", () =>
  fetch(`${origin}/auth/config`).then((r) => r.json()),
);
check(authCfg.mcp_url === mcpUrl, `GET /auth/config (service=${authCfg.service})`);

const spaRes = await step("GET /", () => fetch(`${origin}/`));
if (spaRes.status === 200) {
  const html = await spaRes.text();
  check(
    spaRes.headers.get("content-type")?.includes("text/html") && html.includes('<div id="root">'),
    "GET / serves embedded Vite SPA",
  );
}

// 2. Unauthenticated 401 with RFC 9728 resource metadata.
const challenge = await step("challenge", () =>
  fetch(mcpUrl, { method: "POST", body: "{}" }),
);
const wwwAuthenticate = challenge.headers.get("www-authenticate");
const metadataUrl =
  wwwAuthenticate?.match(/resource_metadata="([^"]+)"/)?.[1] ??
  `${origin}/.well-known/oauth-protected-resource${pathname}`;
check(challenge.status === 401 && Boolean(wwwAuthenticate), "401 with RFC 9728 resource_metadata");

// 3. Invalid Bearer token is rejected and logged to mstack::audit.
const invalidToken = await step("invalid token", () =>
  fetch(mcpUrl, {
    method: "POST",
    headers: { authorization: "Bearer not-a-valid-jwt" },
    body: "{}",
  }),
);
check(invalidToken.status === 401, "invalid bearer token rejected (401 -> mcp.auth.denied)");

// 4. OAuth 2.1 Protected Resource + Authorization Server metadata.
const resource = await step("resource metadata", () =>
  fetch(metadataUrl).then((r) => r.json()),
);
check(resource.resource === mcpUrl, `resource is ${mcpUrl}`);
const issuer = new URL(resource.authorization_servers[0]);
const server = await step("auth server metadata", () =>
  fetch(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`).then((r) =>
    r.json(),
  ),
);
check(server.issuer === issuer.href, `issuer ${server.issuer}`);

// 5. Dynamic Client Registration (DCR).
const client = await step("register", () =>
  fetch(server.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "mstack quickstart smoke",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  }).then((r) => r.json()),
);
check(client.client_id, `client registered (${client.client_id})`);

// 6. Dev magic-link sign-in + PKCE + consent -> EdDSA at+jwt.
const authBase = issuer.href.replace(/\/$/, "");
const prevLink = extractLastMagicLink(readAuthLogs());
const sent = await step("magic-link", () =>
  fetch(`${authBase}/sign-in/magic-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: issuer.origin },
    body: JSON.stringify({ email, callbackURL: "/" }),
  }),
);
check(sent.ok, `magic link requested for ${email}`);

let verifyUrl = "";
for (let i = 0; i < 40; i++) {
  const candidate = extractLastMagicLink(readAuthLogs());
  if (candidate && candidate !== prevLink) {
    verifyUrl = candidate;
    break;
  }
  await new Promise((r) => setTimeout(r, 150));
}
if (!verifyUrl) {
  throw new Error(
    "Could not capture dev magic link from auth logs. Start with `docker compose up -d` or pass SMOKE_AUTH_LOG=/path/to/auth.log.",
  );
}
check(verifyUrl, "magic link captured from dev auth logs");

const verified = await step("verify", () => fetch(verifyUrl, { redirect: "manual" }));
const cookie = verified.headers
  .getSetCookie()
  .map((c) => c.split(";")[0])
  .join("; ");
check(cookie, `signed in as ${email}`);

const verifier = b64url(randomBytes(32));
const authorize = new URL(server.authorization_endpoint);
authorize.search = new URLSearchParams({
  response_type: "code",
  client_id: client.client_id,
  redirect_uri: redirectUri,
  scope: resource.scopes_supported.join(" "),
  state: "smoke",
  code_challenge: b64url(createHash("sha256").update(verifier).digest()),
  code_challenge_method: "S256",
  resource: mcpUrl,
});
let location = await step("authorize", () =>
  fetch(authorize, { headers: { cookie }, redirect: "manual" }).then(
    async (r) => r.headers.get("location") ?? (await r.json()).url,
  ),
);
if (location && new URL(location, issuer).pathname === "/consent") {
  const consent = await step("consent", () =>
    fetch(`${authBase}/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: issuer.origin, cookie },
      body: JSON.stringify({
        accept: true,
        oauth_query: new URL(location, issuer).search.slice(1),
      }),
    }).then((r) => r.json()),
  );
  location = consent.url;
}
const code = location && new URL(location).searchParams.get("code");
check(code, "authorization code");

const token = await step("token", () =>
  fetch(server.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: mcpUrl,
    }),
  }).then((r) => r.json()),
);
const [header, payload] = (token.access_token ?? "").split(".");
const claims = decode(payload);
check(
  header && decode(header).typ === "at+jwt" && [claims.aud].flat().includes(mcpUrl),
  `JWT access token (${decode(header).alg}) sub=${claims.sub} client_id=${claims.client_id ?? claims.azp}`,
);

// 7. MCP JSON-RPC calls with W3C traceparent propagation.
let id = 0;
const rpc = (method, params) =>
  fetch(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      traceparent,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  }).then((r) => r.json());

const call = async (name, args = {}) => {
  const res = await step(`tools/call ${name}`, () =>
    rpc("tools/call", { name, arguments: args }),
  );
  if (res.error) throw new Error(`${name} failed: ${res.error.message}`);
  if (res.result?.isError) throw new Error(`${name} error: ${JSON.stringify(res.result.content)}`);
  return res.result.structuredContent;
};

const init = await step("initialize", () =>
  rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "mstack-smoke", version: "0.2.0" },
  }),
);
check(
  init.result?.serverInfo?.name === "my-service",
  `initialize: ${init.result?.serverInfo?.name}`,
);

const tools = await step("tools/list", () => rpc("tools/list", {}));
const toolNames = tools.result?.tools?.map((t) => t.name) ?? [];
check(
  toolNames.includes("notes_list") &&
    toolNames.includes("note_create") &&
    toolNames.includes("backup_snapshot"),
  `tools (${toolNames.length}): ${toolNames.join(", ")}`,
);

const skills = await step("skills/list", () => rpc("skills/list", {}));
check(
  (skills.result?.skills?.length ?? 0) >= 1,
  `skills (${skills.result?.skills?.length ?? 0})`,
);

const stamp = new Date().toISOString();
const created = await call("note_create", {
  title: `Quickstart ${stamp}`,
  body: "Created via OAuth 2.1 MCP smoke test.",
});
check(created.note?.id && created.event_id, `note_create id=${created.note.id}`);

const listed = await call("notes_list");
check(
  listed.notes?.some((n) => n.id === created.note.id),
  `notes_list returned ${listed.notes.length} note(s)`,
);

const backup = await call("backup_snapshot");
check(
  backup.size_bytes > 0 && backup.path,
  `online VACUUM INTO backup (${backup.size_bytes} bytes)`,
);

console.log("\ntimings (ms):", timings);
console.log(`trace_id: ${traceId}`);
console.log("Inspect Zero-PII audit logs: docker compose logs service | grep mstack::audit");
