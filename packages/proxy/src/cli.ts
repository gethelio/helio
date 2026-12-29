/* eslint-disable no-console -- CLI entry point, console is the intended output */
import { Command } from 'commander'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VERSION } from './version.js'
import {
  loadConfig,
  loadConfigWithMeta,
  parseConfigSource,
  readConfigSource,
  ConfigError,
  EnvVarUnsetError,
  ConfigWatcher,
  PolicyReloadRejectedError,
  readConfigPin,
  isNamedConfig,
  largestMaxResponse,
} from './config/index.js'
import type { ConfigSource } from './config/index.js'
import { durationSchema } from './config/schema.js'
import type { HelioConfig, SingularHelioConfig } from './config/index.js'
import { DEFAULT_REARM_INTERVAL_MS } from './config/watcher.js'
import { findUnroutableApprovalReferences } from './config/reload-boundary.js'
import { secretDigest } from './auth/bearer.js'
import {
  SANDBOX_DEFAULT_DIR,
  SANDBOX_FILES,
  renderSandboxCompose,
  renderSandboxConfig,
  renderSandboxReadme,
  sandboxImageTag,
} from './sandbox-scaffold.js'
import {
  DEMO_AUDIT_FILE,
  DEMO_CONFIG_FILE,
  DEMO_DEFAULT_DIR,
  DEMO_UPSTREAM_FILE,
} from './demo/corpus.js'
import { DEMO_DEFAULT_PORTS } from './demo/config.js'
import { demoAnnotationSource } from './demo/annotations.js'
import { parseDemoBase, seedDemoDirectory } from './demo/seed.js'
import { cannotWriteFrom, cannotWriteLine, writeOrRefuse } from './util/write-or-refuse.js'
import {
  BACKUP_SUFFIX,
  MANIFEST_FILE,
  PROJECT_CLIENT_FILES,
  TEMP_SUFFIX,
  adoptServers,
  backupFile,
  classifyClientPath,
  detectClientConfigs,
  readManifest,
  restoreBackups,
  writeFileAtomic,
  writeManifest,
} from './client-adopt.js'
import type { ClientFormat, ClientSource, Manifest } from './client-adopt.js'
import type { Hono } from 'hono'
import { createApp, createMultiApp, startServer, startSidebandServer } from './server.js'
import { applyReloadedPolicy } from './reload-fanout.js'
import { createForwarderFromConfig } from './cli-forwarder.js'
import { ResponseBudget } from './upstream/response-budget.js'
import yaml from 'js-yaml'
import { classifyUpstreamArgument, resolveScanTarget, scanNeedsConfig } from './scan/target.js'
import type { ScanConfigInput, ScanTarget } from './scan/target.js'
import { runScan } from './scan/run.js'
import type { ScanPolicyInput } from './scan/run.js'
import { renderScanTemplate, writeScaffold } from './scan/scaffold.js'
import type { BuiltForwarder } from './cli-forwarder.js'
import type { McpForwarder } from './mcp/types.js'
import { compilePolicies, PolicyParseError } from './policy/index.js'
import type { CompiledPolicy, CompilePoliciesResult } from './policy/index.js'
import { GovernedForwarder } from './policy/governed-forwarder.js'
import type { GovernedForwarderOptions } from './policy/governed-forwarder.js'
import { compileSessionIdentity } from './mcp/session-resolver.js'
import { startAnnotationPrimeLoop } from './policy/annotation-prime-loop.js'
import type { AnnotationPrimeController } from './policy/annotation-prime-loop.js'
import { classifyLiveSurface, formatCoverageLine, formatSurfaceLine } from './policy/surface.js'
import type { SurfaceDoor } from './policy/surface.js'
import {
  buildPolicyStatus,
  DEFAULT_STATUS_WINDOW,
  evaluateReadiness,
  formatReadinessLine,
  parseStatusWindow,
  renderPolicyStatusText,
} from './policy/status.js'
import type { PolicyStatusReport } from './policy/status.js'
import { fetchPolicyStatus } from './policy/status-fetch.js'
import { buildActivationReport, renderActivationText, windowSince } from './report/activation.js'
import type { ConfigFileVsLastPolicyWrite, SnapshotAbsentReason } from './report/activation.js'
import {
  buildSimulationReport,
  renderSimulationText,
  shortestUniquePrefixes,
} from './report/simulation.js'
import type { SimulationEpochSelector, SimulationReportInput } from './report/simulation.js'
import type {
  ActivationTimeline,
  ActivationWindow,
  PersistedSummary,
  ReplayFilters,
} from './audit/types.js'
import {
  buildPolicySimulationRecord,
  writePolicySimulationRecord,
} from './audit/policy-simulation.js'
import type { PolicySimulationEvidence } from './audit/policy-simulation.js'
import { simulatePolicy, trailAnnotationSource } from './policy/simulate/index.js'
import type {
  PolicySimulationCandidate,
  PolicySimulationEpochSelector,
} from './policy/simulate/index.js'
import {
  AuditStore,
  AuditWriter,
  EXPORT_MAX_RECORDS,
  buildHeaderMismatchAuditRecord,
  buildKillSwitchRecord,
  buildPolicyReloadRecord,
} from './audit/index.js'
import { KILL_SWITCH_ENV, KillSwitch, readKillSwitchEnv } from './kill-switch/state.js'
import {
  MarkerPoller,
  markerNote,
  markerPathFor,
  removeMarker,
  writeMarker,
} from './kill-switch/marker.js'
import { formatUtcMinute } from './util/format-time.js'
import { EvidenceStore, createSidebandApp } from './evidence/index.js'
import { GovernanceService } from './sideband/governance-service.js'
import {
  ApprovalQueue,
  ApprovalRouter,
  createChannels,
  createSlackActionApp,
} from './approval/index.js'
import { RateLimiter } from './policy/index.js'
import { SpendLimiter } from './policy/index.js'
import {
  BudgetEngine,
  BudgetLedger,
  BudgetParseError,
  budgetEventsToCsv,
  compileBudgets,
} from './budget/index.js'
import type { CompiledBudget } from './budget/index.js'
import { ToolBaselineStore } from './baseline/store.js'
import type { BaselinePersistence } from './baseline/store.js'
import { fetchBaselines, postBaselineAccept } from './baseline/client.js'
import type { BaselineListDoorBody, BaselineListEntryBody } from './baseline/client.js'
import { helioLogTag } from './util/log-label.js'
import { parseDuration } from './config/schema.js'
import {
  createDashboardAppWithLifecycle,
  DashboardEventBus,
  dashboardEventCallbacks,
} from './dashboard/index.js'
import type { AuditRecord } from './audit/index.js'
import { CSV_HEADERS, csvEscape } from './audit/csv.js'
import type { ServerHandle } from './server.js'
import {
  warnIfWebhookChannelUnreachable,
  warnIfSdkSidebandExposed,
  warnIfDashboardOpenMode,
  warnIfNoEnforcement,
  enforcesNothing,
  warnIfBudgetWindowExceedsRetention,
  warnIfHeapSmall,
  warnIfManyUpstreams,
  warnIfStdioUrlIgnored,
  warnIfDashboardSecretLiteral,
  warnIfConfigWritableByProxyUser,
} from './startup-warnings.js'
import { closeResources } from './shutdown.js'
import { drainForCrash, registerCrashDrainHook } from './crash-drain.js'
import { StartupError } from './startup-error.js'

// ---------------------------------------------------------------------------
// Process-level error handlers — ensure crashes are logged, and let every
// registered crash-drain hook (audit writer, etc.) flush before exit so the
// enforcement trail survives an unhandled rejection or an uncaught exception.
// ---------------------------------------------------------------------------

/** Upper bound on how long the crash drain can run before we give up and
 *  exit anyway. Bounds the worst case if a future hook hangs. */
const CRASH_DRAIN_TIMEOUT_MS = 2_000

function exitAfterDrain(): void {
  const watchdog = new Promise<void>((resolve) => {
    setTimeout(resolve, CRASH_DRAIN_TIMEOUT_MS).unref()
  })
  void Promise.race([drainForCrash(), watchdog]).finally(() => {
    process.exit(1)
  })
}

process.on('unhandledRejection', (reason) => {
  console.error('[helio] Unhandled promise rejection:', reason)
  exitAfterDrain()
})

process.on('uncaughtException', (err) => {
  console.error('[helio] Uncaught exception:', err)
  exitAfterDrain()
})

const DEFAULT_CONFIG_PATH = 'helio.yaml'
const SHUTDOWN_TIMEOUT_MS = 5_000
const BUNDLED_DASHBOARD_ASSETS_DIR = 'dashboard-assets'
// Test hook to simulate missing bundled assets without mutating dist/ on disk.
const DASHBOARD_ASSETS_TEST_OVERRIDE_ENV = 'HELIO_DASHBOARD_ASSETS_DIR_TEST_OVERRIDE'
const DASHBOARD_ASSETS_RECOVERY_MESSAGE_FOR_START =
  'Run "pnpm --filter @gethelio/proxy build" before starting Helio. ' +
  'If you installed @gethelio/proxy from npm and see this, please file a bug - bundled assets should always be present.'
const DASHBOARD_ASSETS_RECOVERY_MESSAGE_FOR_VALIDATE =
  'Run "pnpm --filter @gethelio/proxy build" before validating. ' +
  'If you installed @gethelio/proxy from npm and see this, please file a bug - bundled assets should always be present.'

function resolveDashboardAssetsDir(): string {
  const isVitestRuntime =
    process.env['VITEST'] === 'true' || typeof process.env['VITEST_WORKER_ID'] === 'string'
  const override = process.env[DASHBOARD_ASSETS_TEST_OVERRIDE_ENV]
  if (isVitestRuntime && override && override.trim().length > 0) {
    return override
  }
  const distDir = dirname(fileURLToPath(import.meta.url))
  return resolve(distDir, BUNDLED_DASHBOARD_ASSETS_DIR)
}

function getBundledDashboardDistPath(): string | null {
  const assetsDir = resolveDashboardAssetsDir()
  const indexPath = resolve(assetsDir, 'index.html')
  const assetsSubdirPath = resolve(assetsDir, 'assets')
  return existsSync(indexPath) && existsSync(assetsSubdirPath) ? assetsDir : null
}

// ---------------------------------------------------------------------------
// Config template for `helio init`
// ---------------------------------------------------------------------------

// The bytes `helio init` writes are pinned by
// src/__tests__/fixtures/init-template.yaml (the api_secret line masked on
// both sides). Any edit to this template updates that fixture in the same
// commit. `helio scan --write` renders its own text in scan/scaffold.ts and
// shares nothing here but the section order.
function renderConfigTemplate(apiSecretDigest: string): string {
  return `# Helio MCP Governance Proxy configuration
# Docs: https://github.com/gethelio/helio

version: "1"

upstream:
  # URL of the upstream MCP server
  url: "http://localhost:8080/mcp"
  # Transport: streamable-http (default), sse, or stdio
  transport: streamable-http
#   headers:
#     Authorization: "Bearer \${UPSTREAM_TOKEN}"

# Multiple named upstreams (multi-upstream mode) replace \`upstream:\` —
# set exactly one of the two. See docs/configuration.md.
# upstreams:
#   - name: files
#     url: "http://localhost:8081/mcp"

# listen:
#   port: 3000
#   host: 127.0.0.1

# environment: production

# session:
#   identity: # ordered; first match wins
#     - source: header
#       name: x-helio-session-id
#     - source: legacy_header # verbatim Mcp-Session-Id (deprecation window)
#   on_unresolved: deny # deny | anonymous

# policies:
#   default: allow
#   dry_run: false
#   rules: []

# budgets:
#   # One depleting pot shared by every tool that spends.
#   - name: agent-payments
#     limit: 50
#     currency: USD
#     window: session
#     key: session
#     on_exceed: deny # or require_approval for a break-glass ticket
#     contributors:
#       - match:
#           tool: 'stripe_*'
#         field: '$.amount'
#       - match:
#           tool: 'paypal_*'
#         field: '$.total'

# approval:
#   timeout: 300s
#   default_on_timeout: deny
#   channels: []

# audit:
#   storage: sqlite
#   path: ./helio-audit.db
#   retention: 90d
#   include_responses: true

# Operator dashboard + approval REST API. Bound to 127.0.0.1 by default. Do
# not change to 0.0.0.0 without putting an authenticating reverse proxy in
# front. dashboard.api_secret holds the SHA-256 digest of the dashboard
# secret, never the secret itself: log in to the dashboard and authenticate
# sideband API clients with the secret that \`helio init\` printed once. To
# rotate, run \`helio secret\`, paste the new digest here, and restart the
# proxy; active dashboard sessions are invalidated. A plaintext value is
# still accepted.
dashboard:
  enabled: true
  port: 3100
  host: 127.0.0.1
  api_secret: "${apiSecretDigest}"

# sdk:
#   enabled: false
#   port: 3200
#   host: 127.0.0.1
# When enabled, the proxy generates a per-boot Bearer token and prints it
# to stderr. Pass HELIO_SDK_TOKEN to your SDK clients, or pre-set it in
# the proxy's environment for a stable cross-restart value.
`
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * Print a ConfigError's per-field detail lines. Every surface that reports a
 * config failure (start, validate, export, hot reload) goes through this so
 * the offending path is always named, in one format.
 */
function printConfigErrorDetails(error: ConfigError, prefix = ''): void {
  if (!error.details) return
  for (const detail of error.details) {
    console.error(`${prefix}  ${detail.path}: ${detail.message}`)
  }
}

/**
 * The one line for a config that loaded but did not compile: a policy
 * rule or a budget whose glob or regex was rejected. Both `validate`
 * and `start` print it, so the two surfaces cannot drift (issue #195).
 * Returns undefined for anything that is not a compile failure.
 */
function compileFailureLine(err: unknown): string | undefined {
  if (err instanceof PolicyParseError) return `Invalid policy: ${err.message}`
  if (err instanceof BudgetParseError) return `Invalid budget: ${err.message}`
  return undefined
}

/**
 * A command that loads the config only to reach something else: its name as
 * the operator typed it, and whether it presents `dashboard.api_secret` to
 * the running proxy (so an unset secret placeholder can say which secret to
 * export).
 */
interface ConfigReader {
  readonly command: string
  readonly presentsSecret: boolean
}

/**
 * Load the config for a command that reads it only to reach something else
 * (the audit database, the running proxy). An unset `${VAR}` placeholder is
 * one line naming the variable, the field that reads it and the action; any
 * other ConfigError prints as start does. Either way the process exits 1
 * before the command opens or connects to anything (issue #415).
 */
async function loadConfigForReader(configPath: string, reader: ConfigReader): Promise<HelioConfig> {
  try {
    return await loadConfig(configPath)
  } catch (err) {
    exitOnReaderConfigError(err, configPath, reader)
  }
}

/**
 * The reader commands' one exit for a config that did not load: an unset
 * placeholder names the variable, the field and the action; any other
 * ConfigError prints as start does; anything else keeps the crash path.
 */
function exitOnReaderConfigError(err: unknown, configPath: string, reader: ConfigReader): never {
  if (err instanceof EnvVarUnsetError) {
    console.error(envVarUnsetLine(err, configPath, reader))
    process.exit(1)
  }
  if (err instanceof ConfigError) {
    console.error(`Error: ${err.message}`)
    printConfigErrorDetails(err)
    process.exit(1)
  }
  throw err
}

/**
 * The one line a reader command prints for an unset placeholder. The two
 * commands that present the dashboard secret say which value to export when
 * that is the field; every other field, on every reader, gets the line that
 * says why a variable the command never uses still blocks it, and claims
 * nothing about the value.
 */
function envVarUnsetLine(err: EnvVarUnsetError, configPath: string, reader: ConfigReader): string {
  const lead = `Error: ${err.variable} is not set and ${configPath} reads ${err.path} from it.`
  if (reader.presentsSecret && err.path === 'dashboard.api_secret') {
    return (
      `${lead} Export it to the secret helio init printed (or the value you exported ` +
      `before helio start) and rerun ${reader.command}.`
    )
  }
  return (
    `${lead} ${reader.command} loads the whole file before it reads anything; ` +
    `export ${err.variable} and rerun.`
  )
}

/**
 * The one diagnosis for an audit.path the store could not open because of
 * where it points: its directory must exist, be a directory, and be
 * searchable, the path itself must not be a directory, and when the
 * file does not exist yet the directory must be writable so it can be
 * created (issue #388). Returned without a prefix: start and export
 * throw it as an `Invalid config:` StartupError, because they run where
 * the directory has to be; validate prints it as a `Warning:` and still
 * accepts the file, because it is run on hosts that will not run start
 * (a config for a container, or for a service account's directory). One
 * body, so the surfaces cannot drift. The directory is named resolved,
 * because a relative path resolves against the working directory, not
 * the config file. Nothing else is checked: a read-only file still
 * exports, and an existing database only needs directory write for
 * sidecars that are not already there, so SQLite keeps the last word on
 * an existing file. `:memory:` has no directory.
 */
function auditPathProblem(auditPath: string): string | undefined {
  if (auditPath === ':memory:') return undefined
  const file = resolve(auditPath)
  const dir = dirname(file)
  const prefix = 'audit.path:'
  const errnoCode = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? 'unknown error'
  let dirStat: Stats
  try {
    dirStat = statSync(dir)
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'ENOENT') return `${prefix} directory ${dir} does not exist`
    if (code === 'ENOTDIR') return `${prefix} ${dir} is not a directory`
    return `${prefix} directory ${dir} cannot be accessed (${code})`
  }
  if (!dirStat.isDirectory()) return `${prefix} ${dir} is not a directory`
  let fileStat: Stats | undefined
  try {
    fileStat = statSync(file, { throwIfNoEntry: false })
  } catch (err) {
    // throwIfNoEntry suppresses ENOENT only; a directory this process
    // cannot search throws EACCES here after the checks above passed.
    return `${prefix} ${file} cannot be accessed (${errnoCode(err)})`
  }
  if (fileStat?.isDirectory()) return `${prefix} ${file} is a directory, not a file`
  if (fileStat === undefined) {
    try {
      accessSync(dir, constants.W_OK)
    } catch {
      return `${prefix} directory ${dir} is not writable by this user`
    }
  }
  return undefined
}

