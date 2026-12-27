import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { clerkInstrumentServer } from "@clerk/mcp-tools/fetch";
import { z } from "zod";

export const AGENT_TOKEN_SCOPES = ["mcp:read", "jobs:read", "jobs:create"] as const;
export type AgentTokenScope = (typeof AGENT_TOKEN_SCOPES)[number];

export interface McpServerIdentity {
  organizationId: string;
  scopes: AgentTokenScope[];
}

export interface AgentTokenIdentity {
  id: string;
  organizationId: string;
  label: string;
  createdBy: string;
  scopes: AgentTokenScope[];
}

type CreateJobRecord = (
  db: D1Database,
  organizationId: string,
  productId: string | null,
  idempotencyKey: string,
  now: number,
) => Promise<{ job: { id: string; state: string }; idempotentReplay: boolean; conflict: boolean }>;

function textResult(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function createMcpServer(
  db: D1Database,
  identity: McpServerIdentity,
  createJobRecord: CreateJobRecord,
): McpServer {
  const server = new McpServer({ name: "fsmarketing", version: "0.1.0" });
  clerkInstrumentServer(server);

  const { organizationId, scopes } = identity;

  if (scopes.includes("jobs:read")) {
    server.registerTool(
      "list_jobs",
      {
        description: "List recent video-generation jobs in the authenticated organization.",
        inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      },
      async ({ limit }) => {
        const result = await db.prepare(
          "SELECT id, product_id, state, attempts, error_code, created_at, updated_at FROM jobs WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?",
        ).bind(organizationId, limit ?? 25).all();
        return textResult({ jobs: result.results });
      },
    );

    server.registerTool(
      "get_job",
      {
        description: "Get the status of a video-generation job in the authenticated organization.",
        inputSchema: z.object({ job_id: z.string().trim().min(1).max(128) }),
      },
      async ({ job_id }) => {
        const job = await db.prepare(
          "SELECT id, product_id, state, attempts, error_code, created_at, updated_at FROM jobs WHERE id = ? AND organization_id = ?",
        ).bind(job_id, organizationId).first();
        return job
          ? textResult({ job })
          : textResult({ error: "job_not_found" }, true);
      },
    );
  }

  if (scopes.includes("jobs:create")) {
    server.registerTool(
      "request_video_generation",
      {
        description: "Request a video-generation job for an approved product. A human must approve it; rendering remains paused until the remote renderer is configured.",
        inputSchema: z.object({
          product_id: z.string().trim().min(1).max(128),
          idempotency_key: z.string().trim().min(8).max(128),
        }),
      },
      async ({ product_id, idempotency_key }) => {
        const product = await db.prepare(
          "SELECT id, review_state FROM products WHERE id = ? AND organization_id = ?",
        ).bind(product_id, organizationId).first<{ id: string; review_state: string }>();
        if (!product) return textResult({ error: "product_not_found" }, true);
        if (product.review_state !== "approved") {
          return textResult({ error: "product_needs_review", review_state: product.review_state }, true);
        }

        const created = await createJobRecord(
          db,
          organizationId,
          product.id,
          idempotency_key,
          Math.floor(Date.now() / 1000),
        );
        if (created.conflict) return textResult({ error: "idempotency_key_conflict" }, true);
        return textResult({
          job: created.job,
          idempotent_replay: created.idempotentReplay,
          rendering: "paused",
          next_step: created.job.state === "awaiting_approval"
            ? "An owner/admin must approve this job. Rendering is unavailable until the remote renderer is configured."
            : `The job is ${created.job.state}. Rendering is unavailable until the remote renderer is configured.`,
        });
      },
    );
  }

  return server;
}

export function createMcpRequestHandler(
  db: D1Database,
  identity: McpServerIdentity,
  createJobRecord: CreateJobRecord,
) {
  return createMcpHandler(() => createMcpServer(db, identity, createJobRecord), {
    route: "/mcp",
    corsOptions: false,
    legacy: "stateless",
  });
}
