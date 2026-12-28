import { exportJWK, generateKeyPair, SignJWT, type JWK, type KeyLike } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env } from "cloudflare:test";
import initialMigration from "../migrations/0001_initial.sql?raw";
import catalogIndexMigration from "../migrations/0002_products_catalog_index.sql?raw";
import agentTokensMigration from "../migrations/0003_agent_tokens.sql?raw";
import jobsModelMigration from "../migrations/0004_jobs_model.sql?raw";
import worker, { digestAgentToken, type Env } from "../src/index";

process.env.NODE_ENV = "test";

const organizationId = "org-fsmarketing-mcp-test";
const now = Math.floor(Date.now() / 1000);
const clerkIssuer = "https://clerk.fsmarketing.test";
const clerkAuthorizedParty = "https://admin.fsmarketing.test";
const clerkJwksUrl = `${clerkIssuer}/.well-known/jwks.json`;
const mcpResourceUrl = "https://mcp.fsmarketing.pro/mcp";
const mcpMetadataUrl = "https://mcp.fsmarketing.pro/.well-known/oauth-protected-resource/mcp";

const clerkEnvBase = {
  DB: env.DB,
  ASSETS: env.ASSETS,
  JOB_QUEUE: env.JOB_QUEUE,
  CLERK_ISSUER: clerkIssuer,
  CLERK_SECRET_KEY: "clerk_test_secret",
  CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZnNtYXJrZXRpbmcudGVzdCQ",
  CLERK_AUTHORIZED_PARTIES: clerkAuthorizedParty,
  DEFAULT_ORGANIZATION_ID: organizationId,
};

let clerkEnv: Env;
let clerkPublicJwk: JWK;

let clerkPrivateKey: KeyLike;

beforeAll(async () => {
  for (const migration of [initialMigration, catalogIndexMigration, agentTokensMigration, jobsModelMigration]) {
    for (const statement of migration.split(";")) {
      const sql = statement.trim();
      if (sql && !sql.startsWith("PRAGMA")) await env.DB.prepare(sql).run();
    }
  }
  ({ privateKey: clerkPrivateKey, publicJwk: clerkPublicJwk } = await generateClerkKeys());
  clerkEnv = { ...clerkEnvBase, CLERK_MCP_JWK: JSON.stringify(clerkPublicJwk) } as Env;
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_events WHERE organization_id = ?").bind(organizationId),
    env.DB.prepare("DELETE FROM approvals WHERE organization_id = ?").bind(organizationId),
    env.DB.prepare("DELETE FROM assets WHERE organization_id = ?").bind(organizationId),
    env.DB.prepare("DELETE FROM jobs WHERE organization_id = ?").bind(organizationId),
    env.DB.prepare("DELETE FROM products WHERE organization_id = ?").bind(organizationId),
    env.DB.prepare("DELETE FROM agent_tokens WHERE organization_id = ?").bind(organizationId),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function generateClerkKeys() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: "fsmarketing-clerk-test-key",
    alg: "RS256",
    use: "sig",
  } as { kty: string; kid: string; alg: string; use: string; n: string; e: string };
  return { privateKey, publicJwk };
}

async function clerkOAuthContext(overrides: Record<string, unknown> = {}) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const requestUrl = input instanceof Request
      ? input.url
      : input instanceof URL
        ? input.href
        : input;
    if (requestUrl === clerkJwksUrl) return Response.json({ keys: [clerkPublicJwk] });
    if (requestUrl.startsWith("https://api.clerk.com/v1/users/")) {
      return Response.json({ public_metadata: {} });
    }
    throw new Error(`Unexpected test fetch: ${requestUrl}`);
  });

  const token = await new SignJWT({
    ...overrides,
    org_id: organizationId,
    azp: clerkAuthorizedParty,
  })
    .setProtectedHeader({ alg: "RS256", kid: "fsmarketing-clerk-test-key" })
    .setIssuer(clerkIssuer)
    .setAudience(mcpResourceUrl)
    .setSubject("user-clerk-oauth-test")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(clerkPrivateKey);

  return { token, authenticatedEnv: clerkEnv };
}