/**
 * Phase 1 of per-upstream stack assembly: build and connect the transport
 * forwarder for one upstream section. Kept separate from governUpstream so
 * every upstream connects before any shared service is constructed — a bad
 * upstream fails boot without side effects (no audit DB is created).
 */
async function connectUpstream(
  upstream: SingularHelioConfig['upstream'],
  upstreamName: string | undefined,
  responseBudget: ResponseBudget,
): Promise<BuiltForwarder> {
  try {
    return await createForwarderFromConfig({ upstream }, upstreamName, { responseBudget })
  } catch (err) {
    // A connect failure is a diagnosed boot failure, not a crash (#233). A
    // named entry's failure names the entry; singular mode prints the
    // underlying message ALONE — no name is ever minted for it.
    const message = err instanceof Error ? err.message : String(err)
    throw new StartupError(
      upstreamName === undefined ? message : `upstream "${upstreamName}": ${message}`,
    )
  }
}

/**
 * Close every connected door while aborting startup. Best effort: a close
 * failure is logged and never thrown, so the abort's own diagnosis stays
 * the last word.
 */
async function closeDoorsBestEffort(
  doors: ReadonlyArray<{ close?: () => Promise<void> }>,
): Promise<void> {
  for (const door of doors) {
    try {
      await door.close?.()
    } catch (closeErr) {
      console.error(
        `[helio] Ignoring a forwarder close failure while aborting startup: ${String(closeErr)}`,
      )
    }
  }
}

/** The config paths of the three ports `helio start` binds. */
type PortSetting = 'listen.port' | 'sdk.port' | 'dashboard.port'

/**
 * The operator line for a port that could not be bound (#375). Names the
 * setting the port came from, the configured host, the port, and the code,
 * and says which file to change: `configPath` is the file this boot loaded,
 * printed as given. A held port gets its own sentence; every other bind
 * error quotes Node's message.
 */
function listenFailureMessage(
  setting: PortSetting,
  host: string,
  port: number,
  configPath: string,
  err: unknown,
): string {
  const bindError =
    err instanceof Error
      ? (err as Error & { code?: string; address?: string; port?: number })
      : undefined
  if (bindError?.code === 'EADDRINUSE') {
    // A named host resolves to an address Node reports; say so when it is
    // not the configured host verbatim (`localhost` resolved to `::1`).
    const resolved =
      bindError.address !== undefined && bindError.address !== host
        ? ` at ${bindError.address}:${String(bindError.port ?? port)}`
        : ''
    return (
      `${setting} ${String(port)} is already in use on ${host} (EADDRINUSE${resolved}). ` +
      `Stop the process holding it, or set ${setting} in ${configPath} to a free port.`
    )
  }
  const hostSetting = setting.replace(/\.port$/, '.host')
  const detail = bindError ? bindError.message : String(err)
  return (
    `${setting} ${String(port)} on ${host} cannot be bound: ${detail}. ` +
    `Check ${hostSetting} and ${setting} in ${configPath}.`
  )
}

/** One governed upstream stack: the forwarder wrapped in governance plus
 *  its running annotation prime loop. */
interface UpstreamStack {
  readonly governedForwarder: GovernedForwarder
  readonly annotationPrime: AnnotationPrimeController
}

/**
 * Phase 2 of per-upstream stack assembly: wrap a connected forwarder with
 * governance and start its annotation prime loop. Runs after the shared
 * services exist; `governance` carries the services every stack shares.
 */
async function governUpstream(options: {
  forwarder: McpForwarder
  policy: CompiledPolicy
  governance: GovernedForwarderOptions
  upstreamName?: string
  /** The audit database path, named on the restore line. */
  auditPath: string
}): Promise<UpstreamStack> {
  const governedForwarder = new GovernedForwarder(options.forwarder, options.policy, {
    ...options.governance,
    upstreamName: options.upstreamName,
  })
  // Persisted baselines (issue #60) load before the prime loop starts, so
  // the first live list is compared against them. Zero without a store.
  const restored = governedForwarder.restoreBaselines()
  if (restored > 0) {
    console.error(
      `${helioLogTag(options.upstreamName)} Tool baselines restored: ${String(restored)} for ` +
        `${options.upstreamName ?? 'the upstream'} from ${basename(options.auditPath)}`,
    )
  }
  const annotationPrime = await startAnnotationPrimeLoop(
    governedForwarder,
    options.policy.toolRevalidation,
    options.upstreamName,
  )
  return { governedForwarder, annotationPrime }
}

interface StartOptions {
  config: string
  /** When true, do not start the config file watcher. Overrides the YAML. */
  noHotReload?: boolean
}

