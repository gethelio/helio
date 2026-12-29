import { Hono } from 'hono'
import type { Context } from 'hono'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import type { GovernanceService } from './governance-service.js'
import { isMalformedName, MAX_TOOL_NAME_LENGTH } from '../mcp/tool-name.js'
import { canonicalize } from '../util/canonical-json.js'
import { formatZodErrors } from '../util/format-zod-errors.js'

// ---------------------------------------------------------------------------
// Request schemas (issue #12). snake_case crosses the wire; the contract is
// framework-neutral — no adapter-specific field names or enums.
// ---------------------------------------------------------------------------

const originSchema = z
  .string()
  .regex(/^[a-z0-9_-]{1,64}$/, 'origin must match ^[a-z0-9_-]{1,64}$')
  .default('sideband')

// Reserved keys that have their own audit column (currently `agent_id`) are rejected
// at the service layer (GovernanceService.evaluate/installScan), which also covers
// direct embedders — so there is intentionally no route-level guard here.
const metadataSchema = z.record(z.string(), z.unknown()).nullish()

/** A tool or package name: matched against operator globs, and stored. */
const nameSchema = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((name) => !isMalformedName(name), {
      message: 'must not contain control characters, outer whitespace, or . and .. segments',
    })

const toolDefinitionSchema = z.object({
  // Stored verbatim in pending entries and audit rows; capped so a
  // caller-minted name cannot inflate the pending-entry footprint.
  name: nameSchema(256),
  description: z.string().optional(),
  input_schema: z.unknown().optional(),
  output_schema: z.unknown().optional(),
  title: z.string().optional(),
  annotations: z.record(z.string(), z.unknown()).optional(),
})

const evaluateBody = z.object({
  origin: originSchema,
  adapter_version: z.string().max(64).optional(),
  // Stored in pending entries and limit bucket keys; capped (like origin and
  // adapter_version) so caller-minted ids cannot inflate memory unaccounted.
  agent_id: z.string().max(128).nullish(),
  session_id: z.string().max(256).nullish(),
  tool: toolDefinitionSchema,
  arguments: z.record(z.string(), z.unknown()).optional(),
  metadata: metadataSchema,
})

const installScanBody = z.object({
  origin: originSchema,
  agent_id: z.string().max(128).nullish(),
  session_id: z.string().max(256).nullish(),
  package: z.object({
    // Matched against operator globs and stored, like a tool name.
    name: nameSchema(MAX_TOOL_NAME_LENGTH),
    version: z.string().optional(),
    source: z.string().max(64).optional(),
    spec: z.string().optional(),
    url: z.string().optional(),
  }),
  metadata: metadataSchema,
})

const evidenceEntrySchema = z.object({
  evidence_key: z.string().min(1),
  evidence_data: z.unknown().refine((v) => v !== undefined, { message: 'Required' }),
  ttl_seconds: z.number().int().positive().optional(),
})

const auditBody = z.object({
  evaluation_id: z.string().min(1),
  status: z.enum(['success', 'error', 'not_executed']),
  error: z.string().optional(),
  duration_ms: z.number().optional(),
  result: z.unknown().optional(),
  actual_amount: z.number().optional(),
  // No `.max()` / size refinement here on purpose (issue #11): caps are
  // enforced per-entry in GovernanceService.populateEvidence as soft-drops, so
  // an over-cap entry never 400s away the audit row for a call that already ran.
  evidence: z.array(evidenceEntrySchema).optional(),
})

const resolveBody = z.object({
  resolution: z.enum(['approved', 'denied', 'timeout', 'cancelled']),
  resolved_by: z.string().optional(),
  reason: z.string().optional(),
  scope: z.enum(['once', 'always']).optional(),
})

/** Max serialized size of the `metadata` object. */
const MAX_METADATA_BYTES = 4 * 1_024

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

/**
 * Build the Hono sub-app for the four sideband governance endpoints
 * (issue #12). Mounted at the sideband root by `createSidebandApp`; the
 * adapter-token bearer guard and Origin/body-size middleware are applied
 * there. When `service` is undefined, every route returns 503 so the routes
 * exist (and document themselves) even in evidence-only deployments.
 */