async function seedAgentToken(
  raw: string,
  scopes: string[],
  expiresAt = now + 3600,
  revokedAt: number | null = null,
) {
  const digest = await digestAgentToken(raw);
  await env.DB.prepare(
    "INSERT INTO agent_tokens (id, organization_id, label, token_digest, scopes_json, created_by, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), organizationId, "MCP test", digest, JSON.stringify(scopes), "user-mcp-test", now, expiresAt, revokedAt).run();
}

function mcpRequest(token: string | null, id: number, method: string, params?: unknown) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return new Request("https://fsmarketing.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
}

async function readMcpResponse(response: Response) {
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const body = await response.text();
    const data = body.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .at(-1);
    if (!data) throw new Error("MCP event stream contained no response data");
    return JSON.parse(data) as Record<string, unknown>;
  }
  return await response.json() as Record<string, unknown>;
}

describe("FSMarketing stateless MCP API (Clerk OAuth)", () => {
  it("exposes public OAuth protected-resource metadata", async () => {
    const response = await worker.fetch(
      new Request(mcpMetadataUrl, { method: "GET" }),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const metadata = await response.json() as Record<string, unknown>;
    expect(metadata.resource).toBe(mcpResourceUrl);
    expect(metadata.authorization_servers).toContain(clerkIssuer);
  });

  it("requires a Clerk OAuth bearer token on /mcp", async () => {
    const response = await worker.fetch(
      mcpRequest(null, 1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      }),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
  });

  it("rejects expired Clerk OAuth tokens", async () => {
    const expiredToken = await new SignJWT({ org_id: organizationId, azp: clerkAuthorizedParty })
      .setProtectedHeader({ alg: "RS256", kid: "fsmarketing-clerk-test-key" })
      .setIssuer(clerkIssuer)
      .setAudience(mcpResourceUrl)
      .setSubject("user-expired")
      .setIssuedAt(now - 600)
      .setExpirationTime(now - 300)
      .sign(clerkPrivateKey);

    const response = await worker.fetch(
      mcpRequest(expiredToken, 2, "tools/list"),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
  });

  it("rejects tokens with wrong audience", async () => {
    const wrongAudienceToken = await new SignJWT({ org_id: organizationId, azp: clerkAuthorizedParty })
      .setProtectedHeader({ alg: "RS256", kid: "fsmarketing-clerk-test-key" })
      .setIssuer(clerkIssuer)
      .setAudience("https://wrong-audience.example.com")
      .setSubject("user-wrong-aud")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(clerkPrivateKey);

    const response = await worker.fetch(
      mcpRequest(wrongAudienceToken, 2, "tools/list"),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
  });

  it("supports a stateless MCP initialize handshake with Clerk OAuth", async () => {
    const { token } = await clerkOAuthContext();
    const response = await worker.fetch(
      mcpRequest(token, 3, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      }),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const payload = await readMcpResponse(response) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(payload.result.serverInfo.name).toBe("fsmarketing");
    expect(payload.result.protocolVersion).toBe("2025-06-18");
  });

  it("lists tools available to the authenticated Clerk user", async () => {
    const { token } = await clerkOAuthContext();
    const response = await worker.fetch(
      mcpRequest(token, 2, "tools/list"),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const payload = await readMcpResponse(response) as {
      result: { tools: Array<{ name: string }> };
    };
    const names = payload.result.tools.map((tool) => tool.name);
    expect(names).toContain("list_jobs");
    expect(names).toContain("get_job");
    expect(names).toContain("request_video_generation");
  });

  it("handles repeated and concurrent Clerk-authenticated calls", async () => {
    const { token } = await clerkOAuthContext();
    await env.DB.prepare(
      "INSERT INTO jobs (id, organization_id, state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)",
    ).bind("job-concurrent-1", organizationId, "concurrent-0001", now, now).run();

    const responses = await Promise.all([
      worker.fetch(mcpRequest(token, 10, "tools/call", {
        name: "list_jobs",
        arguments: { limit: 10 },
      }), clerkEnv, createExecutionContext()),
      worker.fetch(mcpRequest(token, 11, "tools/call", {
        name: "list_jobs",
        arguments: { limit: 10 },
      }), clerkEnv, createExecutionContext()),
      worker.fetch(mcpRequest(token, 12, "tools/list"), clerkEnv, createExecutionContext()),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(200);
    }
  });

  it("limits job listings to the Clerk user's organization", async () => {
    const { token } = await clerkOAuthContext();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO jobs (id, organization_id, state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)",
      ).bind("job-clerk-visible", organizationId, "clerk-visible-0001", now, now),
      env.DB.prepare(
        "INSERT INTO jobs (id, organization_id, state, idempotency_key, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)",
      ).bind("job-clerk-hidden", "org-another-tenant", "clerk-hidden-0001", now, now),
    ]);

    const response = await worker.fetch(
      mcpRequest(token, 13, "tools/call", {
        name: "list_jobs",
        arguments: { limit: 100 },
      }),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const payload = await readMcpResponse(response) as {
      result: { content: Array<{ text: string }> };
    };
    const result = JSON.parse(payload.result.content[0].text) as {
      jobs: Array<{ id: string }>;
    };
    expect(result.jobs.map((job) => job.id)).toEqual(["job-clerk-visible"]);
  });

  it("creates an approval-gated job only for an approved product (Clerk OAuth)", async () => {
    const { token } = await clerkOAuthContext();
    await env.DB.prepare(
      "INSERT INTO products (id, organization_id, source_type, title, description, review_state, created_at, updated_at) VALUES (?, ?, 'user_supplied', 'Approved product', '', 'approved', ?, ?)",
    ).bind("product-clerk-approved", organizationId, now, now).run();

    const response = await worker.fetch(
      mcpRequest(token, 14, "tools/call", {
        name: "request_video_generation",
        arguments: { product_id: "product-clerk-approved", idempotency_key: "clerk-request-0001" },
      }),
      clerkEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const payload = await readMcpResponse(response) as {
      result: { content: Array<{ text: string }> };
    };
    const result = JSON.parse(payload.result.content[0].text) as {
      job: { id: string; state: string };
      idempotent_replay: boolean;
      rendering: string;
    };
    expect(result.job.state).toBe("awaiting_approval");
    expect(result.idempotent_replay).toBe(false);
  });
});

describe("FSMarketing agent token REST API", () => {
  async function clerkAdminContext() {
    const issuer = "https://clerk.fsmarketing.test";
    const authorizedParty = "https://admin.fsmarketing.test";
    const jwksUrl = `${issuer}/${crypto.randomUUID()}/.well-known/jwks.json`;
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const publicJwk = {
      ...await exportJWK(publicKey),
      kid: "fsmarketing-test-key",
      alg: "RS256",
      use: "sig",
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const requestUrl = input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : input;
      if (requestUrl === jwksUrl) return Response.json({ keys: [publicJwk] });
      if (requestUrl.startsWith("https://api.clerk.com/v1/users/")) {
        return Response.json({ public_metadata: {} });
      }
      throw new Error(`Unexpected test fetch: ${requestUrl}`);
    });
    const token = await new SignJWT({
      org_id: organizationId,
      org_role: "org:admin",
      azp: authorizedParty,
    })
      .setProtectedHeader({ alg: "RS256", kid: "fsmarketing-test-key" })
      .setIssuer(issuer)
      .setSubject("user-clerk-admin-test")
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const authenticatedEnv = {
      DB: env.DB,
      ASSETS: env.ASSETS,
      JOB_QUEUE: env.JOB_QUEUE,
      CLERK_ISSUER: issuer,
      CLERK_JWKS_URL: jwksUrl,
      CLERK_SECRET_KEY: "clerk_test_secret",
      CLERK_AUTHORIZED_PARTIES: authorizedParty,
    };
    return { token, authenticatedEnv };
  }

  it("issues, lists, and revokes tokens only once while auditing mutations", async () => {
    const { token: clerkToken, authenticatedEnv } = await clerkAdminContext();
    const createdResponse = await worker.fetch(
      new Request("https://fsmarketing.test/api/v1/agent-tokens", {
        method: "POST",
        headers: { Authorization: `Bearer ${clerkToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          label: "CRUD test token",
          scopes: ["mcp:read", "jobs:read"],
          expires_days: 1,
        }),
      }),
      authenticatedEnv,
      createExecutionContext(),
    );
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as { id: string; token: string };
    expect(created.token).toMatch(/^fsm_[A-Za-z0-9_-]{43}$/);

    const stored = await env.DB.prepare(
      "SELECT token_digest FROM agent_tokens WHERE id = ? AND organization_id = ?",
    ).bind(created.id, organizationId).first<{ token_digest: string }>();
    expect(stored?.token_digest).toBe(await digestAgentToken(created.token));
    expect(stored?.token_digest).not.toBe(created.token);

    const listedResponse = await worker.fetch(
      new Request("https://fsmarketing.test/api/v1/agent-tokens", {
        headers: { Authorization: `Bearer ${clerkToken}` },
      }),
      authenticatedEnv,
      createExecutionContext(),
    );
    expect(listedResponse.status).toBe(200);
    const listed = await listedResponse.json() as {
      tokens: Array<{ id: string; label: string; token?: string }>;
      next_cursor: string | null;
    };
    expect(listed.tokens).toContainEqual(expect.objectContaining({
      id: created.id,
      label: "CRUD test token",
    }));
    expect(listed.tokens[0]).not.toHaveProperty("token");
    expect(listed.next_cursor).toBeNull();

    const revokeRequest = () => worker.fetch(
      new Request(`https://fsmarketing.test/api/v1/agent-tokens/${created.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${clerkToken}` },
      }),
      authenticatedEnv,
      createExecutionContext(),
    );
    const revokedResponse = await revokeRequest();
    expect(revokedResponse.status).toBe(200);
    await expect(revokedResponse.json()).resolves.toMatchObject({
      revoked: true,
      already_revoked: false,
    });

    const repeatedResponse = await revokeRequest();
    await expect(repeatedResponse.json()).resolves.toMatchObject({
      revoked: true,
      already_revoked: true,
    });
    const auditCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_events WHERE organization_id = ? AND target_id = ? AND action = 'agent_token.revoked'",
    ).bind(organizationId, created.id).first<{ count: number }>();
    expect(auditCount?.count).toBe(1);
  });

  it("paginates active tokens independently of newer revoked history", async () => {
    const { token: clerkToken, authenticatedEnv } = await clerkAdminContext();
    for (const [index, createdAt] of [now - 3, now - 2, now - 1].entries()) {
      const raw = `fsm_active_page_${index}`;
      await env.DB.prepare(
        "INSERT INTO agent_tokens (id, organization_id, label, token_digest, scopes_json, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        crypto.randomUUID(),
        organizationId,
        `Active ${index}`,
        await digestAgentToken(raw),
        JSON.stringify(["mcp:read", "jobs:read"]),
        "user-mcp-test",
        createdAt,
        now + 3600,
      ).run();
    }

    const revokedRows = await Promise.all(Array.from({ length: 100 }, async (_, index) =>
      env.DB.prepare(
        "INSERT INTO agent_tokens (id, organization_id, label, token_digest, scopes_json, created_by, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(
        crypto.randomUUID(),
        organizationId,
        `Revoked ${index}`,
        await digestAgentToken(`fsm_revoked_page_${index}`),
        JSON.stringify(["mcp:read", "jobs:read"]),
        "user-mcp-test",
        now + index,
        now + 3600,
        now,
      ),
    ));
    await env.DB.batch(revokedRows);

    const firstPage = await worker.fetch(
      new Request("https://fsmarketing.test/api/v1/agent-tokens?limit=2", {
        headers: { Authorization: `Bearer ${clerkToken}` },
      }),
      authenticatedEnv,
      createExecutionContext(),
    );
    const firstPagePayload = await firstPage.json() as {
      tokens: Array<{ id: string; label: string }>;
      next_cursor: string | null;
    };
    expect(firstPage.status).toBe(200);
    expect(firstPagePayload.tokens.map((item) => item.label)).toEqual(["Active 2", "Active 1"]);
    expect(firstPagePayload.next_cursor).toBeTruthy();

    const secondPage = await worker.fetch(
      new Request(
        `https://fsmarketing.test/api/v1/agent-tokens?limit=2&cursor=${encodeURIComponent(firstPagePayload.next_cursor!)}`,
        { headers: { Authorization: `Bearer ${clerkToken}` } },
      ),
      authenticatedEnv,
      createExecutionContext(),
    );
    const secondPagePayload = await secondPage.json() as {
      tokens: Array<{ id: string; label: string }>;
      next_cursor: string | null;
    };
    expect(secondPage.status).toBe(200);
    expect(secondPagePayload.tokens.map((item) => item.label)).toEqual(["Active 0"]);
    expect(secondPagePayload.next_cursor).toBeNull();
  });
});