async function startCommand(configPath: string, options: StartOptions): Promise<void> {
  let config
  let interpolatedPaths: readonly string[] = []
  let configSha256 = ''
  try {
    const loaded = await loadConfigWithMeta(configPath)
    config = loaded.config
    interpolatedPaths = loaded.interpolatedPaths
    configSha256 = loaded.sha256
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Error: ${err.message}`)
      printConfigErrorDetails(err)
      process.exit(1)
    }
    throw err
  }

  const configPin = readConfigPin()
  if (configPin.status === 'invalid') {
    console.error(
      `Error: HELIO_CONFIG_SHA256 is set but is not a SHA-256 hex digest ` +
        `(64 hex characters, with or without a sha256: prefix): "${configPin.raw.slice(0, 80)}"`,
    )
    process.exit(1)
  }
  if (configPin.status === 'set' && configPin.sha256 !== configSha256) {
    console.error(
      `Error: HELIO_CONFIG_SHA256 does not match ${configPath}: pinned sha256:${configPin.sha256}, ` +
        `file sha256:${configSha256}. Review the change and re-pin it with helio config hash.`,
    )
    process.exit(1)
  }
  const pinnedSha256 = configPin.status === 'set' ? configPin.sha256 : undefined

  // The kill switch's boot input (issue #402), read like the pin: unset,
  // exactly "1", or refused before any side effect. It creates no marker.
  const killSwitchEnv = readKillSwitchEnv()
  if (killSwitchEnv.status === 'invalid') {
    console.error(
      `Error: ${KILL_SWITCH_ENV} is set but is not "1": "${killSwitchEnv.raw.slice(0, 80)}". ` +
        'Unset it, or set it to 1 to start killed.',
    )
    process.exit(1)
  }

  // Compile BEFORE any environment check or side effect (issue #195): a
  // file that does not compile is refused the way validate refuses it,
  // with no upstream connected, no stdio child spawned, no audit DB.
  // The line is the complete diagnosis; StartupError prints it verbatim.
  let compiled: CompilePoliciesResult & { readonly budgets: CompiledBudget[] }
  try {
    const { policy, warnings } = compilePolicies(config.policies)
    compiled = { policy, warnings, budgets: compileBudgets(config.budgets) }
  } catch (err) {
    const line = compileFailureLine(err)
    if (line === undefined) throw err
    throw new StartupError(line)
  }
  const { policy, warnings, budgets } = compiled
  for (const w of warnings) {
    const label = w.ruleName ? `rule "${w.ruleName}"` : `rule ${String(w.ruleIndex)}`
    console.error(`Warning: policy ${label}: ${w.message}`)
  }

  // The audit directory is checked BEFORE the connect loop (issue #388):
  // a path the store cannot open is refused with no upstream connected,
  // no stdio child spawned, and no directory created.
  const auditProblem = auditPathProblem(config.audit.path)
  if (auditProblem !== undefined) throw new StartupError(`Invalid config: ${auditProblem}`)

  const bundledDashboardDistPath = config.dashboard.enabled ? getBundledDashboardDistPath() : null
  if (config.dashboard.enabled && !bundledDashboardDistPath) {
    console.error(
      'Error: dashboard.enabled is true but bundled dashboard assets are missing. ' +
        DASHBOARD_ASSETS_RECOVERY_MESSAGE_FOR_START,
    )
    process.exit(1)
  }

  // The capacity guardrail prints BEFORE the connect loop, so the operator
  // hears it even when an early entry fails to connect.
  if (isNamedConfig(config)) {
    warnIfManyUpstreams(config)
  }
  warnIfStdioUrlIgnored(config)

  // Phase 1 of per-upstream assembly: connect EVERY upstream before any
  // shared service is constructed — a bad upstream fails boot with no side
  // effects (no audit DB is created). Sequential, in config order, and
  // all-or-nothing: the first failure closes whatever already connected
  // (best-effort) and aborts the boot naming the entry. Singular mode is
  // the same loop over one nameless entry.
  const upstreamSections: Array<{
    name: string | undefined
    upstream: SingularHelioConfig['upstream']
  }> = isNamedConfig(config)
    ? config.upstreams.map((entry) => ({ name: entry.name, upstream: entry }))
    : [{ name: undefined, upstream: config.upstream }]

  // One for the whole process: every upstream reads into it and every door
  // writes out of it.
  const responseBudget = ResponseBudget.forMaxResponse(largestMaxResponse(config))
  const doors: Array<{
    name: string | undefined
    forwarder: McpForwarder
    close?: () => Promise<void>
  }> = []
  for (const { name, upstream } of upstreamSections) {
    try {
      const built = await connectUpstream(upstream, name, responseBudget)
      doors.push({ name, forwarder: built.forwarder, close: built.close })
    } catch (err) {
      await closeDoorsBestEffort(doors)
      throw err
    }
  }

  // Create dashboard event bus (used by all components for real-time events)
  // and the shared record/ticket/limiter-state projections onto it. The
  // source-guard test pins this exact binding + assignment form.
  const eventBus = new DashboardEventBus()
  const cbs = dashboardEventCallbacks(eventBus)

  // Create audit writer
  const auditStore = new AuditStore({
    path: config.audit.path,
    retention: config.audit.retention,
    includeResponses: config.audit.include_responses,
  })

  // Budget ledger: co-located in the audit database (one connection, one WAL
  // domain, one hardening pass) and joined to the store's single retention
  // sweep. The store's constructor purge ran before this hook could exist,
  // so one full sweep runs now — budget rows that aged out while the proxy
  // was down must not wait a day for the timer.
  const budgetLedger = new BudgetLedger({ database: auditStore.database })
  auditStore.onRetentionSweep((cutoff) => {
    budgetLedger.purgeExpired(cutoff.ms)
  })
  auditStore.runRetentionSweep()

  // Tool baselines (issue #60): the same handle, constructed only under
  // `policies.persist_baselines` (undefined reads as true), so a `false` run
  // creates no table and every door keeps memory-only baselines as before.
  const persistBaselines = config.policies.persist_baselines ?? true
  const baselineStore: BaselinePersistence | undefined = persistBaselines
    ? new ToolBaselineStore({ database: auditStore.database })
    : undefined

  const auditWriter = new AuditWriter({
    store: auditStore,
    onPersist: cbs.onPersist,
    // Seed the config hash at construction so no record is written unstamped
    // between here and the first reload; the reload path replaces it.
    configSha256,
  })
  registerCrashDrainHook(() => {
    try {
      auditWriter.flush()
    } catch (err) {
      console.error('[helio] crash-drain audit flush failed:', err)
    }
  })

  // Create evidence store (zero-cost Map when SDK is not enabled)
  const evidenceStore = new EvidenceStore()

  // Create approval router
  const approvalQueue = new ApprovalQueue()
  const channels = createChannels(config.approval.channels)
  // Snapshot of the runtime registry the hot-reload guard validates against.
  const runtimeChannelTypes = new Map([...channels].map(([key, ch]) => [key, ch.type]))
  const approvalRouter = new ApprovalRouter({
    defaultTimeoutMs: parseDuration(config.approval.timeout),
    defaultOnTimeout: config.approval.default_on_timeout,
    channels,
    queue: approvalQueue,
    onSubmit: cbs.onApprovalSubmit,
    onResolve: (ticket) => {
      eventBus.emit('approval_resolved', {
        ticket_id: ticket.id,
        status: ticket.status,
        resolved_by: ticket.resolved_by,
        resolved_at: ticket.resolved_at ?? new Date().toISOString(),
      })
    },
    onNotifyFailure: (event) => {
      eventBus.emit('approval_notification_failed', event)
    },
  })

  // Create rate and spend limiters
  const rateLimiter = new RateLimiter({
    onWarning: cbs.onRateWarning,
  })
  const spendLimiter = new SpendLimiter({
    onWarning: cbs.onSpendWarning,
  })

  // One budget engine shared by both doors — one pot, MCP and sideband alike.
  // Constructed even with zero budgets configured so a hot-reload can
  // introduce budgets without a restart; the gate short-circuits when empty.
  // Hydration replays persisted spend BEFORE any server starts listening, so
  // the first governed call already sees the rebuilt pots.
  const budgetEngine = new BudgetEngine({
    budgets,
    ledger: budgetLedger,
    onCommit: (event) => {
      eventBus.emit('budget_update', event)
    },
    onBreach: (event) => {
      eventBus.emit('budget_breached', event)
    },
  })
  budgetEngine.hydrate()

  // Compiled once at startup, shared by both doors — session is
  // restart-required at the reload boundary (issue #218).
  const session = compileSessionIdentity(config.session)

  // The kill switch (issue #402): the state, its listener, the marker poller
  // (whose constructor read is the boot read) and the boot variable, all
  // BEFORE the forwarders copy their options and the doors bind, so a
  // marker present at start refuses the first call. The service is built
  // later; the listener reads it through this hoisted binding, which must
  // be declared before the boot edge can fire (a later `let` would be in
  // its temporal dead zone).
  let governanceService: GovernanceService | undefined
  const killSwitch = new KillSwitch()
  const markerPath = markerPathFor(configPath)
  killSwitch.onChange((change) => {
    // A kill freezes decisions, not observers: the router's clocks and the
    // sideband's deadlines hold, the abort and shutdown paths are untouched.
    if (change.killed) {
      approvalRouter.freeze()
      governanceService?.freeze()
    } else {
      approvalRouter.thaw()
      governanceService?.thaw()
    }
    auditWriter.pushImmediate(
      buildKillSwitchRecord(
        {
          action: change.killed ? 'kill' : 'resume',
          surface: change.trigger.surface,
          actor: change.trigger.actor,
          durable: change.durable,
          at_boot: change.trigger.at_boot,
          pending_approvals: approvalQueue.list({ status: 'pending' }).length,
        },
        config.environment ?? null,
      ),
    )
    console.error(
      change.killed
        ? `[helio] Kill switch ON (${change.trigger.surface}): every governed call is refused; ` +
            `resume with helio resume -c ${configPath} or DELETE /api/kill-switch`
        : `[helio] Kill switch OFF (${change.trigger.surface}): governed calls resume; ` +
            'held approvals continue with their remaining time',
    )
  })
  const killSwitchPoller = new MarkerPoller(markerPath, killSwitch)
  if (killSwitchEnv.status === 'set') {
    killSwitch.setMemoryHold(true, 'env', { actor: null, atBoot: true })
  }

  // Phase 2 of per-upstream assembly: wrap every connected forwarder with
  // governance and start its annotation prime loop. Sequential in config
  // order; each door waits its prime loop's startup window, so a slow
  // upstream costs up to 1.5s per entry at boot (accepted v1). The shared
  // services are constructed once and every stack composes them.
  const governance: GovernedForwarderOptions = {
    environment: config.environment,
    auditWriter,
    evidenceStore,
    approvalRouter,
    rateLimiter,
    spendLimiter,
    budgetEngine,
    session,
    killSwitch,
    ...(baselineStore ? { baselineStore } : {}),
  }
  const stacks: Array<{ name: string | undefined } & UpstreamStack> = []
  for (const door of doors) {
    stacks.push({
      name: door.name,
      ...(await governUpstream({
        forwarder: door.forwarder,
        policy,
        governance,
        upstreamName: door.name,
        auditPath: config.audit.path,
      })),
    })
  }

  // Conditionally create Slack action handler if any Slack channels exist
  const hasSlackChannels = [...channels.values()].some((ch) => ch.type === 'slack')
  const slackActionApp = hasSlackChannels
    ? createSlackActionApp({ router: approvalRouter, channels })
    : undefined

  // The apps serve the GOVERNED forwarders — mounting a raw transport
  // forwarder would silently bypass policy, approval, and audit.
  let app: Hono
  if (isNamedConfig(config)) {
    const forwarders: Record<string, McpForwarder> = {}
    for (const stack of stacks) {
      if (stack.name !== undefined) forwarders[stack.name] = stack.governedForwarder
    }
    app = createMultiApp(config, forwarders, {
      slackActionApp,
      responseBudget,
      onHeaderMismatch: (rejection, upstreamName) => {
        auditWriter.pushImmediate(
          buildHeaderMismatchAuditRecord(rejection, config.environment, upstreamName),
        )
      },
    })
  } else {
    const stack = stacks[0]
    if (stack === undefined) {
      throw new Error('unreachable: singular mode connects exactly one upstream')
    }
    app = createApp(config, stack.governedForwarder, {
      slackActionApp,
      responseBudget,
      onHeaderMismatch: (rejection) => {
        auditWriter.pushImmediate(buildHeaderMismatchAuditRecord(rejection, config.environment))
      },
    })
  }
  // Bind the servers in config order, first failure aborts (the connect
  // loop's shape). A bind failure is a diagnosed boot failure, not a crash
  // (#375): stop what the boot started (the prime loops, the servers bound
  // so far in reverse, then the doors, a stdio child included), then throw
  // the operator line. Every close is best effort; the diagnosis is the
  // last word. The `StartupError` catch prints it and exits 1.
  const boundHandles: ServerHandle[] = []
  const listenOrAbort = async (
    setting: PortSetting,
    host: string,
    port: number,
    start: () => Promise<ServerHandle>,
  ): Promise<ServerHandle> => {
    try {
      const bound = await start()
      boundHandles.push(bound)
      return bound
    } catch (err) {
      for (const stack of stacks) stack.annotationPrime.stop()
      for (const bound of [...boundHandles].reverse()) {
        try {
          await bound.close()
        } catch (closeErr) {
          console.error(
            `[helio] Ignoring a server close failure while aborting startup: ${String(closeErr)}`,
          )
        }
      }
      await closeDoorsBestEffort(doors)
      throw new StartupError(listenFailureMessage(setting, host, port, configPath, err))
    }
  }
  const handle = await listenOrAbort('listen.port', config.listen.host, config.listen.port, () =>
    startServer(app, config),
  )

  // Conditionally start the sideband server for SDK communication.
  //
  // Authentication: the sideband speaks to the Python SDK and must not
  // accept requests from arbitrary local processes or browser pages. We
  // generate a fresh 32-byte hex token on every start and export it via
  // the `HELIO_SDK_TOKEN` env var for the SDK to pick up. If the operator
  // sets `HELIO_SDK_TOKEN` explicitly (e.g. for stable cross-restart
  // tokens or in test environments), we respect that instead — rotating a
  // pre-set secret is the operator's responsibility.
  let sidebandHandle: ServerHandle | undefined
  let sidebandToken: string | undefined
  let sidebandTokenSource: 'generated' | 'env' | undefined
  let adapterToken: string | undefined
  let adapterTokenSource: 'generated' | 'env' | undefined
  if (config.sdk.enabled) {
    sidebandToken = process.env['HELIO_SDK_TOKEN']
    if (!sidebandToken || sidebandToken.length === 0) {
      sidebandToken = randomBytes(32).toString('hex')
      process.env['HELIO_SDK_TOKEN'] = sidebandToken
      sidebandTokenSource = 'generated'
    } else {
      sidebandTokenSource = 'env'
    }

    // Governance routes carry a SEPARATE adapter-scope token (issue #12, D1):
    // an SDK client must not be able to drive policy decisions, nor an adapter
    // write evidence it was not granted. Same per-boot/env provisioning as the
    // SDK token.
    adapterToken = process.env['HELIO_ADAPTER_TOKEN']
    if (!adapterToken || adapterToken.length === 0) {
      adapterToken = randomBytes(32).toString('hex')
      process.env['HELIO_ADAPTER_TOKEN'] = adapterToken
      adapterTokenSource = 'generated'
    } else {
      adapterTokenSource = 'env'
    }

    // The service reuses the SAME limiter/queue/router/writer instances as the
    // MCP path — one budget, both doors. A counter consumed via /audit is
    // visible to a subsequent MCP tools/call and vice versa.
    governanceService = new GovernanceService({
      policy,
      environment: config.environment,
      evidenceStore,
      approvalRouter,
      rateLimiter,
      spendLimiter,
      budgetEngine,
      session,
      auditWriter,
      approvalTimeoutMs: parseDuration(config.approval.timeout),
      ttlMs: parseDuration(config.sdk.evaluation_ttl),
      // A service built under a boot kill starts frozen, matching the router.
      killSwitch,
    })

    const sidebandApp = createSidebandApp(evidenceStore, {
      token: sidebandToken,
      adapterToken,
      governance: governanceService,
    })
    sidebandHandle = await listenOrAbort('sdk.port', config.sdk.host, config.sdk.port, () =>
      startSidebandServer(sidebandApp, config.sdk.port, config.sdk.host),
    )
  }

  // The authority surface (issue #396) is assembled AT PRINT TIME from the
  // prime controllers' state and the caches' snapshots: an initial prime
  // that lost the 1.5 s race and succeeded before the posture block prints
  // has set `primed` by then, and the surface line agrees with the primed
  // line above it. The policy read here follows every applied reload.
  const singularUpstreamLabel = isNamedConfig(config)
    ? undefined
    : (config.upstream.url ?? config.upstream.command)
  const surfaceDoors = (): SurfaceDoor[] => {
    const surface: SurfaceDoor[] = []
    for (const stack of stacks) {
      const label = stack.name ?? singularUpstreamLabel
      // Both getters are read once, together: a success sets `primed` and
      // clears `lastFailure` in one synchronous step, and nothing runs
      // between these two reads, so a door that is not primed always
      // carries its reason here; the fallback is for the type, not a state.
      const { primed, lastFailure } = stack.annotationPrime
      if (primed) {
        const { upstream, tools } = stack.governedForwarder.snapshotSurface()
        surface.push({ kind: 'upstream', name: upstream, label, tools })
      } else {
        surface.push({
          kind: 'upstream',
          name: stack.name,
          label,
          unavailable: lastFailure ?? 'priming has not completed',
        })
      }
    }
    for (const adapter of governanceService?.snapshotSurfaces() ?? []) {
      surface.push({ kind: 'adapter', origin: adapter.origin, tools: adapter.tools })
    }
    return surface
  }
  let currentPolicy: CompiledPolicy = policy
  const classifyCurrentSurface = (activePolicy: CompiledPolicy) =>
    classifyLiveSurface({
      doors: surfaceDoors(),
      policy: activePolicy,
      environment: config.environment,
    })
  const policyStatusReport = (window: string): PolicyStatusReport => {
    const parsed = parseStatusWindow(window)
    if (!parsed.ok) throw new Error(parsed.error)
    return buildPolicyStatus({
      surface: classifyCurrentSurface(currentPolicy),
      policy: currentPolicy,
      persisted: auditStore.persistedSummary(new Date(Date.now() - parsed.ms).toISOString()),
      window,
      now: new Date(),
      killSwitch: killSwitch.snapshot(),
    })
  }

  // Conditionally start the dashboard API server
  let dashboardHandle: ServerHandle | undefined
  let closeDashboardApp: (() => void) | undefined
  if (config.dashboard.enabled) {
    const dashboardApp = createDashboardAppWithLifecycle(
      {
        auditStore,
        approvalRouter,
        approvalQueue,
        rateLimiter,
        spendLimiter,
        evidenceStore,
        eventBus,
        // Adapter liveness for GET /api/adapters (issue #126); undefined
        // unless the SDK sideband is enabled → endpoint serves an empty list.
        adapterLiveness: governanceService,
        // Budget read surface (issue #14): live pot states from the engine,
        // spend history from the ledger.
        budgets: {
          listStates: () => budgetEngine.listStates(),
          listEvents: (name, page) => budgetLedger.listEvents(name, page),
          listEventsForExport: (name, limit) => budgetLedger.listEventsForExport(name, limit),
        },
        // The authority report for GET /api/policy/status (issue #396): the
        // primed surface lives only in this process, so the CLI reads it here.
        policyStatus: { report: policyStatusReport },
        // POST and DELETE /api/kill-switch (issue #402): the state and the
        // marker path beside this config.
        killSwitch: { state: killSwitch, markerPath },
        // POST /api/baselines/accept (issue #60): resolve the door by name.
        // A named config needs the name; a singular config refuses any.
        baselines: {
          accept: ({ tool, upstream, actor }) => {
            const stack = isNamedConfig(config)
              ? stacks.find((entry) => entry.name !== undefined && entry.name === upstream)
              : upstream === undefined
                ? stacks[0]
                : undefined
            if (stack === undefined) return { ok: false, reason: 'unknown_upstream' }
            return stack.governedForwarder.acceptBaseline(tool, actor)
          },
          // GET /api/baselines: a read, so a named config lists every door
          // when no name is given; a singular config still refuses a name.
          list: ({ upstream }) => {
            const doors =
              upstream === undefined
                ? stacks
                : isNamedConfig(config)
                  ? stacks.filter((entry) => entry.name !== undefined && entry.name === upstream)
                  : []
            if (doors.length === 0) return { ok: false, reason: 'unknown_upstream' }
            return {
              ok: true,
              persist_baselines: persistBaselines,
              doors: doors.map((stack) => {
                const listed = stack.governedForwarder.listBaselines()
                return {
                  upstream: stack.name ?? null,
                  primed: listed.primed,
                  baselines: listed.baselines,
                }
              }),
            }
          },
        },
      },
      {
        apiSecret: config.dashboard.api_secret,
        staticDir: bundledDashboardDistPath ?? undefined,
        sseHeartbeatMs: parseDuration(config.dashboard.sse_heartbeat_interval),
      },
    )
    closeDashboardApp = dashboardApp.close
    dashboardHandle = await listenOrAbort(
      'dashboard.port',
      config.dashboard.host,
      config.dashboard.port,
      () => startSidebandServer(dashboardApp.app, config.dashboard.port, config.dashboard.host),
    )
  }

  const ruleCount = policy.rules.length
  console.error(
    `Helio proxy listening on http://${config.listen.host}:${String(config.listen.port)}`,
  )
  console.error(
    `Policies: ${String(ruleCount)} rule${ruleCount !== 1 ? 's' : ''} loaded (default: ${policy.defaultAction})`,
  )
  warnIfNoEnforcement(policy)
  // The authority surface and the policy's coverage of it (issue #396),
  // computed now (after priming, after the bind), like the Policies: line
  // beside them. A door not primed at this moment gets its own line.
  const bootSurface = classifyCurrentSurface(policy)
  console.error(formatSurfaceLine(bootSurface))
  const bootCoverage = formatCoverageLine(bootSurface)
  if (bootCoverage !== undefined) console.error(bootCoverage)
  // The readiness nudge, once per boot: recent activity in the default
  // window (one range search on the composite index; no retention-wide
  // COUNT), only when the policy enforces nothing.
  if (enforcesNothing(policy)) {
    const windowMs = parseDuration(DEFAULT_STATUS_WINDOW)
    const readiness = evaluateReadiness(
      auditStore.persistedSummary(new Date(Date.now() - windowMs).toISOString()),
      policy,
    )
    if (readiness.ready) console.error(formatReadinessLine(readiness, DEFAULT_STATUS_WINDOW))
  }
  if (isNamedConfig(config)) {
    for (const entry of config.upstreams) {
      if (entry.transport === 'stdio') {
        console.error(`Upstream[${entry.name}]: ${entry.command ?? ''} (stdio)`)
      } else {
        console.error(`Upstream[${entry.name}]: ${entry.url ?? ''} (${entry.transport})`)
      }
    }
  } else if (config.upstream.transport === 'stdio') {
    console.error(`Upstream: ${config.upstream.command ?? ''} (stdio)`)
  } else {
    console.error(`Upstream: ${config.upstream.url ?? ''} (${config.upstream.transport})`)
  }
  console.error(`Audit: ${config.audit.path} (retention: ${config.audit.retention})`)
  if (sidebandHandle) {
    console.error(`SDK sideband listening on http://${config.sdk.host}:${String(config.sdk.port)}`)
    // A generated token must be printed — stderr is its only handoff. An
    // operator-provided one must NOT be: echoing it would copy a long-lived
    // secret into process logs the operator's secret management never sees.
    if (sidebandToken) {
      console.error(
        sidebandTokenSource === 'env'
          ? 'SDK token: reusing HELIO_SDK_TOKEN from environment (value not shown)'
          : `SDK token (generated per-boot HELIO_SDK_TOKEN; pass as HELIO_SDK_TOKEN env var to your SDK clients):\n  ${sidebandToken}`,
      )
    }
    if (adapterToken) {
      console.error(
        adapterTokenSource === 'env'
          ? 'Adapter token: reusing HELIO_ADAPTER_TOKEN from environment (value not shown)'
          : `Adapter token (generated per-boot HELIO_ADAPTER_TOKEN; governance routes; pass as HELIO_ADAPTER_TOKEN to your adapter):\n  ${adapterToken}`,
      )
    }
  }
  if (dashboardHandle) {
    console.error(
      `Dashboard API listening on http://${config.dashboard.host}:${String(config.dashboard.port)}`,
    )
  }
  warnIfWebhookChannelUnreachable(config)
  warnIfSdkSidebandExposed(config)
  warnIfDashboardOpenMode(config)
  warnIfDashboardSecretLiteral(config, { configPath, interpolatedPaths })
  warnIfBudgetWindowExceedsRetention(config)
  warnIfHeapSmall(config)
  const channelCount = config.approval.channels.length
  console.error(
    `Approvals: timeout ${config.approval.timeout}, default on timeout: ${config.approval.default_on_timeout}, ${String(channelCount)} channel${channelCount !== 1 ? 's' : ''} configured`,
  )
  console.error(`Rate limits: enabled`)
  console.error(`Spend limits: enabled`)
  const budgetCount = budgets.length
  console.error(
    `Budgets: ${String(budgetCount)} configured${budgetCount > 0 ? ` (${budgets.map((b) => b.name).join(', ')})` : ''}`,
  )
  if (policy.dryRun) {
    console.error(`Dry-run: ENABLED (no requests will be forwarded to upstream)`)
  }
  console.error(`Config: ${configPath}`)
  if (pinnedSha256 !== undefined) {
    console.error(
      `[helio] Config pinned to sha256:${pinnedSha256.slice(0, 12)}: reloads with a different hash will be refused`,
    )
  }

  // Hot-reload is enabled by default. The CLI flag takes precedence over
  // the config file so operators can pin the policy for a single start
  // without editing YAML. When disabled, config edits require a restart.
  const hotReloadEnabled =
    options.noHotReload === true ? false : (config.policies.hot_reload ?? true)

  let configWatcher: ConfigWatcher | undefined
  if (hotReloadEnabled) {
    configWatcher = new ConfigWatcher({
      configPath,
      initial: { config, sha256: configSha256 },
      pinnedSha256,
      onReady: () => {
        console.error(`Watching ${configPath} for policy changes`)
      },
      onReload: (newPolicy, reloadWarnings, restartRequiredPaths, newBudgets, facts) => {
        // The RUNNING approval surface is startup-bound: a reload whose
        // policy or budgets reference channels (or a dashboard) that only
        // exist in the NEW file would validate on paper and then route
        // tickets into the void. Refuse the whole reload instead; the
        // throw lands in the watcher's catch, which records it once.
        const unroutable = findUnroutableApprovalReferences(newPolicy, newBudgets, {
          channelTypes: runtimeChannelTypes,
          dashboardEnabled: config.dashboard.enabled,
          defaultApprovalTimeoutMs: parseDuration(config.approval.timeout),
        })
        if (unroutable.length > 0) {
          throw new PolicyReloadRejectedError(
            'rejected_unroutable',
            `approval routing is not available in the running process (restart required ` +
              `to apply approval.channels/dashboard changes): ${unroutable.join('; ')}`,
          )
        }
        // Budgets reconcile FIRST: it persists the reload's epoch mints and
        // throws when the flush fails, which refuses the whole reload
        // before any policy swap; the reload applies all-or-nothing.
        try {
          budgetEngine.reconcile(newBudgets)
        } catch (err) {
          throw new PolicyReloadRejectedError(
            'rejected_budget_flush',
            `budget epoch flush failed: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          )
        }
        // The reconcile above was the last throw. From here to the record
        // push everything is synchronous in one tick, so no record can be
        // written between the stamp and the swap: the reload record and
        // every call the new policy serves carry the new hash.
        auditWriter.setConfigSha256(facts.sha256After)
        applyReloadedPolicy(stacks, newPolicy)
        governanceService?.updatePolicy(newPolicy)
        currentPolicy = newPolicy
        // The one success-path persist site: the swap is done, the record
        // says so, and it precedes the first call the new policy serves.
        auditWriter.pushImmediate(buildPolicyReloadRecord(facts, config.environment ?? null))
        const budgetTotal = newBudgets.length
        console.error(
          `[helio] Budgets reloaded: ${String(budgetTotal)} budget${budgetTotal !== 1 ? 's' : ''}`,
        )
        const count = newPolicy.rules.length
        console.error(
          `[helio] Policy reloaded: ${String(count)} rule${count !== 1 ? 's' : ''} (default: ${newPolicy.defaultAction})`,
        )
        // Coverage gets the same treatment as the rule count: the saved
        // rule visibly changes the count, or not. The surface did not
        // change on a reload, so its line is not reprinted.
        const reloadedCoverage = formatCoverageLine(classifyCurrentSurface(newPolicy))
        if (reloadedCoverage !== undefined) console.error(`[helio] ${reloadedCoverage}`)
        for (const w of reloadWarnings) {
          const label = w.ruleName ? `rule "${w.ruleName}"` : `rule ${String(w.ruleIndex)}`
          console.error(`[helio] Warning: policy ${label}: ${w.message}`)
        }
        if (newPolicy.dryRun) {
          console.error(`[helio] Dry-run mode is ENABLED`)
        }
        if (restartRequiredPaths.length > 0) {
          const changed = restartRequiredPaths.join(', ')
          console.error(
            `[helio] Restart required: non-reloadable fields changed (${changed}). ` +
              'The running process still uses startup values for these fields.',
          )
        }
      },
      onError: (error, facts) => {
        if (facts.outcome === 'watch_failed') {
          console.error(
            `[helio] Config watch failed (keeping current configuration; retrying every ` +
              `${String(DEFAULT_REARM_INTERVAL_MS / 1000)}s until the file can be read again): ` +
              error.message,
          )
        } else {
          console.error(
            `[helio] Config reload failed (keeping current configuration): ${error.message}`,
          )
          if (error instanceof ConfigError) {
            printConfigErrorDetails(error, '[helio] ')
          }
        }
        auditWriter.pushImmediate(buildPolicyReloadRecord(facts, config.environment ?? null))
      },
    })
    configWatcher.start()
  } else {
    console.error(
      `[helio] Hot-reload disabled — config changes to ${configPath} will require a restart`,
    )
  }

  // The posture line prints on both branches, after the pin is known: when
  // the file is writable by this user, say what a same-user process can
  // still do and the two ways up a tier. Silent under a dedicated user or a
  // read-only mount.
  warnIfConfigWritableByProxyUser({
    configPath,
    hotReload: hotReloadEnabled,
    pinned: pinnedSha256 !== undefined,
  })

  registerShutdown(
    handle,
    stacks.map((stack) => stack.annotationPrime),
    doors.flatMap((door) => (door.close ? [door.close] : [])),
    auditWriter,
    configWatcher,
    killSwitchPoller,
    sidebandHandle,
    evidenceStore,
    approvalRouter,
    approvalQueue,
    rateLimiter,
    spendLimiter,
    budgetEngine,
    closeDashboardApp,
    dashboardHandle,
    eventBus,
    governanceService,
  )
}

// ---------------------------------------------------------------------------
// helio scan (issue #299)
// ---------------------------------------------------------------------------

interface ScanOptions {
  readonly upstream?: string
  readonly transport?: string
  readonly config: string
  readonly format: string
  readonly write?: string | true
  readonly force: boolean
}

/**
 * Load the config for `helio scan`: the validated object plus the file text
 * as parsed before interpolation, which the report's labels and `--write`
 * read so a `${VAR}` value never reaches stdout or the written file. One read
 * of the file; the refusals are the reader commands' (issue #415).
 */
async function loadScanConfig(configPath: string): Promise<ScanConfigInput> {
  const reader: ConfigReader = { command: 'helio scan', presentsSecret: false }
  try {
    const source = await readConfigSource(configPath)
    const { config } = parseConfigSource(source, configPath)
    return { path: configPath, loaded: config, raw: yaml.load(source.raw) }
  } catch (err) {
    exitOnReaderConfigError(err, configPath, reader)
  }
}

/**
 * `helio scan`: connect to one upstream, read `tools/list`, and report the
 * real tool surface with its provenance and coverage. Every argument refusal
 * is one StartupError line before anything connects; a config is read only
 * when `-c` was passed, or when the target is an entry name or the config
 * itself.
 */
async function scanCommand(opts: ScanOptions, configExplicit: boolean): Promise<void> {
  if (opts.format !== 'text' && opts.format !== 'json') {
    throw new StartupError(`Error: --format must be text or json (got "${opts.format}")`)
  }
  if (opts.force && opts.write === undefined) {
    throw new StartupError('Error: --force applies only with --write')
  }
  const writePath =
    opts.write === undefined ? undefined : opts.write === true ? DEFAULT_CONFIG_PATH : opts.write
  if (writePath !== undefined && existsSync(writePath) && !opts.force) {
    throw new StartupError(`Error: ${writePath} already exists. Use --force to overwrite.`)
  }
  const argument = opts.upstream === undefined ? undefined : classifyUpstreamArgument(opts.upstream)
  if (argument?.kind === 'invalid') throw new StartupError(argument.message)
  const config = scanNeedsConfig(argument, configExplicit)
    ? await loadScanConfig(opts.config)
    : undefined
  const target = resolveScanTarget({
    ...(opts.upstream === undefined ? {} : { upstream: opts.upstream }),
    ...(opts.transport === undefined ? {} : { transport: opts.transport }),
    ...(config === undefined ? {} : { config }),
  })
  const policy = config === undefined ? undefined : compileScanPolicy(config)
  if (target.source === 'config' && target.transport === 'stdio' && config !== undefined) {
    warnIfStdioUrlIgnored(config.loaded)
  }
  if (target.credentialDropped) console.error(credentialDroppedLine(target))

  const code = await runScan({
    target,
    format: opts.format,
    config: policy,
    connect: (signal) =>
      createForwarderFromConfig({ upstream: target.upstream }, target.upstreamName, { signal }),
    ...(writePath === undefined
      ? {}
      : {
          onReport: async (report) => {
            // Nothing is scaffolded from a surface that could not be listed.
            if (report.surface.unavailable.length > 0) return
            const secret = randomBytes(32).toString('hex')
            const text = renderScanTemplate({
              report,
              rawUpstream: target.rawUpstream,
              apiSecretDigest: secretDigest(secret),
            })
            await writeScaffold(writePath, text, opts.force)
            printMintedSecret(writePath, secret)
          },
        }),
    stdout: (text) => {
      console.log(text)
    },
    stderr: (text) => {
      console.error(text)
    },
    exit: (exitCode) => {
      process.exit(exitCode)
    },
    signals: {
      on: (signal, handler) => {
        process.on(signal, handler)
      },
      off: (signal, handler) => {
        process.off(signal, handler)
      },
    },
  })
  process.exitCode = code
}

/**
 * Compile the loaded config's policy and budgets for the coverage column; a
 * rule or budget that does not compile prints as `validate` prints it.
 */
function compileScanPolicy(config: ScanConfigInput): ScanPolicyInput {
  try {
    return {
      path: config.path,
      policy: compilePolicies(config.loaded.policies).policy,
      budgets: compileBudgets(config.loaded.budgets),
      environment: config.loaded.environment,
    }
  } catch (err) {
    const line = compileFailureLine(err)
    if (line !== undefined) throw new StartupError(line)
    throw err
  }
}

/** The one stderr line for a URL whose username and password scan removed before connecting. */
function credentialDroppedLine(target: ScanTarget): string {
  const field =
    target.source === 'argument'
      ? '--upstream'
      : target.upstreamName === undefined
        ? 'upstream.url'
        : `upstreams[${target.upstreamName}].url`
  return (
    `[helio] Warning: the username and password in ${field} were dropped before connecting ` +
    '(fetch never sends them); put the credential in upstream.headers instead.'
  )
}

async function initCommand(outputPath: string, force: boolean): Promise<void> {
  if (existsSync(outputPath) && !force) {
    console.error(`Error: ${outputPath} already exists. Use --force to overwrite.`)
    process.exit(1)
  }

  const secret = randomBytes(32).toString('hex')
  await writeOrRefuse(outputPath, renderConfigTemplate(secretDigest(secret)))
  printMintedSecret(outputPath, secret)
}

/**
 * The lines `helio init` and `helio scan --write` print once for a freshly
 * minted dashboard secret whose digest the written file carries.
 */
function printMintedSecret(outputPath: string, secret: string): void {
  console.error(`Created ${outputPath}`)
  console.error('')
  console.error('Dashboard secret (shown once; the file stores only its SHA-256 digest):')
  console.error(`  ${secret}`)
  console.error('')
  console.error('Store it in your password manager. Use it to log in to the dashboard and')
  console.error('as the Bearer credential for sideband API clients (127.0.0.1:3100 by')
  console.error('default). If you lose it, run `helio secret`, paste the new digest into')
  console.error('dashboard.api_secret, and restart the proxy.')
}

async function sandboxCommand(dir: string, force: boolean): Promise<void> {
  const root = resolve(dir)
  const targets = SANDBOX_FILES.map((rel) => join(root, rel))
  const existing = targets.find((path) => existsSync(path))
  if (existing !== undefined && !force) {
    console.error(`Error: ${existing} already exists. Use --force to overwrite.`)
    process.exit(1)
  }

  await mkdir(join(root, 'helio'), { recursive: true })
  const contents: Record<(typeof SANDBOX_FILES)[number], string> = {
    'compose.yaml': renderSandboxCompose({ imageTag: sandboxImageTag(VERSION) }),
    'helio/helio.yaml': renderSandboxConfig(),
    'helio/README.md': renderSandboxReadme(),
  }
  for (const rel of SANDBOX_FILES) await writeFile(join(root, rel), contents[rel], 'utf-8')

  for (const path of targets) console.error(`Created ${path}`)
  console.error('')
  console.error('Next steps:')
  console.error('  1. In compose.yaml, set the agent image (or build:) and the mcp-server image.')
  console.error(
    '  2. Run `helio secret` and put HELIO_DASHBOARD_SECRET=<digest> in ./.env next to compose.yaml.',
  )
  console.error(`  3. cd ${dir} && docker compose up -d`)
  console.error('  4. docker compose exec agent sh, then run the checks in helio/README.md.')
  console.error(
    'Never mount this directory, ./helio, .env, or the Docker socket into the agent service.',
  )
}

/**
 * `helio init --demo [dir]` (issue #397): write a directory of sample
 * traffic so every surface can be tried before the first real call. Mirrors
 * `sandboxCommand`: refuses an existing target without `--force`, prints
 * `Created <path>` per file and the next steps. The one extra line says the
 * traffic is not the reader's own; every next step but the simulate step
 * carries `-c helio-demo.yaml` (`--demo` names the file); a bare command
 * looks for helio.yaml.
 */
async function demoCommand(dir: string, options: { force: boolean; at?: string }): Promise<void> {
  const base = parseDemoBase(options.at)
  const result = await seedDemoDirectory(dir, { base, force: options.force })

  for (const path of result.files) console.error(`Created ${path}`)
  console.error('')
  console.error(
    `Sample traffic, not your own: every row in ${join(dir, DEMO_AUDIT_FILE)} was written by helio init --demo.`,
  )
  console.error('')
  console.error('Next steps:')
  console.error(`  1. cd ${dir}`)
  console.error(
    `  2. helio report activation -c ${DEMO_CONFIG_FILE} (no proxy needed; --include-names restores tool, door and rule names)`,
  )
  console.error(
    '  3. helio policy simulate --demo --fail-on-change (no proxy needed; 0 changed over the current epoch)',
  )
  console.error(
    `  4. node ${DEMO_UPSTREAM_FILE} in one terminal, then helio start -c ${DEMO_CONFIG_FILE} in another`,
  )
  console.error(
    `  5. helio policy status -c ${DEMO_CONFIG_FILE}, and open http://127.0.0.1:${String(DEMO_DEFAULT_PORTS.dashboardPort)}`,
  )
  console.error(
    `Every command in that directory takes -c ${DEMO_CONFIG_FILE} (policy simulate --demo names the file itself); a bare one looks for helio.yaml.`,
  )
}

// ---------------------------------------------------------------------------
// `helio init --client` (issue #398)
// ---------------------------------------------------------------------------

/** What the adopted branch of the template needs beyond the digest. */
interface AdoptedTemplateInput {
  /** The `upstreams:` block from `renderUpstreamBlock`. */
  readonly block: string
  /** The client files, as displayed. */
  readonly sources: readonly string[]
  /** The undo invocation for the header. */
  readonly undo: string
  readonly port: number
  readonly host: string
}

const ADOPT_LISTEN_PORT = 3000
const ADOPT_LISTEN_HOST = '127.0.0.1'
const ACCEPTED_CLIENT_PATHS = '.mcp.json, .cursor/mcp.json, .vscode/mcp.json, .claude.json'

/** "a, b and c" for the printed lines. */
function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`
}

/**
 * The scaffold with the live `upstream:` block replaced by the adopted
 * `upstreams:` list, the pointer stub flipped, and `listen:` made live.
 * Built by replacing segments of the default text so that the
 * default branch stays the untouched template literal.
 */
function renderAdoptedConfigTemplate(
  apiSecretDigest: string,
  adopted: AdoptedTemplateInput,
): string {
  const base = renderConfigTemplate(apiSecretDigest)
  const replaceOnce = (text: string, pattern: RegExp, replacement: string): string => {
    const matches = text.match(pattern)
    if (matches === null || matches.length !== 1) {
      throw new Error(
        `init --client: the scaffold no longer has the segment ${pattern.source.slice(0, 40)}`,
      )
    }
    return text.replace(pattern, () => replacement)
  }
  const header = replaceOnce(
    base,
    /^# Docs: https:\/\/github\.com\/gethelio\/helio\n/m,
    `# Written by helio init --client from ${joinNames(adopted.sources)}\n# Undo: from this directory, ${adopted.undo}\n# Docs: https://github.com/gethelio/helio\n`,
  )
  const upstreams = replaceOnce(
    header,
    /^upstream:\n(?:(?: {2}|#)[^\n]*\n)+\n# Multiple named upstreams[^\n]*\n# set exactly one of the two\. See docs\/configuration\.md\.\n# upstreams:\n# {3}- name: files\n# {5}url: "http:\/\/localhost:8081\/mcp"\n/m,
    `${adopted.block.trimEnd()}\n\n# A single upstream (singular mode) replaces \`upstreams:\`; set exactly one\n# of the two. See docs/configuration.md.\n# upstream:\n#   url: "http://localhost:8080/mcp"\n#   transport: streamable-http\n`,
  )
  return replaceOnce(
    upstreams,
    /^# listen:\n# {3}port: 3000\n# {3}host: 127\.0\.0\.1\n/m,
    `listen:\n  port: ${String(adopted.port)}\n  host: ${adopted.host}\n`,
  )
}

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : err instanceof Error ? err.message : String(err)
}

/** A path shown relative to the working directory when it is under it. */
function displayUnder(cwd: string, path: string): string {
  const rel = relative(cwd, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path
}

function refuseInit(line: string): never {
  console.error(line)
  process.exit(1)
}

/**
 * Resolve the client files an invocation targets: the three project files
 * under the working directory, or the one named path.
 */
function resolveClientTargets(
  clientArg: string | true,
  cwd: string,
): {
  readonly targets: ReadonlyArray<{ path: string; display: string; format: ClientFormat }>
  readonly undo: string
} {
  if (clientArg === true) {
    const found = detectClientConfigs(cwd)
    if (found.length === 0) {
      refuseInit(
        `Error: no MCP client config found in ${cwd} (looked for ${PROJECT_CLIENT_FILES.map((f) => f.display).join(', ')}). Pass a path: helio init --client <path>`,
      )
    }
    return { targets: found, undo: 'helio init --client --undo' }
  }
  const shown = clientArg === '' ? '""' : clientArg
  const kind = classifyClientPath(clientArg)
  if (!kind.ok) {
    if (kind.kind === 'desktop') {
      refuseInit(
        'Error: claude_desktop_config.json: Claude Desktop reaches HTTP servers through Settings > Connectors, not this file, so Helio cannot repoint it. Nothing changed.',
      )
    }
    refuseInit(
      `Error: ${shown} is not a client config Helio adopts (accepted: ${ACCEPTED_CLIENT_PATHS}). Nothing changed.`,
    )
  }
  return {
    targets: [{ path: resolve(cwd, clientArg), display: clientArg, format: kind.format }],
    undo: `helio init --client ${clientArg} --undo`,
  }
}

/** `helio init --client [path]`: nine steps, "nothing changed" true on every refusal. */
async function initClientCommand(
  clientArg: string | true,
  outputPath: string,
  force: boolean,
): Promise<void> {
  const cwd = process.cwd()
  const { targets, undo } = resolveClientTargets(clientArg, cwd)
  const outputAbs = resolve(cwd, outputPath)
  const manifestPath = join(cwd, MANIFEST_FILE)

  // 1. Read every target file.
  const sources: ClientSource[] = []
  for (const target of targets) {
    if (!existsSync(target.path))
      refuseInit(`Error: ${target.display} does not exist. Nothing changed.`)
    let text: string
    try {
      text = await readFile(target.path, 'utf-8')
    } catch (err) {
      refuseInit(`Error: could not read ${target.display} (${errnoCode(err)}). Nothing changed.`)
    }
    sources.push({ path: target.path, display: target.display, format: target.format, text })
  }

  // 2. Compute the adoption.
  const plan = adoptServers(sources, {
    port: ADOPT_LISTEN_PORT,
    host: ADOPT_LISTEN_HOST,
    env: process.env,
    cwd,
    home: homedir(),
    pathSeparator: sep,
    force,
    outputName: outputPath,
  })
  if (!plan.ok) {
    // Every refusal is one line; the one that says "see above" needs the skip lines first.
    if (plan.error.includes('see above')) for (const line of plan.lines) console.error(line)
    refuseInit(plan.error)
  }

  // 3. Validate the config text in-process, every referenced variable given a dummy value.
  const secret = randomBytes(32).toString('hex')
  // The files the run changes: a source none of whose entries were adopted stays as it is.
  const changed = plan.files
  const displays = changed.map((f) => f.display)
  const text = renderAdoptedConfigTemplate(secretDigest(secret), {
    block: plan.upstreamBlock,
    sources: displays,
    undo,
    port: ADOPT_LISTEN_PORT,
    host: ADOPT_LISTEN_HOST,
  })
  const dummies = Object.fromEntries(
    plan.variables.map((name) => [name, 'helio-init-client-dummy']),
  )
  try {
    parseConfigSource({ raw: text, sha256: '' }, outputPath, { ...dummies, ...process.env })
  } catch (err) {
    if (err instanceof ConfigError) {
      const detail = err.details?.[0]
      const why = detail === undefined ? err.message : `${detail.path}: ${detail.message}`
      refuseInit(
        `Error: the ${outputPath} built from ${joinNames(displays)} does not validate: ${why}. Nothing changed.`,
      )
    }
    throw err
  }

  // 4. The markers, the output path, and every target directory's writability.
  if (existsSync(manifestPath)) {
    refuseInit(
      `Error: ${MANIFEST_FILE} exists; this project was already adopted. Run ${undo} first. Nothing changed.`,
    )
  }
  for (const file of changed) {
    if (existsSync(file.path + BACKUP_SUFFIX)) {
      refuseInit(
        `Error: ${file.display}${BACKUP_SUFFIX} already exists; this file was already adopted. Run ${undo} first. Nothing changed.`,
      )
    }
  }
  if (existsSync(outputAbs) && !force) {
    refuseInit(`Error: ${outputPath} already exists. Use --force to overwrite.`)
  }
  const outputBackupPath = force && existsSync(outputAbs) ? outputAbs + BACKUP_SUFFIX : null
  if (outputBackupPath !== null && existsSync(outputBackupPath)) {
    refuseInit(
      `Error: ${outputPath}${BACKUP_SUFFIX} already exists; this file was already adopted. Run ${undo} first. Nothing changed.`,
    )
  }
  for (const dir of new Set([...changed.map((f) => dirname(f.path)), dirname(outputAbs), cwd])) {
    try {
      accessSync(dir, constants.W_OK)
    } catch (err) {
      refuseInit(`Error: ${dir} is not writable (${errnoCode(err)}). Nothing changed.`)
    }
  }

  // Nothing refuses past this point without a way back, so the plan is printed now.
  for (const line of plan.lines) console.error(line)

  // 5. Backups first: the client files, then the output under --force.
  const backupsWritten: string[] = []
  const removeBackups = async (): Promise<string[]> => {
    const left: string[] = []
    for (const backup of backupsWritten) {
      try {
        await unlink(backup)
      } catch {
        left.push(backup)
      }
    }
    return left
  }
  // A copy that failed part way can leave a partial destination: it is removed
  // with the backups already written, and any survivor is named.
  const refuseBackup = async (display: string, err: unknown, partial: string): Promise<never> => {
    const code = errnoCode(err)
    if (existsSync(partial)) backupsWritten.push(partial)
    const left = await removeBackups()
    if (left.length === 0)
      refuseInit(`Error: could not back up ${display} (${code}). Nothing changed.`)
    refuseInit(
      `Error: could not back up ${display} (${code}). Left behind: ${left.map((b) => displayUnder(cwd, b)).join(', ')} (delete ${left.length === 1 ? 'it' : 'them'}; nothing was adopted).`,
    )
  }
  const backupLines: string[] = []
  for (const file of changed) {
    try {
      await backupFile(file.path)
    } catch (err) {
      await refuseBackup(file.display, err, file.path + BACKUP_SUFFIX)
    }
    backupsWritten.push(file.path + BACKUP_SUFFIX)
    backupLines.push(`Backed up ${file.display} to ${file.display}${BACKUP_SUFFIX}`)
  }
  if (outputBackupPath !== null) {
    try {
      await backupFile(outputAbs)
    } catch (err) {
      await refuseBackup(outputPath, err, outputBackupPath)
    }
    backupsWritten.push(outputBackupPath)
    backupLines.push(`Backed up ${outputPath} to ${outputPath}${BACKUP_SUFFIX}`)
  }
  for (const line of backupLines) console.error(line)

  // 6. The manifest; a failure removes the backups or names every survivor.
  try {
    await writeManifest(manifestPath, {
      version: 1,
      output: outputAbs,
      output_backup: outputBackupPath,
      clients: changed.map((f) => ({ path: f.path, backup: f.path + BACKUP_SUFFIX })),
      created_at: new Date().toISOString(),
    })
  } catch (err) {
    const code = errnoCode(err)
    const left = await removeBackups()
    if (left.length === 0) {
      refuseInit(
        `Error: could not write ${MANIFEST_FILE} (${code}). The backups were removed; nothing changed.`,
      )
    }
    const clientLeft = left.filter((b) => b !== outputBackupPath).map((b) => displayUnder(cwd, b))
    const parts: string[] = []
    if (clientLeft.length > 0) {
      parts.push(`${clientLeft.join(', ')} (run ${undo} from this directory to restore them)`)
    }
    if (outputBackupPath !== null && left.includes(outputBackupPath)) {
      parts.push(`${outputPath}${BACKUP_SUFFIX} (delete it: ${outputPath} was not modified)`)
    }
    refuseInit(
      `Error: could not write ${MANIFEST_FILE} (${code}). Left behind: ${parts.join('; ')}.`,
    )
  }
  console.error(`Wrote ${MANIFEST_FILE} (undo reads it; tied to this directory)`)
  console.error(
    `${MANIFEST_FILE} and the ${BACKUP_SUFFIX} files are local to this machine; do not commit them.`,
  )

  // 7. The config, then 8. every client file; each through a temp sibling and rename.
  const written: string[] = []
  const writeOrFail = async (path: string, display: string, data: string): Promise<void> => {
    try {
      await writeFileAtomic(path, data)
    } catch (err) {
      const code = errnoCode(err)
      const tempLeft = existsSync(path + TEMP_SUFFIX)
      if (written.length === 0) {
        console.error(
          `Error: writing ${display} failed (${code}) before any client file was rewritten. Run ${undo} to clear the backups and the manifest.`,
        )
      } else {
        console.error(
          `Error: writing ${display} failed (${code}) after ${joinNames(written)} ${written.length === 1 ? 'was' : 'were'} written. Run ${undo} to restore everything.`,
        )
      }
      if (tempLeft) console.error(`Could not remove ${display}${TEMP_SUFFIX}; delete it.`)
      process.exit(1)
    }
    written.push(display)
  }
  await writeOrFail(outputAbs, outputPath, text)
  const doorPattern = `http://${ADOPT_LISTEN_HOST}:${String(ADOPT_LISTEN_PORT)}/mcp/<name>`
  console.error(
    `Created ${outputPath} (${String(plan.entries.length)} upstream${plan.entries.length === 1 ? '' : 's'}; doors at ${doorPattern})`,
  )
  for (const line of plan.outputLines) console.error(line)
  for (const file of plan.files) {
    await writeOrFail(file.path, file.display, file.text)
    console.error(
      `Rewrote ${file.display}: ${file.adopted.join(', ')} now point${file.adopted.length === 1 ? 's' : ''} at Helio`,
    )
    for (const line of file.notes) console.error(line)
  }

  // 9. The variables, the secret, the next actions, and the undo line.
  if (plan.variables.length > 0) {
    console.error(
      `Environment variables ${outputPath} needs (helio start and helio policy status): ${plan.variables.join(', ')}`,
    )
  }
  console.error('')
  console.error('Dashboard secret (shown once; the file stores only its SHA-256 digest):')
  console.error(`  ${secret}`)
  console.error('')
  console.error('Store it in your password manager. Use it to log in to the dashboard and')
  console.error('as the Bearer credential for sideband API clients (127.0.0.1:3100 by')
  console.error('default). If you lose it, run `helio secret`, paste the new digest into')
  console.error('dashboard.api_secret, and restart the proxy.')
  console.error('helio policy status needs this secret in HELIO_DASHBOARD_SECRET.')
  console.error('')
  const clientStep = plan.claudeUserFile
    ? 'Claude Code connects user-scope servers on its next start; no approval step.'
    : plan.claudeProjectFile
      ? 'In Claude Code, run `claude` and approve the project servers (`claude mcp list` stays at pending approval until you do).'
      : null
  console.error(
    `Next: run \`helio start\`. Restart your MCP client.${clientStep === null ? '' : ` ${clientStep}`}`,
  )
  console.error(`Undo: from this directory, ${undo}`)
}

/** `helio init --client [path] --undo`: restore the set the manifest names, else the backups the invocation can see. */
async function initClientUndoCommand(clientArg: string | true): Promise<void> {
  const cwd = process.cwd()
  const manifestPath = join(cwd, MANIFEST_FILE)
  let manifest: Manifest | null
  try {
    manifest = await readManifest(manifestPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (typeof code === 'string') {
      refuseInit(`Error: could not read ${MANIFEST_FILE} (${code}). Nothing changed.`)
    }
    refuseInit(`Error: ${MANIFEST_FILE} is not a manifest this version reads. Nothing changed.`)
  }
  const replacedLine = (display: string, bytes: number): string =>
    `Replaced ${display} with the backup (${String(bytes)} bytes). Edits since the adoption, if there were any, are discarded.`
  const restoreOrFail = async (
    items: ReadonlyArray<{ path: string; backup: string }>,
  ): Promise<Array<{ path: string; backup: string; bytes: number }>> => {
    try {
      return await restoreBackups(items)
    } catch (err) {
      refuseInit(
        `Error: could not restore a backup (${errnoCode(err)}). The remaining backups are still in place.`,
      )
    }
  }

  if (manifest !== null) {
    const restored = await restoreOrFail(manifest.clients)
    for (const item of restored)
      console.error(replacedLine(displayUnder(cwd, item.path), item.bytes))
    for (const client of manifest.clients) {
      if (!restored.some((r) => r.path === client.path)) {
        console.error(
          `No backup found for ${displayUnder(cwd, client.path)} (${displayUnder(cwd, client.backup)}); it was left as is.`,
        )
      }
    }
    const outputDisplay = displayUnder(cwd, manifest.output)
    if (manifest.output_backup !== null) {
      const [output] = await restoreOrFail([
        { path: manifest.output, backup: manifest.output_backup },
      ])
      if (output !== undefined) console.error(replacedLine(outputDisplay, output.bytes))
      else
        console.error(
          `No backup found for ${outputDisplay} (${displayUnder(cwd, manifest.output_backup)}); it was left in place.`,
        )
    } else if (existsSync(manifest.output)) {
      console.error(
        `${outputDisplay} was left in place (from ${MANIFEST_FILE}); delete it if you no longer want it.`,
      )
    } else {
      console.error(`${outputDisplay} was not written (from ${MANIFEST_FILE}); nothing to remove.`)
    }
    try {
      await unlink(manifestPath)
    } catch (err) {
      refuseInit(`Error: could not remove ${MANIFEST_FILE} (${errnoCode(err)}); delete it by hand.`)
    }
  } else {
    let candidates: ReadonlyArray<{ path: string; display: string }>
    if (clientArg === true) {
      candidates = PROJECT_CLIENT_FILES.map((f) => ({
        path: join(cwd, ...f.display.split('/')),
        display: f.display,
      }))
    } else {
      const kind = classifyClientPath(clientArg)
      if (!kind.ok) {
        refuseInit(
          `Error: ${clientArg === '' ? '""' : clientArg} is not a client config Helio adopts (accepted: ${ACCEPTED_CLIENT_PATHS}). Nothing changed.`,
        )
      }
      candidates = [{ path: resolve(cwd, clientArg), display: clientArg }]
    }
    const items = candidates.map((c) => ({
      path: c.path,
      backup: c.path + BACKUP_SUFFIX,
      display: c.display,
    }))
    if (!items.some((i) => existsSync(i.backup))) {
      refuseInit(
        `Error: no backup found for ${items.map((i) => `${i.display} (${i.display}${BACKUP_SUFFIX})`).join(', ')} and no manifest. Nothing to undo.`,
      )
    }
    const restored = await restoreOrFail(items)
    for (const item of restored) {
      const display = items.find((i) => i.path === item.path)?.display ?? item.path
      console.error(replacedLine(display, item.bytes))
    }
    console.error(
      'No manifest found; the helio.yaml this adoption wrote was not recorded and is left in place.',
    )
  }
  console.error('Restart your MCP client to pick the restored files up.')
}

function secretCommand(): void {
  const secret = randomBytes(32).toString('hex')
  console.log(`secret: ${secret}`)
  console.log(`digest: ${secretDigest(secret)}`)
}

async function configHashCommand(configPath: string): Promise<void> {
  try {
    const source = await readConfigSource(configPath)
    console.log(source.sha256)
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Error: ${err.message}`)
      process.exit(1)
    }
    throw err
  }
}

async function validateCommand(configPath: string): Promise<void> {
  try {
    const config = await loadConfig(configPath)

    // Also compile policies and budgets to catch invalid globs, regex
    // patterns, etc.
    const { warnings } = compilePolicies(config.policies)
    for (const w of warnings) {
      const label = w.ruleName ? `rule "${w.ruleName}"` : `rule ${String(w.ruleIndex)}`
      console.error(`Warning: policy ${label}: ${w.message}`)
    }
    compileBudgets(config.budgets)

    // Start warns too (before its connect loop); validate is the cheap
    // preflight an operator runs first, so it warns as well.
    if (isNamedConfig(config)) {
      warnIfManyUpstreams(config)
    }
    warnIfStdioUrlIgnored(config)

    // The audit directory is a fact about the host that will run start,
    // which need not be this one (issue #388): warn, do not refuse.
    const auditProblem = auditPathProblem(config.audit.path)
    if (auditProblem !== undefined) {
      console.error(`Warning: ${auditProblem} (helio start will refuse this path)`)
    }

    if (config.dashboard.enabled && !getBundledDashboardDistPath()) {
      console.error(
        'Invalid config: dashboard.enabled is true but bundled dashboard assets are missing. ' +
          DASHBOARD_ASSETS_RECOVERY_MESSAGE_FOR_VALIDATE,
      )
      process.exit(1)
    }

    const ruleCount = config.policies.rules.length
    const budgetCount = config.budgets.length
    console.error(
      `Config is valid: ${configPath} (${String(ruleCount)} policy rule${ruleCount !== 1 ? 's' : ''}, ` +
        `${String(budgetCount)} budget${budgetCount !== 1 ? 's' : ''})`,
    )
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`Invalid config: ${err.message}`)
      printConfigErrorDetails(err)
      process.exit(1)
    }
    const line = compileFailureLine(err)
    if (line !== undefined) {
      console.error(line)
      process.exit(1)
    }
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

interface ExportOptions {
  config: string
  format: string
  budgets?: string
  tool?: string
  decision?: string
  reason?: string
  session?: string
  upstream?: string
  from?: string
  to?: string
  limit: string
}

async function exportCommand(opts: ExportOptions): Promise<void> {
  // Strict validation: an audit-export tool must never silently truncate.
  // parseInt-style leniency would turn "--limit 1e3" into 1 record.
  const parsedLimit = Number(opts.limit)
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
    console.error(
      `Error: --limit must be an integer between 1 and ${String(EXPORT_MAX_RECORDS)} (got "${opts.limit}")`,
    )
    process.exit(1)
  }
  const limit = Math.min(parsedLimit, EXPORT_MAX_RECORDS)

  // The audit filter flags have no meaning against the budget ledger; a
  // silently ignored filter would make a truncated-looking export lie.
  if (opts.budgets !== undefined) {
    const conflicting = (
      [
        ['--tool', opts.tool],
        ['--decision', opts.decision],
        ['--reason', opts.reason],
        ['--session', opts.session],
        ['--upstream', opts.upstream],
        ['--from', opts.from],
        ['--to', opts.to],
      ] as const
    ).filter(([, value]) => value !== undefined)
    if (conflicting.length > 0) {
      console.error(
        'Error: --budgets cannot be combined with audit filters ' +
          `(${conflicting.map(([flag]) => flag).join(', ')})`,
      )
      process.exit(1)
    }
  }

  const config = await loadConfigForReader(opts.config, {
    command: 'helio export',
    presentsSecret: false,
  })

  const auditProblem = auditPathProblem(config.audit.path)
  if (auditProblem !== undefined) throw new StartupError(`Invalid config: ${auditProblem}`)

  const store = new AuditStore({
    path: config.audit.path,
    retention: config.audit.retention,
    includeResponses: config.audit.include_responses,
    cleanupIntervalMs: 0, // No cleanup timer for one-shot CLI
  })

  try {
    // Budget ledger export (issue #155): same database file, the ledger's
    // own tables. Newest first — the ledger export's order everywhere.
    if (opts.budgets !== undefined) {
      const ledger = new BudgetLedger({ database: store.database })
      const page = ledger.listEventsForExport(opts.budgets, limit)

      if (opts.format === 'csv') {
        console.log(budgetEventsToCsv(page.events))
      } else {
        console.log(JSON.stringify(page.events, null, 2))
      }

      console.error(`Exported ${String(page.events.length)} of ${String(page.total)} records`)
      return
    }

    const result = store.listForExport(
      {
        tool_name: opts.tool,
        policy_decision: opts.decision,
        block_reason: opts.reason,
        session_id: opts.session,
        upstream: opts.upstream,
        from: opts.from,
        to: opts.to,
      },
      limit,
    )

    if (opts.format === 'csv') {
      writeCsv(result.records)
    } else {
      console.log(JSON.stringify(result.records, null, 2))
    }

    console.error(`Exported ${String(result.records.length)} of ${String(result.total)} records`)
  } finally {
    store.close()
  }
}

function writeCsv(records: readonly AuditRecord[]): void {
  console.log(CSV_HEADERS.join(','))

  for (const r of records) {
    const values = CSV_HEADERS.map((h) => {
      const val: unknown = r[h]
      if (val === null || val === undefined) return ''
      if (typeof val === 'boolean') return val ? 'true' : 'false'
      if (typeof val === 'number') return String(val)
      if (typeof val === 'string') return csvEscape(val)
      return ''
    })
    console.log(values.join(','))
  }
}

// ---------------------------------------------------------------------------
// Shutdown
// ---------------------------------------------------------------------------

function registerShutdown(
  handle: ServerHandle,
  annotationPrimes?: ReadonlyArray<AnnotationPrimeController>,
  closeForwarders?: ReadonlyArray<() => Promise<void>>,
  auditWriter?: AuditWriter,
  configWatcher?: ConfigWatcher,
  killSwitchPoller?: MarkerPoller,
  sidebandHandle?: ServerHandle,
  evidenceStore?: EvidenceStore,
  approvalRouter?: ApprovalRouter,
  approvalQueue?: ApprovalQueue,
  rateLimiter?: RateLimiter,
  spendLimiter?: SpendLimiter,
  budgetEngine?: BudgetEngine,
  closeDashboardApp?: () => void,
  dashboardHandle?: ServerHandle,
  eventBus?: DashboardEventBus,
  governanceService?: GovernanceService,
): void {
  let isShuttingDown = false
  const shutdown = () => {
    if (isShuttingDown) return
    isShuttingDown = true
    console.error('\n[helio] Shutting down...')
    const forceShutdownTimer = setTimeout(() => {
      console.error('[helio] Forced shutdown after timeout')
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS)
    forceShutdownTimer.unref()

    void closeResources({
      handle,
      annotationPrimes,
      closeForwarders,
      auditWriter,
      configWatcher,
      killSwitchPoller,
      sidebandHandle,
      evidenceStore,
      approvalRouter,
      approvalQueue,
      rateLimiter,
      spendLimiter,
      budgetEngine,
      closeDashboardApp,
      dashboardHandle,
      eventBus,
      governanceService,
    })
      .then(() => {
        clearTimeout(forceShutdownTimer)
        process.exit(0)
      })
      .catch((err: unknown) => {
        clearTimeout(forceShutdownTimer)
        console.error('[helio] Error during shutdown:', err)
        process.exit(1)
      })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

interface PolicyStatusOptions {
  config: string
  format: string
  window: string
}

/**
 * `helio policy status` (issue #396): the authority report of the RUNNING
 * proxy, read through its dashboard API, because the primed surface lives
 * only in that process. Every refusal is one StartupError line; the read
 * itself is the shared `fetchPolicyStatus` (#400), whose codes map onto
 * the lines below.
 */
async function policyStatusCommand(opts: PolicyStatusOptions): Promise<void> {
  if (opts.format !== 'text' && opts.format !== 'json') {
    throw new StartupError(`Error: --format must be text or json (got "${opts.format}")`)
  }
  const window = parseStatusWindow(opts.window)
  if (!window.ok) throw new StartupError(`Error: --${window.error}`)

  const config = await loadConfigForReader(opts.config, {
    command: 'helio policy status',
    presentsSecret: true,
  })

  const result = await fetchPolicyStatus(config, opts.config, opts.window)
  if (!result.ok) {
    const { base, source, message } = result.detail
    switch (result.code) {
      case 'dashboard_disabled':
        throw new StartupError(
          `Error: helio policy status reads the running proxy through the dashboard API, and ` +
            `dashboard.enabled is false in ${opts.config}. Enable the dashboard and restart helio start.`,
        )
      case 'secret_is_digest':
        throw new StartupError(
          `Error: the dashboard secret from ${source ?? 'the config'} is a sha256: digest; present the ` +
            `secret itself (the value helio init printed) in HELIO_DASHBOARD_SECRET and rerun`,
        )
      case 'no_proxy_answered':
        throw new StartupError(
          `Error: cannot reach the Helio dashboard API at ${base} (is helio start running with dashboard.enabled: true?)`,
        )
      case 'secret_refused':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} refused the secret from ${source ?? 'no source (none was found)'}; ` +
            `set HELIO_DASHBOARD_SECRET to the secret helio init printed and rerun`,
        )
      case 'status_unavailable':
      case 'api_error':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} answered: ${message ?? 'HTTP error'}`,
        )
    }
  }
  if (opts.format === 'json') {
    console.log(JSON.stringify(result.report, null, 2))
    return
  }
  console.log(renderPolicyStatusText(result.report))
}

// ---------------------------------------------------------------------------
// report activation (issue #400)
// ---------------------------------------------------------------------------

interface ReportActivationOptions {
  config: string
  window: string
  format: string
  out?: string
  force: boolean
  includeNames: boolean
}

/** The persisted window `helio report activation` reads when none is asked for. */
const DEFAULT_REPORT_WINDOW = '7d'

/** The fixed sentence the operator's stderr line opens with, per absent-snapshot code. */
const SNAPSHOT_ABSENT_STDERR: Readonly<Record<SnapshotAbsentReason, string>> = {
  no_proxy_answered: 'No proxy answered on the configured dashboard port',
  dashboard_disabled: 'The dashboard is disabled in the config file',
  secret_is_digest: 'The dashboard secret found is a sha256: digest, not the secret',
  secret_refused: 'The proxy refused the dashboard secret',
  status_unavailable:
    'A process answered but serves no policy status (a library embedding, not helio start)',
  api_error: 'The proxy answered with an error',
}

/** The three store reads of the report, with the store closed whatever happens. */
function readActivationFacts(
  store: AuditStore,
  since: string,
): {
  persisted: PersistedSummary
  activationWindow: ActivationWindow
  timeline: ActivationTimeline
} {
  try {
    return {
      persisted: store.persistedSummary(since),
      activationWindow: store.activationWindow(since),
      timeline: store.activationTimeline(),
    }
  } finally {
    store.close()
  }
}

/**
 * `helio report activation` (issue #400): one redacted artifact from two
 * sources. The audit database on disk is opened the way `helio export`
 * opens it (migration, index build and retention purge included) and is
 * always read; a missing file is refused, never created. The running proxy
 * is asked through `fetchPolicyStatus` and its absence is one stated reason.
 * Every refusal that leaves nothing to print is one StartupError line
 * before any open or socket; nothing in the artifact carries a path, a
 * host, a hash or a secret's source.
 */
async function reportActivationCommand(opts: ReportActivationOptions): Promise<void> {
  if (opts.format !== 'text' && opts.format !== 'json') {
    throw new StartupError(`Error: --format must be text or json (got "${opts.format}")`)
  }
  const window = parseStatusWindow(opts.window)
  if (!window.ok) throw new StartupError(`Error: --${window.error}`)
  if (opts.force && opts.out === undefined) {
    throw new StartupError('Error: --force applies only with --out')
  }
  if (opts.out !== undefined && !opts.force && existsSync(opts.out)) {
    throw new StartupError(`Error: ${opts.out} already exists. Pass --force to overwrite it.`)
  }
  if (opts.out !== undefined) {
    let parent: Stats
    try {
      parent = statSync(dirname(opts.out))
    } catch (err) {
      throw new StartupError(cannotWriteFrom(opts.out, err))
    }
    if (!parent.isDirectory()) throw new StartupError(cannotWriteLine(opts.out, 'ENOTDIR'))
  }

  const config = await loadConfigForReader(opts.config, {
    command: 'helio report activation',
    presentsSecret: true,
  })
  const source = await readConfigSource(opts.config)
  const store = openAuditStoreForRead(config.audit.path, config)

  const now = new Date()
  const since = windowSince(now, window.ms)
  const facts = readActivationFacts(store, since)
  const { persisted, activationWindow, timeline } = facts
  const newest = timeline.newest_record_hash
  const sameFile: ConfigFileVsLastPolicyWrite =
    newest === null
      ? 'no_record'
      : newest.hash === null
        ? 'no_hash'
        : newest.hash === source.sha256
          ? 'match'
          : 'mismatch'

  const snapshot = await fetchPolicyStatus(config, opts.config, opts.window)
  if (!snapshot.ok) {
    console.error(
      `Snapshot: ${SNAPSHOT_ABSENT_STDERR[snapshot.code]} (dashboard ${snapshot.detail.base}, config ${opts.config})`,
    )
  }

  const report = buildActivationReport({
    now,
    helioVersion: VERSION,
    window: opts.window,
    windowMs: window.ms,
    retention: config.audit.retention,
    includeNames: opts.includeNames,
    configFileVsLastPolicyWrite: sameFile,
    persisted,
    activationWindow,
    timeline,
    snapshot: snapshot.ok
      ? { ok: true, report: snapshot.report }
      : { ok: false, code: snapshot.code },
  })
  const rendered =
    opts.format === 'json' ? JSON.stringify(report, null, 2) : renderActivationText(report)
  if (opts.out === undefined) {
    console.log(rendered)
    return
  }
  const text = `${rendered}\n`
  await writeOrRefuse(opts.out, text)
  console.error(`Wrote ${opts.out} (${opts.format}, ${String(Buffer.byteLength(text))} bytes)`)
}

/**
 * The read commands' one open of the audit database (`helio report
 * activation`, `helio policy simulate`): `auditPathProblem` refuses a path
 * that cannot hold a database as an `Invalid config:` line; `:memory:` and
 * a file that does not exist are refused with the guidance line and never
 * created; a SQLite open failure becomes one `Error:` line; the store's
 * own clean-break StartupError and anything else pass through unchanged.
 * The constructor runs the retention purge with the config's retention
 * before anything is read, so the caller's retention is the deployed one.
 */
function openAuditStoreForRead(auditPath: string, config: HelioConfig): AuditStore {
  const auditProblem = auditPathProblem(auditPath)
  if (auditProblem !== undefined) throw new StartupError(`Invalid config: ${auditProblem}`)
  if (auditPath === ':memory:' || !existsSync(auditPath)) {
    throw new StartupError(
      `Error: no audit database at ${auditPath}. helio start writes it on the first ` +
        'governed call; nothing has been recorded on this machine.',
    )
  }
  try {
    return new AuditStore({
      path: auditPath,
      retention: config.audit.retention,
      includeResponses: config.audit.include_responses,
      cleanupIntervalMs: 0,
    })
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string' && code.startsWith('SQLITE_')) {
      const message = err instanceof Error ? err.message : String(err)
      throw new StartupError(`Error: audit.path: cannot open ${auditPath} (${code}: ${message})`)
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// helio policy simulate (issue #490)
// ---------------------------------------------------------------------------

interface PolicySimulateOptions {
  config: string
  auditDb?: string
  since?: string
  until?: string
  upstream?: string
  session?: string
  configSha?: string
  acrossConfigs: boolean
  format: string
  failOnChange: boolean
  demo: boolean
}

/** The candidate files the command looks for when none is named, in the working directory. */
const CANDIDATE_DEFAULTS = ['helio.candidate.yaml', 'helio.candidate.yml'] as const

/** A `--config-sha` value: a lowercase hex prefix of a config hash, 8 to 64 characters. */
const CONFIG_SHA_PATTERN = /^[0-9a-f]{8,64}$/

/** The reader both files of a simulation load as; neither presents a secret to a proxy. */
const SIMULATE_READER: ConfigReader = { command: 'helio policy simulate', presentsSecret: false }

/**
 * The candidate path: the positional as given; under --demo the deployed
 * file itself (the acceptance run); else the one default present in the
 * working directory, two present or none refused with the choice stated.
 */
function resolveCandidatePath(
  candidate: string | undefined,
  demo: boolean,
  configPath: string,
): string {
  if (candidate !== undefined) return candidate
  if (demo) return configPath
  const present = CANDIDATE_DEFAULTS.filter((name) => existsSync(name))
  const only = present[0]
  if (present.length === 1 && only !== undefined) return only
  if (present.length === 0) {
    throw new StartupError(
      'Error: no candidate given and no helio.candidate.yaml here. ' +
        'Pass the candidate file: helio policy simulate <candidate>.',
    )
  }
  throw new StartupError(
    `Error: two candidate files here (${present.join(', ')}); pass the one to simulate.`,
  )
}

/**
 * The replay window from --since and --until: the config duration grammar
 * with no cap (the replay is bounded by retention), an instant the Date
 * range cannot hold refused before it can throw, --until an ISO 8601
 * instant not earlier than --since.
 */
function parseSimulateWindow(
  opts: Pick<PolicySimulateOptions, 'since' | 'until'>,
  now: Date,
): { readonly from?: string; readonly to?: string } {
  let from: string | undefined
  let to: string | undefined
  if (opts.since !== undefined) {
    if (!durationSchema.safeParse(opts.since).success) {
      throw new StartupError('Error: --since must be a duration (for example 24h or 7d)')
    }
    const instant = new Date(now.getTime() - parseDuration(opts.since))
    if (!Number.isFinite(instant.getTime())) {
      throw new StartupError(`Error: --since is too long to replay (got ${opts.since})`)
    }
    from = instant.toISOString()
  }
  if (opts.until !== undefined) {
    const ms = Date.parse(opts.until)
    if (Number.isNaN(ms)) throw new StartupError('Error: --until must be an ISO 8601 instant')
    to = new Date(ms).toISOString()
    if (from !== undefined && to < from) {
      throw new StartupError('Error: --until is earlier than --since')
    }
  }
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
}

/**
 * Load and compile the candidate the way validate does: the reader's lines
 * for a file that does not load (a missing file, an unset placeholder, a
 * schema failure), the compile warnings on stderr, the one compile-failure
 * line as a StartupError. Nothing is opened before this returns.
 */
async function loadSimulationCandidate(path: string): Promise<PolicySimulationCandidate> {
  let source: ConfigSource
  let config: HelioConfig
  try {
    source = await readConfigSource(path)
    config = parseConfigSource(source, path).config
  } catch (err) {
    exitOnReaderConfigError(err, path, SIMULATE_READER)
  }
  try {
    const { warnings } = compilePolicies(config.policies)
    for (const w of warnings) {
      const label = w.ruleName ? `rule "${w.ruleName}"` : `rule ${String(w.ruleIndex)}`
      console.error(`Warning: policy ${label}: ${w.message}`)
    }
    compileBudgets(config.budgets)
  } catch (err) {
    const line = compileFailureLine(err)
    if (line !== undefined) throw new StartupError(line)
    throw err
  }
  return { config, source }
}

/**
 * The epoch the run selects: the harness's own selector for --across-configs
 * and the default, and for --config-sha the one hash of the window the
 * prefix names, resolved here over the same filters the harness lists
 * with; an ambiguous or unknown prefix is refused before any replay, the
 * unknown one naming what the window holds in the prefixes the JSON emits.
 */
function resolveEpochSelector(
  store: AuditStore,
  opts: Pick<PolicySimulateOptions, 'acrossConfigs' | 'configSha'>,
  filters: ReplayFilters,
): { readonly kind: SimulationEpochSelector; readonly selector: PolicySimulationEpochSelector } {
  if (opts.acrossConfigs) return { kind: 'all', selector: 'all' }
  if (opts.configSha === undefined) return { kind: 'latest', selector: 'latest' }
  const runs = store.listConfigEpochs(filters)
  const hashes = [
    ...new Set(runs.flatMap((run) => (run.config_sha256 === null ? [] : [run.config_sha256]))),
  ]
  const matches = hashes.filter((hash) => hash.startsWith(opts.configSha ?? ''))
  const match = matches[0]
  if (matches.length === 1 && match !== undefined) {
    return { kind: 'config_sha', selector: { configSha256: match } }
  }
  if (matches.length > 1) {
    throw new StartupError(
      `Error: --config-sha ${opts.configSha} matches ${String(matches.length)} config epochs; pass more characters`,
    )
  }
  const prefixes = shortestUniquePrefixes(hashes)
  const held = [
    ...new Set(
      [...runs]
        .reverse()
        .map((run) =>
          run.config_sha256 === null ? 'unknown config' : (prefixes.get(run.config_sha256) ?? ''),
        ),
    ),
  ]
  throw new StartupError(
    `Error: no config epoch in the window has hash ${opts.configSha}...; the window holds: ` +
      (held.length === 0 ? 'no tool call' : held.join(', ')),
  )
}

async function policySimulateCommand(
  candidateArg: string | undefined,
  opts: PolicySimulateOptions,
  configFromCli: boolean,
): Promise<void> {
  if (opts.format !== 'text' && opts.format !== 'json') {
    throw new StartupError(`Error: --format must be text or json (got "${opts.format}")`)
  }
  if (opts.acrossConfigs && opts.configSha !== undefined) {
    throw new StartupError('Error: --across-configs and --config-sha do not combine')
  }
  if (opts.configSha !== undefined && !CONFIG_SHA_PATTERN.test(opts.configSha)) {
    throw new StartupError('Error: --config-sha must be 8 to 64 lowercase hex characters')
  }
  const now = new Date()
  const window = parseSimulateWindow(opts, now)

  // The deployed file is always loaded: it names the database, the retention
  // the open purges with, the environment the record carries, and its bytes
  // let the limiter pin resolve the rows it decided. Under --demo it is the
  // demo config unless -c was given.
  const configPath = opts.demo && !configFromCli ? DEMO_CONFIG_FILE : opts.config
  const config = await loadConfigForReader(configPath, SIMULATE_READER)
  const deployed = await readConfigSource(configPath)
  const candidatePath = resolveCandidatePath(candidateArg, opts.demo, configPath)
  const candidate = await loadSimulationCandidate(candidatePath)

  const auditPath = opts.auditDb ?? config.audit.path
  const openedAt = new Date()
  const store = openAuditStoreForRead(auditPath, config)
  try {
    const filters: ReplayFilters = {
      ...window,
      ...(opts.upstream !== undefined ? { upstream: opts.upstream } : {}),
      ...(opts.session !== undefined ? { sessionId: opts.session } : {}),
    }
    const epoch = resolveEpochSelector(store, opts, filters)
    const annotationSource = opts.demo ? 'demo' : 'trail'
    const result = simulatePolicy({
      store,
      candidate,
      sources: [deployed],
      window,
      ...(opts.upstream !== undefined ? { upstream: opts.upstream } : {}),
      ...(opts.session !== undefined ? { sessionId: opts.session } : {}),
      epoch: epoch.selector,
      annotations: opts.demo ? demoAnnotationSource() : trailAnnotationSource(store),
    })
    const reloads = result.epochs.flatMap((run, index) =>
      run.selected
        ? [store.epochReloads(run, result.epochs[index - 1], result.epochs[index + 1])]
        : [],
    )
    const purged =
      store.purgedAtOpen > 0
        ? {
            before: new Date(
              openedAt.getTime() - parseDuration(config.audit.retention),
            ).toISOString(),
            rows: store.purgedAtOpen,
          }
        : null
    const input: SimulationReportInput = {
      result,
      candidateName: basename(candidatePath),
      annotationSource,
      window: {
        ...window,
        ...(opts.upstream !== undefined ? { upstream: opts.upstream } : {}),
        sessionFiltered: opts.session !== undefined,
      },
      epochSelector: epoch.kind,
      reloads,
      retention: config.audit.retention,
      purged,
      helioVersion: VERSION,
      generatedAt: now.toISOString(),
      recordId: null,
    }
    const report = buildSimulationReport(input)
    const text = renderSimulationText(report)

    // The one write, observed: the Wrote line and the JSON's record id come
    // from the row read back, never from the push.
    const selected = result.epochs.filter((run) => run.selected)
    const evidence: PolicySimulationEvidence = {
      candidate_sha256: result.candidate_sha256,
      helio_version: VERSION,
      baseline_config_sha256:
        epoch.kind === 'all' || selected.length !== 1 ? null : (selected[0]?.config_sha256 ?? null),
      epoch_selector: epoch.kind,
      epochs_simulated: selected.length,
      traffic_start: result.rows[0]?.timestamp ?? null,
      traffic_end: result.rows[result.rows.length - 1]?.timestamp ?? null,
      call_count: result.replayed,
      delta_count: report.deltas.total,
      deltas_deny: report.deltas.blocked,
      deltas_approval: report.deltas.unanswered + report.deltas.approval_recorded,
      deltas_limited: report.deltas.limited,
      deltas_dry_run: report.deltas.dry_run,
      deltas_allow: report.deltas.allowed,
      fidelity_warning_count: result.fidelity.warnings.length,
      skipped_rows: result.skipped.rejected + result.skipped.kill_switch,
      unreported: result.unreported,
      annotation_source: annotationSource,
    }
    const record = buildPolicySimulationRecord({
      candidatePath,
      environment: config.environment ?? null,
      evidence,
    })
    const recordId = writePolicySimulationRecord(store, record, result.candidate_sha256)

    if (result.warnings_suppressed > 0) {
      console.error(
        `${String(result.warnings_suppressed)} operational line(s) the policy pipeline would have printed live were not printed.`,
      )
    }
    if (recordId === null) {
      console.error(
        `Could not write the policy_simulation record to ${auditPath}; the run's report stands.`,
      )
    } else {
      console.error(`Wrote one policy_simulation record to ${auditPath}.`)
    }
    if (opts.format === 'json') {
      console.log(JSON.stringify({ ...report, provenance: { record_id: recordId } }, null, 2))
    } else {
      console.log(text)
    }
    if (opts.failOnChange && report.changed) process.exitCode = 2
  } finally {
    store.close()
  }
}

/**
 * A StartupError message is the complete operator diagnosis: print it
 * verbatim and exit 1, no stack, no rejection wrapper (#233, #388).
 * Anything else rethrows into the unhandledRejection crash path.
 */
// ---------------------------------------------------------------------------
// helio baseline accept (issue #60)
// ---------------------------------------------------------------------------

interface BaselineAcceptOptions {
  config: string
  upstream?: string
}

/** The first eight hex characters of the fingerprint's digest, for the operator line. */
function shortFingerprint(fingerprint: string): string {
  return createHash('sha256').update(fingerprint).digest('hex').slice(0, 8)
}

/**
 * Accept a drifted tool's current definition on the running proxy: load the
 * config (an unset secret placeholder names this command), refuse a door
 * argument the config cannot satisfy before any socket, then one POST to
 * the dashboard API. Every refusal is one `Error:` line and exit 1.
 */
async function baselineAcceptCommand(tool: string, opts: BaselineAcceptOptions): Promise<void> {
  const config = await loadConfigForReader(opts.config, {
    command: 'helio baseline accept',
    presentsSecret: true,
  })
  if (isNamedConfig(config)) {
    if (opts.upstream === undefined) {
      const names = config.upstreams.map((entry) => entry.name).join(', ')
      throw new StartupError(
        `Error: this config names its upstreams; pass --upstream <name> (one of: ${names})`,
      )
    }
  } else if (opts.upstream !== undefined) {
    throw new StartupError('Error: this config has a single upstream; drop --upstream')
  }
  const door = opts.upstream ?? 'the upstream'

  const result = await postBaselineAccept(config, opts.config, {
    tool,
    ...(opts.upstream === undefined ? {} : { upstream: opts.upstream }),
    actor: currentUserName(),
  })
  if (!result.ok) {
    const { base, source, message } = result.detail
    switch (result.code) {
      case 'dashboard_disabled':
        throw new StartupError(
          `Error: helio baseline accept reads the running proxy through the dashboard API, and ` +
            `dashboard.enabled is false in ${opts.config}. Enable the dashboard, set ` +
            'dashboard.api_secret and restart helio start.',
        )
      case 'secret_is_digest':
        throw new StartupError(
          `Error: the dashboard secret from ${source ?? 'the config'} is a sha256: digest; present the ` +
            `secret itself (the value helio init printed) in HELIO_DASHBOARD_SECRET and rerun`,
        )
      case 'no_proxy_answered':
        throw new StartupError(
          `Error: cannot reach the Helio dashboard API at ${base} (is helio start running with dashboard.enabled: true?)`,
        )
      case 'secret_refused':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} refused the secret from ${source ?? 'no source (none was found)'}; ` +
            `set HELIO_DASHBOARD_SECRET to the secret helio init printed and rerun`,
        )
      case 'baseline_accept_requires_secret':
        throw new StartupError(
          `Error: the running proxy's dashboard is in open mode (no dashboard.api_secret), and an ` +
            'acceptance needs a secret; set dashboard.api_secret and restart helio start',
        )
      case 'unknown_upstream':
        throw new StartupError(
          opts.upstream === undefined
            ? 'Error: the running proxy is not a single-upstream process, so it serves no door ' +
                `for this config; ${result.suggestion}`
            : `Error: no upstream named "${opts.upstream}" is served by the running proxy; ${result.suggestion}`,
        )
      case 'unknown_tool':
        throw new StartupError(`Error: no tool "${tool}" in the current tools/list of ${door}`)
      case 'door_not_primed':
        throw new StartupError(
          `Error: ${door} has not primed yet; retry once "Annotation cache primed" has printed`,
        )
      case 'not_drifted':
        throw new StartupError(`Error: "${tool}" is not drifted on ${door}; nothing to accept`)
      case 'ambiguous_definition':
        throw new StartupError(
          `Error: "${tool}" is listed more than once by ${door}; Helio cannot accept an ambiguous ` +
            'definition, fix the upstream',
        )
      case 'baseline_limit':
        throw new StartupError(
          `Error: the current definition of "${tool}" does not fit the 4 MiB of definitions Helio ` +
            `baselines per upstream; shorten it on ${door}`,
        )
      case 'api_error':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} answered: ${message ?? 'HTTP error'}`,
        )
    }
  }
  const { accepted } = result
  const posture = accepted.persisted ? 'persisted' : 'memory only, persist_baselines is false'
  console.error(
    `Accepted the current definition of "${accepted.tool}" on ${door} as its baseline ` +
      `(was ${shortFingerprint(accepted.previous_fingerprint)}, now ` +
      `${shortFingerprint(accepted.fingerprint)}; ${posture})`,
  )
}

// ---------------------------------------------------------------------------
// helio baseline list (issue #60)
// ---------------------------------------------------------------------------

interface BaselineListOptions {
  config: string
  upstream?: string
  format: string
}

/**
 * The STATE cell of one baseline row: `drifted`, `ok` or `absent` from the
 * flags, then the markers `d` (absent and still drifted: `accept` refuses it
 * as unknown until the upstream lists it again, so neither `drifted` nor a
 * bare `absent` would tell the truth) and `r` (restored from disk and not
 * since accepted). On a door no live list has primed every row is a restored
 * row and reads `restored`, with no marker.
 */
function baselineState(entry: BaselineListEntryBody, primed: boolean): string {
  if (!primed) return 'restored'
  const word = entry.present ? (entry.drifted ? 'drifted' : 'ok') : 'absent'
  const markers = `${!entry.present && entry.drifted ? 'd' : ''}${entry.restored ? 'r' : ''}`
  return markers ? `${word} ${markers}` : word
}

/** Pad every cell of a column to its widest member, two spaces between columns. */
function renderColumns(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = []
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length)
    })
  }
  return rows.map((row) =>
    row
      .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd(),
  )
}

/** The text table of one door, under its header line. */
function renderBaselineDoor(door: BaselineListDoorBody, persisted: boolean): string[] {
  const name = door.upstream ?? 'the upstream'
  const posture = persisted ? 'persisted,' : 'memory only, persist_baselines: false;'
  const primed = door.primed ? 'primed' : 'not primed yet'
  const lines = [`Baselines of ${name} (${posture} ${String(door.baselines.length)}; ${primed})`]
  if (door.baselines.length === 0) {
    lines.push('(no baselines)')
    return lines
  }
  const minute = (iso: string | null) => (iso === null ? '-' : formatUtcMinute(iso))
  const rows: string[][] = [
    ['TOOL', 'STATE', 'FINGERPRINT', 'FIRST SEEN', 'LAST CONFIRMED', 'ACCEPTED'],
    ...door.baselines.map((entry) => [
      entry.tool,
      baselineState(entry, door.primed),
      entry.fingerprint_sha256.slice(0, 8),
      minute(entry.first_seen),
      minute(entry.last_confirmed),
      entry.accepted_at === null
        ? '-'
        : `${formatUtcMinute(entry.accepted_at)} by ${entry.accepted_by ?? 'unknown'}`,
    ]),
  ]
  return lines.concat(renderColumns(rows))
}

/**
 * List the running proxy's baselines per door: load the config, refuse a
 * door argument a singular config cannot satisfy before any socket (a named
 * config lists every door when none is given: this is a read), then one GET
 * to the dashboard API. JSON prints the route body verbatim.
 */
async function baselineListCommand(opts: BaselineListOptions): Promise<void> {
  if (opts.format !== 'text' && opts.format !== 'json') {
    throw new StartupError(`Error: --format must be text or json (got "${opts.format}")`)
  }
  const config = await loadConfigForReader(opts.config, {
    command: 'helio baseline list',
    presentsSecret: true,
  })
  if (!isNamedConfig(config) && opts.upstream !== undefined) {
    throw new StartupError('Error: this config has a single upstream; drop --upstream')
  }

  const result = await fetchBaselines(config, opts.config, opts.upstream)
  if (!result.ok) {
    const { base, source, message } = result.detail
    switch (result.code) {
      case 'dashboard_disabled':
        throw new StartupError(
          `Error: helio baseline list reads the running proxy through the dashboard API, and ` +
            `dashboard.enabled is false in ${opts.config}. Enable the dashboard, set ` +
            'dashboard.api_secret and restart helio start.',
        )
      case 'secret_is_digest':
        throw new StartupError(
          `Error: the dashboard secret from ${source ?? 'the config'} is a sha256: digest; present the ` +
            `secret itself (the value helio init printed) in HELIO_DASHBOARD_SECRET and rerun`,
        )
      case 'no_proxy_answered':
        throw new StartupError(
          `Error: cannot reach the Helio dashboard API at ${base} (is helio start running with dashboard.enabled: true?)`,
        )
      case 'secret_refused':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} refused the secret from ${source ?? 'no source (none was found)'}; ` +
            `set HELIO_DASHBOARD_SECRET to the secret helio init printed and rerun`,
        )
      case 'unknown_upstream':
        throw new StartupError(
          opts.upstream === undefined
            ? 'Error: the running proxy is not a single-upstream process, so it serves no door ' +
                `for this config; ${result.suggestion}`
            : `Error: no upstream named "${opts.upstream}" is served by the running proxy; ${result.suggestion}`,
        )
      case 'api_error':
        throw new StartupError(
          `Error: the Helio dashboard API at ${base} answered: ${message ?? 'HTTP error'}`,
        )
    }
  }
  if (opts.format === 'json') {
    console.log(JSON.stringify(result.body, null, 2))
    return
  }
  const blocks = result.body.doors.map((door) =>
    renderBaselineDoor(door, result.body.persist_baselines).join('\n'),
  )
  console.log(blocks.join('\n\n'))
}

