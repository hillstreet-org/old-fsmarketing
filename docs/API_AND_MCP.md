# FSMarketing REST API and MCP

This document describes the Cloudflare Worker API and agent access. As of 2026-12-28, `fsmarketing-api` is deployed in production and its `/health` endpoint returned HTTP 200 on both `https://api.fsmarketing.pro/health` and `https://fsmarketing.pro/health`. This confirms Worker health and routing only; it does not mean video rendering or social publishing is operational.

## Endpoints

Production endpoints:

- REST base (canonical after this PR is deployed): `https://api.fsmarketing.pro/v1`
- Legacy REST base (currently live): `https://api.fsmarketing.pro/api/v1`
- MCP: `https://mcp.fsmarketing.pro/mcp`
- Health: `https://api.fsmarketing.pro/health`

This PR adds an API-hostname-only `/v1/*` alias to the existing `/api/v1/*` handlers. The legacy prefix remains supported for existing clients, including the public landing page's root-domain `/api/v1/products` link. No existing route is removed. Until this PR is merged and deployed, production continues to return 404 for `api.fsmarketing.pro/v1/*`.

Production smoke on 2026-12-29: the health endpoint returned HTTP 200, the MCP protected-resource metadata endpoint returned HTTP 200, and an unauthenticated MCP initialize returned HTTP 401. This confirms routing and unauthenticated access control only; an authenticated production OAuth tool call is still pending.

The Cloudflare Worker is attached to the production custom domains `fsmarketing.pro`, `www.fsmarketing.pro`, `app.fsmarketing.pro`, `api.fsmarketing.pro`, and `mcp.fsmarketing.pro`. The production health checks above returned the Worker response. Do not assume the legacy Railway FastAPI `/create` or `/mcp` routes are reachable through those hostnames; the Cloudflare Worker currently owns the configured custom-domain routing. The legacy Railway renderer remains a separate service and has not been verified as the active public renderer.

## Agent tokens

An existing Clerk owner/admin creates tokens with `POST /v1/agent-tokens` using their Clerk bearer session:

```json
{
  "label": "Copilot agent",
  "scopes": ["mcp:read", "jobs:read", "jobs:create"],
  "expires_days": 30
}
```

Supported scopes are `mcp:read`, `jobs:read`, and `jobs:create`. A token must include `mcp:read` and at least one job scope. The raw token is returned once; only its SHA-256 digest is stored in D1. `GET /v1/agent-tokens` lists active-token metadata by default; use `include_history=true` to include revoked and expired records. Results are paginated with `limit` (1–100) and the returned `next_cursor`. `DELETE /v1/agent-tokens/{id}` revokes a token. Token creation and first-time revocation are organization-scoped and audited; listing and repeat revocation are not mutations and do not create audit events.

Use the token as `Authorization: Bearer <token>`. REST agent tokens are limited to `GET /v1/jobs`, `GET /v1/jobs/{id}`, and `POST /v1/jobs`; all other REST operations require an authorized Clerk session.

## MCP tools

Connect an MCP client to `<worker-url>/mcp` using the same bearer token over Streamable HTTP:

- `list_jobs` and `get_job` require `jobs:read`.
- `request_video_generation` requires `jobs:create`, an approved `product_id`, and an `idempotency_key`. Reusing a key for a different product returns `idempotency_key_conflict`; replaying the same request reports the saved job state.

Job requests are tenant-scoped and remain `awaiting_approval` until a human owner/admin approves them. The remote renderer is not configured; the queue consumer remains fail-closed and no MCP tool claims that a video has been rendered.

The endpoint is stateless, uses the Cloudflare Agents SDK MCP handler, and disables browser CORS. Do not put agent tokens in source control, client bundles, workflow inputs, or logs.

## Verification and deployment gates

Local validation:

```bash
cd cloudflare
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

Production verification on 2026-12-28: the existing `fsmarketing-db` migration ledger contains `0001_initial`, `0002_products_catalog_index`, `0003_agent_tokens`, and `0004_jobs_model`; the `jobs.model` column and `idx_jobs_model` index were verified. No new D1 database was created. The account currently has ten D1 databases and no dedicated FSMarketing staging D1, so staging must not borrow another project's database. The production API Worker has no encrypted secret bindings for `CLERK_SECRET_KEY` and `LANGFUSE_SECRET_KEY`; those values are currently plain-text Worker bindings. Convert them to encrypted Worker secrets before any further production code deployment. Do not deploy the current Wrangler config as-is: its blank secret placeholders could overwrite the live values. Video rendering remains paused until a free, quota-verified remote renderer and callback path pass staging tests.