export function createGovernanceApp(service: GovernanceService | undefined): Hono {
  const app = new Hono()

  const unavailable = () => ({ error: 'governance_unavailable' }) as const

  app.post('/evaluate', async (c) => {
    if (!service) return c.json(unavailable(), 503)
    const parsed = await parseJson(c)
    if ('error' in parsed) return c.json(parsed.error, 400)
    const result = evaluateBody.safeParse(parsed.body)
    if (!result.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(result.error) }, 400)
    }
    if (metadataTooLarge(result.data.metadata)) {
      return c.json({ error: 'metadata_too_large' }, 413)
    }
    const r = service.evaluate({
      origin: result.data.origin,
      adapter_version: result.data.adapter_version,
      agent_id: result.data.agent_id ?? null,
      session_id: result.data.session_id ?? null,
      tool: result.data.tool,
      arguments: result.data.arguments,
      metadata: result.data.metadata ?? null,
    })
    return c.json(r.body, asStatus(r.status))
  })

  app.post('/audit', async (c) => {
    if (!service) return c.json(unavailable(), 503)
    const parsed = await parseJson(c)
    if ('error' in parsed) return c.json(parsed.error, 400)
    const result = auditBody.safeParse(parsed.body)
    if (!result.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(result.error) }, 400)
    }
    const hash = auditPayloadHash(result.data)
    const r = service.audit(result.data, hash)
    return c.json(r.body, asStatus(r.status))
  })

  app.post('/install-scan', async (c) => {
    if (!service) return c.json(unavailable(), 503)
    const parsed = await parseJson(c)
    if ('error' in parsed) return c.json(parsed.error, 400)
    const result = installScanBody.safeParse(parsed.body)
    if (!result.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(result.error) }, 400)
    }
    if (metadataTooLarge(result.data.metadata)) {
      return c.json({ error: 'metadata_too_large' }, 413)
    }
    const r = service.installScan({
      origin: result.data.origin,
      agent_id: result.data.agent_id ?? null,
      session_id: result.data.session_id ?? null,
      package: result.data.package,
      metadata: result.data.metadata ?? null,
    })
    return c.json(r.body, asStatus(r.status))
  })

  app.post('/approval/:id/resolve', async (c) => {
    if (!service) return c.json(unavailable(), 503)
    const parsed = await parseJson(c)
    if ('error' in parsed) return c.json(parsed.error, 400)
    const result = resolveBody.safeParse(parsed.body)
    if (!result.success) {
      return c.json({ error: 'Validation error', details: formatZodErrors(result.error) }, 400)
    }
    if (
      (result.data.resolution === 'approved' || result.data.resolution === 'denied') &&
      !result.data.resolved_by
    ) {
      return c.json({ error: 'resolved_by is required for approved/denied' }, 400)
    }
    const r = service.resolveApproval(c.req.param('id'), result.data)
    return c.json(r.body, asStatus(r.status))
  })

  return app
}

/** Path prefixes that the adapter-token guard (not the SDK token) protects. */
export function isGovernancePath(path: string): boolean {
  return (
    path === '/evaluate' ||
    path === '/audit' ||
    path === '/install-scan' ||
    path.startsWith('/approval/')
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function parseJson(c: Context): Promise<{ body: unknown } | { error: { error: string } }> {
  try {
    return { body: await c.req.json() }
  } catch {
    return { error: { error: 'Invalid JSON' } }
  }
}

function metadataTooLarge(metadata: Record<string, unknown> | null | undefined): boolean {
  if (metadata == null) return false
  return Buffer.byteLength(canonicalize(metadata), 'utf8') > MAX_METADATA_BYTES
}

/**
 * SHA-256 over the canonical JSON of the semantic /audit fields. Key
 * order, whitespace, and omitted-vs-default fields cannot produce spurious
 * idempotency conflicts; a retry that recomputes duration_ms is an adapter bug
 * and correctly surfaces as a conflict.
 */
function auditPayloadHash(data: z.infer<typeof auditBody>): string {
  const semantic = {
    status: data.status,
    error: data.error ?? null,
    duration_ms: data.duration_ms ?? null,
    result: data.result ?? null,
    actual_amount: data.actual_amount ?? null,
    evidence: canonicalEvidence(data.evidence),
  }
  return createHash('sha256').update(canonicalize(semantic)).digest('hex')
}

/**
 * Order-independent canonical form of the submitted evidence array, for the
 * idempotency hash (issue #11). Entries are normalized (defaults
 * filled) and sorted by their full canonical tuple — `(evidence_key,
 * evidence_data, ttl_seconds)` — so a retry that sends the same facts in a
 * different array order hashes identically, while any divergence in key, data,
 * or ttl is a `409 evaluation_conflict`. Hashes the *submitted* payload, so the
 * result is independent of which entries the service later soft-drops.
 */
function canonicalEvidence(evidence: z.infer<typeof auditBody>['evidence']): unknown {
  if (!evidence || evidence.length === 0) return null
  return evidence
    .map((e) => ({
      evidence_key: e.evidence_key,
      evidence_data: e.evidence_data ?? null,
      ttl_seconds: e.ttl_seconds ?? null,
    }))
    .map((norm) => ({ sortKey: canonicalize(norm), norm }))
    .sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0))
    .map((x) => x.norm)
}

/** Narrow a numeric status to Hono's accepted status type. */
function asStatus(status: number): 200 | 201 | 400 | 404 | 409 | 413 | 503 {
  return status as 200 | 201 | 400 | 404 | 409 | 413 | 503
}