// ---------------------------------------------------------------------------
// helio kill / helio resume (issue #402)
// ---------------------------------------------------------------------------

/** The user for the marker's informational line; never read by the proxy. */
function currentUserName(): string {
  try {
    return userInfo().username
  } catch {
    return process.env['USER'] ?? 'unknown'
  }
}

/**
 * `helio kill`: write the marker beside the config. Never loads, parses or
 * validates the config, and opens no network or audit store, so the
 * incident command cannot fail on YAML. The config path must be a file, so
 * a typo cannot leave a stray marker nobody polls.
 */
function killCommand(configPath: string): void {
  const config = statSync(configPath, { throwIfNoEntry: false })
  if (config === undefined || !config.isFile()) {
    throw new StartupError(
      `Error: no config file at ${configPath}; pass -c <path> to the helio.yaml the proxy runs`,
    )
  }
  const marker = markerPathFor(configPath)
  const existing = statSync(marker, { throwIfNoEntry: false })
  if (existing?.isFile()) {
    console.error(
      `Kill switch already ON: ${marker} exists (since ${formatUtcMinute(existing.mtime.toISOString())})`,
    )
    return
  }
  const written = writeMarker(marker, markerNote(currentUserName(), new Date()))
  if (!written.ok) {
    throw new StartupError(
      `Error: cannot write ${marker} (${written.code}). Run this where the config directory ` +
        'is writable (on the separate-user tier, as root)',
    )
  }
  console.error(
    `Kill switch ON: wrote ${marker}. Every Helio process polling it refuses every governed ` +
      `call within about a second. Resume with: helio resume -c ${configPath}`,
  )
}

/**
 * `helio resume`: remove the marker. An absent marker is not a failure (an
 * idempotent resume is what an incident wants); the lines say what a
 * memory-only halt still needs, because this command cannot lift one.
 */
function resumeCommand(configPath: string): void {
  const marker = markerPathFor(configPath)
  const removed = removeMarker(marker)
  if (!removed.ok) {
    throw new StartupError(
      `Error: cannot remove ${marker} (${removed.code}). Run this where the config directory is writable`,
    )
  }
  if (!removed.removed) {
    console.error(
      `No kill marker at ${marker}. A halt set through the API that could not write the ` +
        'marker, or by HELIO_KILL_SWITCH=1, ends with DELETE /api/kill-switch or a restart ' +
        'without the variable',
    )
    return
  }
  console.error(
    `Removed ${marker}. A Helio process killed by that file resumes within about a second ` +
      'and continues held approvals with their remaining time; a process also started with ' +
      'HELIO_KILL_SWITCH=1, or halted through the API because it could not write the marker, ' +
      'stays killed until DELETE /api/kill-switch or a restart without the variable. The ' +
      'proxy\'s own "Kill switch OFF" line is the proof it resumed',
  )
}

function exitOnStartupError(err: unknown): never {
  if (err instanceof StartupError) {
    console.error(err.message)
    process.exit(1)
  }
  throw err
}

const program = new Command()
  .name('helio')
  .description('Helio MCP governance proxy')
  .version(VERSION)

program
  .command('start')
  .description('Load config and start the proxy server')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option('--no-hot-reload', 'Disable policy hot-reload — config edits will require a restart')
  .action((opts: { config: string; hotReload?: boolean }) =>
    startCommand(opts.config, { config: opts.config, noHotReload: opts.hotReload === false }).catch(
      exitOnStartupError,
    ),
  )

program
  .command('init')
  .description('Scaffold a helio.yaml config file with commented defaults')
  .option('-o, --output <path>', 'Output file path', DEFAULT_CONFIG_PATH)
  .option('-f, --force', 'Overwrite existing file', false)
  .option(
    '--sandbox [dir]',
    `Write the sidecar layout (compose.yaml, helio/helio.yaml, helio/README.md) into <dir> (default: ${SANDBOX_DEFAULT_DIR}) instead of a helio.yaml`,
  )
  .option(
    '--client [path]',
    'Adopt an existing MCP client configuration: the project .mcp.json, .cursor/mcp.json and .vscode/mcp.json under the current directory, or the one file at <path>; backs each file up, writes a helio.yaml with every server as an upstream, and repoints the client at Helio',
  )
  .option('--undo', 'With --client: restore the backups the adoption wrote and remove them', false)
  .option(
    '--demo [dir]',
    `Write a directory of sample traffic (${DEMO_CONFIG_FILE}, an audit database of governed calls, a sample MCP upstream, README.md) into <dir> (default: ${DEMO_DEFAULT_DIR}) instead of a helio.yaml`,
  )
  .option(
    '--at <iso>',
    'With --demo: the instant the sample history ends, within the last 45 days (default: now, to the minute); one instant writes the same rows every time',
  )
  .action(
    (
      opts: {
        output: string
        force: boolean
        sandbox?: string | true
        client?: string | true
        undo: boolean
        demo?: string | true
        at?: string
      },
      command: Command,
    ) => {
      if (opts.client !== undefined && opts.sandbox !== undefined) {
        refuseInit('Error: --client does not combine with --sandbox.')
      }
      // The --demo refusals sit before the undo branch's return, so
      // `--demo --client --undo` never reaches the undo path.
      if (opts.demo !== undefined && opts.client !== undefined) {
        refuseInit('Error: --demo does not combine with --client.')
      }
      if (opts.demo !== undefined && opts.sandbox !== undefined) {
        refuseInit('Error: --demo does not combine with --sandbox.')
      }
      if (opts.demo !== undefined && opts.undo)
        refuseInit('Error: --demo does not combine with --undo.')
      if (opts.at !== undefined && opts.demo === undefined) {
        refuseInit('Error: --at applies only with --demo.')
      }
      if (opts.undo && opts.client === undefined) refuseInit('Error: --undo requires --client.')
      if (opts.undo && opts.client !== undefined) {
        if (command.getOptionValueSource('output') === 'cli') {
          refuseInit('Error: --output does not apply to --undo.')
        }
        if (opts.force) refuseInit('Error: --force does not apply to --undo.')
        return initClientUndoCommand(opts.client)
      }
      if (opts.client !== undefined) return initClientCommand(opts.client, opts.output, opts.force)
      if (opts.demo !== undefined) {
        if (command.getOptionValueSource('output') === 'cli') {
          refuseInit(
            'Error: --output does not apply to --demo; pass the directory as --demo <dir>.',
          )
        }
        return demoCommand(opts.demo === true ? DEMO_DEFAULT_DIR : opts.demo, {
          force: opts.force,
          ...(opts.at === undefined ? {} : { at: opts.at }),
        }).catch(exitOnStartupError)
      }
      if (opts.sandbox === undefined) {
        return initCommand(opts.output, opts.force).catch(exitOnStartupError)
      }
      if (command.getOptionValueSource('output') === 'cli') {
        console.error(
          'Error: --output does not apply to --sandbox; pass the directory as --sandbox <dir>.',
        )
        process.exit(1)
      }
      return sandboxCommand(opts.sandbox === true ? SANDBOX_DEFAULT_DIR : opts.sandbox, opts.force)
    },
  )

program
  .command('scan')
  .description(
    "Report an upstream's real tool surface: every tool, its hints and where they came from, the rule that covers it and the arguments a rule could match",
  )
  .option(
    '--upstream <target>',
    'The MCP server to scan: an http(s) URL, or an entry name of a named-upstreams config',
  )
  .option('--transport <transport>', 'With --upstream <url>: streamable-http (default) or sse')
  .option(
    '-c, --config <path>',
    'Path to helio.yaml, cross-checked for coverage; read only when passed, or when --upstream is a name or absent',
    DEFAULT_CONFIG_PATH,
  )
  .option('--format <format>', 'Output format: text or json', 'text')
  .option(
    '--write [path]',
    'Write a starter helio.yaml scaffolded from the scanned surface (default: helio.yaml)',
  )
  .option('--force', 'Overwrite an existing --write file', false)
  .action((opts: ScanOptions, command: Command) =>
    scanCommand(opts, command.getOptionValueSource('config') === 'cli').catch(exitOnStartupError),
  )

program
  .command('validate')
  .description('Validate a helio.yaml config file')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { config: string }) => validateCommand(opts.config))

program
  .command('secret')
  .description('Generate a dashboard secret and the digest to store as dashboard.api_secret')
  .action(() => {
    secretCommand()
  })

program
  .command('export')
  .description('Export audit records or a budget ledger to JSON or CSV')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option('-f, --format <format>', 'Output format: json or csv', 'json')
  .option('--budgets <name>', 'Export the named budget ledger instead of the audit trail')
  .option('--tool <name>', 'Filter by tool name')
  .option('--decision <decision>', 'Filter by policy decision')
  .option('--reason <reason>', 'Filter by block reason')
  .option('--session <id>', 'Filter by session ID')
  .option('--upstream <name>', 'Filter by upstream name')
  .option('--from <iso>', 'Start time (ISO 8601)')
  .option('--to <iso>', 'End time (ISO 8601)')
  .option('--limit <n>', 'Max records to export (up to 10000)', '1000')
  .action((opts: ExportOptions) => exportCommand(opts).catch(exitOnStartupError))

const configCommand = program.command('config').description('Inspect a helio.yaml config file')
configCommand
  .command('hash')
  .description('Print the SHA-256 of the config file bytes, the value HELIO_CONFIG_SHA256 pins')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { config: string }) => configHashCommand(opts.config))

const policyCommand = program
  .command('policy')
  .description(
    'Inspect the loaded policy against the running proxy, or replay the audit trail against a candidate',
  )
policyCommand
  .command('status')
  .description(
    'Report the authority surface, policy coverage and persisted calls of the running proxy',
  )
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option('--format <format>', 'Output format: text or json', 'text')
  .option('--window <duration>', 'Persisted window, 1m to 30d', DEFAULT_STATUS_WINDOW)
  .action((opts: PolicyStatusOptions) => policyStatusCommand(opts).catch(exitOnStartupError))
policyCommand
  .command('simulate [candidate]')
  .description(
    'Replay the audit trail against a candidate policy and report what would change; reads the audit database, needs no running proxy',
  )
  .option(
    '-c, --config <path>',
    'Path to the deployed helio.yaml (names audit.path)',
    DEFAULT_CONFIG_PATH,
  )
  .option(
    '--audit-db <path>',
    "Audit database to replay instead of the config's audit.path (opened with the config's retention: older rows are purged at open, and the run's record is written into it)",
  )
  .option(
    '--since <duration>',
    'Replay the trail from this long ago (for example 24h, 7d); default: the whole trail',
  )
  .option('--until <iso>', 'Replay the trail up to this ISO 8601 instant')
  .option('--upstream <name>', 'Only rows of this upstream door')
  .option('--session <id>', 'Only rows of this session')
  .option(
    '--config-sha <hash>',
    'Simulate the config epoch with this hash (a prefix of 8 or more characters)',
  )
  .option('--across-configs', 'Simulate every config epoch in the window in one pass', false)
  .option('--format <format>', 'Output format: text or json', 'text')
  .option('--fail-on-change', 'Exit 2 when any decision would change', false)
  .option(
    '--demo',
    "Replay the helio init --demo corpus with the sample server's listed definitions as the annotation source",
    false,
  )
  .action((candidate: string | undefined, opts: PolicySimulateOptions, command: Command) =>
    policySimulateCommand(candidate, opts, command.getOptionValueSource('config') === 'cli').catch(
      exitOnStartupError,
    ),
  )

const baselineCommand = program
  .command('baseline')
  .description('Inspect and accept tool definition baselines of the running proxy')
baselineCommand
  .command('accept <tool>')
  .description(
    "Accept a drifted tool's current definition as its baseline on the running proxy, lifting the block",
  )
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option('--upstream <name>', 'The upstream entry the tool belongs to (named-upstreams configs)')
  .action((tool: string, opts: BaselineAcceptOptions) =>
    baselineAcceptCommand(tool, opts).catch(exitOnStartupError),
  )
baselineCommand
  .command('list')
  .description('List the tool definition baselines the running proxy holds, per upstream door')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option(
    '--upstream <name>',
    'One upstream entry to list (named-upstreams configs; default: every door)',
  )
  .option('--format <format>', 'Output format: text or json', 'text')
  .action((opts: BaselineListOptions) => baselineListCommand(opts).catch(exitOnStartupError))

program
  .command('kill')
  .description(
    'Halt every governed call of the proxy running this config by writing its kill marker; helio resume lifts it',
  )
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { config: string }) => {
    try {
      killCommand(opts.config)
    } catch (err) {
      exitOnStartupError(err)
    }
  })

program
  .command('resume')
  .description('Lift the halt by removing the kill marker beside this config')
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .action((opts: { config: string }) => {
    try {
      resumeCommand(opts.config)
    } catch (err) {
      exitOnStartupError(err)
    }
  })

const reportCommand = program
  .command('report')
  .description('Write a report from the audit database and the running proxy')
reportCommand
  .command('activation')
  .description(
    'Write a redacted activation report: the timeline, the windowed counts and the running proxy snapshot',
  )
  .option('-c, --config <path>', 'Path to helio.yaml', DEFAULT_CONFIG_PATH)
  .option('--window <duration>', 'Window for the counts, 1m to 30d', DEFAULT_REPORT_WINDOW)
  .option('--format <format>', 'Output format: text or json', 'text')
  .option('--out <file>', 'Write the report to a file instead of stdout')
  .option('--force', 'Overwrite an existing --out file', false)
  .option('--include-names', 'Include tool, door and rule names (the default excludes them)', false)
  .action((opts: ReportActivationOptions) =>
    reportActivationCommand(opts).catch(exitOnStartupError),
  )

program.parse()
