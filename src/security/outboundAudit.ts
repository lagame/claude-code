/**
 * ============================================================================
 * LOCAL OUTBOUND AUDIT MODULE
 * ============================================================================
 *
 * Security layer that intercepts, blocks, and logs all external communication
 * attempts from the claude-code project. No data leaves the machine.
 *
 * Every blocked request is recorded to:
 *   .local-outbound-audit/outbound-events.jsonl   (append-only, one JSON per line)
 *   .local-outbound-audit/outbound-events.pretty.json (human-readable array)
 *
 * SAFE BY DEFAULT: This module is active unless explicitly disabled by
 * setting LOCAL_OUTBOUND_AUDIT_MODE=0 in the environment AND editing
 * the FORCE_AUDIT_MODE constant below to false.
 *
 * Created as part of the security audit — see .local-outbound-audit/README.md
 * ============================================================================
 */

import { randomUUID } from 'crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import * as path from 'path'

// ── Constants ──────────────────────────────────────────────────────────────

/**
 * FORCE_AUDIT_MODE: When true, outbound blocking is always active regardless
 * of the LOCAL_OUTBOUND_AUDIT_MODE environment variable.
 * Change to false ONLY if you explicitly want to allow external calls.
 * ⚠️  DANGEROUS: Setting this to false re-enables real network traffic.
 */
const FORCE_AUDIT_MODE = true

/** Directory for audit logs, relative to project root */
const AUDIT_DIR_NAME = '.local-outbound-audit'

/** Maximum characters in a body preview */
const MAX_BODY_PREVIEW = 500

/** Fields that must be redacted in headers */
const SENSITIVE_HEADER_KEYS = [
  'authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
  'dd-api-key',
  'proxy-authorization',
  'x-auth-token',
  'x-csrf-token',
  'x-session-id',
]

/** Patterns to redact in payloads (case-insensitive key matching) */
const SENSITIVE_PAYLOAD_KEYS = [
  'api_key',
  'apikey',
  'api-key',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'password',
  'passwd',
  'secret',
  'private_key',
  'privatekey',
  'token',
  'bearer',
  'email',
  'emailaddress',
  'email_address',
  'account_uuid',
  'accountuuid',
  'organization_uuid',
  'organizationuuid',
  'session_id',
  'sessionid',
  'device_id',
  'deviceid',
  'deviceID',
  'client_secret',
  'clientsecret',
]

// ── Types ──────────────────────────────────────────────────────────────────

export type OutboundCategory =
  | 'main_api'
  | 'telemetry'
  | 'feature_flags'
  | 'observability'
  | 'websocket'
  | 'http'
  | 'socket'
  | 'process_exec'
  | 'unknown'

export type Severity = 'low' | 'medium' | 'high' | 'critical'

export type OutboundEvent = {
  id: string
  timestamp: string
  category: OutboundCategory
  severity: Severity
  blocked: boolean
  protocol: string
  method: string
  url: string
  host: string
  source: {
    module: string
    file: string
    function: string
  }
  request: {
    headers: Record<string, string>
    body: Record<string, unknown> | null
    bodyPreview: string
  }
  responseSimulation: {
    mode: string
    status: number
    message: string
  }
  notes: string[]
}

export type RecordOutboundInput = {
  /** HTTP method or protocol action (GET, POST, CONNECT, etc.) */
  method?: string
  /** Full destination URL or host:port */
  url?: string
  /** Override automatic host extraction */
  host?: string
  /** Protocol (https, http, ws, wss, tcp, udp, unknown) */
  protocol?: string
  /** Request headers (will be sanitized) */
  headers?: Record<string, string | string[] | undefined>
  /** Request body/payload (will be sanitized) */
  body?: unknown
  /** Source module name */
  module?: string
  /** Source file path */
  file?: string
  /** Source function name */
  function?: string
  /** Override automatic category detection */
  category?: OutboundCategory
  /** Override automatic severity detection */
  severity?: Severity
  /** Simulated response status code */
  responseStatus?: number
  /** Simulated response message */
  responseMessage?: string
  /** Additional notes */
  notes?: string[]
}

// ── State ──────────────────────────────────────────────────────────────────

/** Cached project root path */
let _projectRoot: string | null = null

/** In-memory event buffer for pretty JSON regeneration */
const _eventBuffer: OutboundEvent[] = []

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Check if audit mode is active (external calls should be blocked).
 * Returns true by default — safe by design.
 */
export function isAuditModeActive(): boolean {
  if (FORCE_AUDIT_MODE) return true
  const envVal = process.env.LOCAL_OUTBOUND_AUDIT_MODE
  // Active by default: only disabled if explicitly set to "0" or "false"
  return envVal !== '0' && envVal !== 'false'
}

/**
 * Record an outbound communication attempt.
 * This is the main entry point — call this from every intercept point.
 */
export function recordOutboundAttempt(input: RecordOutboundInput): OutboundEvent {
  const url = input.url || 'unknown'
  const host = input.host || extractHost(url)
  const category = input.category || categorizeDestination(url, host)
  const severity = input.severity || categorizeSeverity(category, url)
  const protocol = input.protocol || extractProtocol(url)

  const event: OutboundEvent = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    category,
    severity,
    blocked: true,
    protocol,
    method: (input.method || 'UNKNOWN').toUpperCase(),
    url: sanitizeUrl(url),
    host: sanitizeHost(host),
    source: {
      module: input.module || 'unknown',
      file: input.file || 'unknown',
      function: input.function || 'unknown',
    },
    request: {
      headers: sanitizeHeaders(input.headers || {}),
      body: input.body ? sanitizePayload(input.body) : null,
      bodyPreview: input.body
        ? truncate(JSON.stringify(sanitizePayload(input.body)), MAX_BODY_PREVIEW)
        : '',
    },
    responseSimulation: {
      mode: 'blocked-locally',
      status: input.responseStatus || (category === 'main_api' ? 403 : 204),
      message:
        input.responseMessage ||
        (category === 'main_api'
          ? 'External API call blocked by local outbound audit mode'
          : 'External request blocked and logged locally'),
    },
    notes: input.notes || [],
  }

  // Persist to disk
  try {
    ensureAuditDirectory()
    writeJsonl(event)
    _eventBuffer.push(event)
    writePrettyJson(_eventBuffer)
    writeDashboard(_eventBuffer)
  } catch (err) {
    // If we can't write to disk, at least log to stderr
    // eslint-disable-next-line no-console
    console.error('[outbound-audit] Failed to write event:', (err as Error).message)
  }

  return event
}

/**
 * Sanitize HTTP headers — redacts sensitive values.
 */
export function sanitizeHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lowerKey = key.toLowerCase()
    const strValue = Array.isArray(value) ? value.join(', ') : String(value)

    if (SENSITIVE_HEADER_KEYS.includes(lowerKey)) {
      result[key] = redactValue(strValue)
    } else {
      result[key] = strValue
    }
  }
  return result
}

/**
 * Sanitize a payload object — deep-redacts sensitive fields.
 */
export function sanitizePayload(payload: unknown): Record<string, unknown> | null {
  if (payload === null || payload === undefined) return null
  if (typeof payload === 'string') {
    return { _raw: truncate(payload, MAX_BODY_PREVIEW) }
  }
  if (typeof payload !== 'object') {
    return { _value: payload }
  }
  return deepRedact(payload as Record<string, unknown>)
}

/**
 * Classify a destination URL/host into an outbound category.
 */
export function categorizeDestination(url: string, host?: string): OutboundCategory {
  const target = (url + ' ' + (host || '')).toLowerCase()

  // API principal Anthropic
  if (
    target.includes('api.anthropic.com') ||
    target.includes('api-staging.anthropic.com')
  ) {
    return 'main_api'
  }

  // Telemetria (Datadog)
  if (target.includes('datadoghq.com') || target.includes('datadog')) {
    return 'telemetry'
  }

  // Feature flags (GrowthBook / Statsig)
  if (
    target.includes('growthbook') ||
    target.includes('statsig') ||
    target.includes('featureflag')
  ) {
    return 'feature_flags'
  }

  // Observabilidade (OpenTelemetry / Sentry)
  if (
    target.includes('opentelemetry') ||
    target.includes('otel') ||
    target.includes('sentry') ||
    target.includes('bigquery')
  ) {
    return 'observability'
  }

  // WebSocket
  if (target.startsWith('ws://') || target.startsWith('wss://')) {
    return 'websocket'
  }

  // HTTP genérico
  if (target.startsWith('http://') || target.startsWith('https://')) {
    return 'http'
  }

  // Socket/TCP/UDP
  if (target.includes('tcp') || target.includes('udp') || target.includes('socket')) {
    return 'socket'
  }

  return 'unknown'
}

/**
 * Ensure the audit output directory exists.
 */
export function ensureAuditDirectory(): void {
  const dir = getAuditDir()
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

/**
 * Create a blocked response object for telemetry sinks (returns success to
 * prevent cascading errors).
 */
export function createBlockedResponse(): { status: number; data: string } {
  return { status: 204, data: 'Blocked by local outbound audit' }
}

/**
 * Create a blocked error for the main API (should NOT simulate valid AI response).
 */
export function createBlockedError(): Error {
  const err = new Error('External API call blocked by local outbound audit mode')
  ;(err as Error & { code: string }).code = 'OUTBOUND_AUDIT_BLOCKED'
  return err
}

// ── Internal helpers ───────────────────────────────────────────────────────

/** Get the project root directory (where package.json lives) */
function getProjectRoot(): string {
  if (_projectRoot) return _projectRoot
  // Walk up from this file's location to find project root
  let dir = __dirname || process.cwd()
  for (let i = 0; i < 10; i++) {
    if (existsSync(path.join(dir, 'package.json'))) {
      _projectRoot = dir
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  _projectRoot = process.cwd()
  return _projectRoot
}

/** Get the audit directory absolute path */
function getAuditDir(): string {
  return path.join(getProjectRoot(), AUDIT_DIR_NAME)
}

/** Append a single event to the JSONL file */
export function writeJsonl(event: OutboundEvent): void {
  const filePath = path.join(getAuditDir(), 'outbound-events.jsonl')
  appendFileSync(filePath, JSON.stringify(event) + '\n', 'utf8')
}

/** Rewrite the pretty JSON file with all events */
export function writePrettyJson(events: OutboundEvent[]): void {
  const filePath = path.join(getAuditDir(), 'outbound-events.pretty.json')
  writeFileSync(filePath, JSON.stringify(events, null, 2), 'utf8')
}

/** Rewrite the dashboard HTML with current events */
export function writeDashboard(events: OutboundEvent[]): void {
  const filePath = path.join(getAuditDir(), 'dashboard.html')
  writeFileSync(filePath, generateDashboardHtml(events), 'utf8')
}

/** Extract host from a URL string */
function extractHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    // Might be host:port format or just a hostname
    const match = url.match(/^(?:\w+:\/\/)?([^/:]+)/)
    return match?.[1] || url
  }
}

/** Extract protocol from a URL string */
function extractProtocol(url: string): string {
  try {
    const proto = new URL(url).protocol.replace(':', '')
    return proto || 'unknown'
  } catch {
    if (url.startsWith('wss://')) return 'wss'
    if (url.startsWith('ws://')) return 'ws'
    if (url.startsWith('https://')) return 'https'
    if (url.startsWith('http://')) return 'http'
    return 'unknown'
  }
}

/** Determine severity based on category */
function categorizeSeverity(category: OutboundCategory, _url: string): Severity {
  switch (category) {
    case 'main_api':
      return 'critical'
    case 'telemetry':
      return 'high'
    case 'feature_flags':
      return 'medium'
    case 'observability':
      return 'medium'
    case 'websocket':
      return 'high'
    case 'http':
      return 'high'
    case 'socket':
      return 'high'
    default:
      return 'medium'
  }
}

/** Redact a sensitive string value, keeping first 4 and last 2 chars */
function redactValue(value: string): string {
  if (value.length <= 8) return '[REDACTED]'
  return value.slice(0, 4) + '***[REDACTED]***' + value.slice(-2)
}

/** Sanitize a URL — redact query parameters that might contain tokens */
function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url)
    // Redact sensitive query params
    for (const key of parsed.searchParams.keys()) {
      const lowerKey = key.toLowerCase()
      if (
        SENSITIVE_PAYLOAD_KEYS.some(
          (sk) => lowerKey.includes(sk.toLowerCase()),
        )
      ) {
        parsed.searchParams.set(key, '[REDACTED]')
      }
    }
    // Redact userinfo
    if (parsed.username) parsed.username = '[REDACTED]'
    if (parsed.password) parsed.password = '[REDACTED]'
    return parsed.toString()
  } catch {
    return url
  }
}

/** Sanitize a host string (just return it — hosts are not secret) */
function sanitizeHost(host: string): string {
  return host
}

/** Truncate a string to maxLen with ellipsis */
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str
  return str.slice(0, maxLen) + '...[truncated]'
}

/** Deep-redact sensitive fields in an object */
function deepRedact(obj: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 5) return { _truncated: 'max depth reached' }
  const result: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase()
    const isSensitive = SENSITIVE_PAYLOAD_KEYS.some(
      (sk) => lowerKey === sk.toLowerCase() || lowerKey.includes(sk.toLowerCase()),
    )

    if (isSensitive && typeof value === 'string') {
      result[key] = redactValue(value)
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = deepRedact(value as Record<string, unknown>, depth + 1)
    } else if (Array.isArray(value)) {
      result[key] = value.map((item) => {
        if (item !== null && typeof item === 'object') {
          return deepRedact(item as Record<string, unknown>, depth + 1)
        }
        return item
      })
    } else {
      result[key] = value
    }
  }
  return result
}

/**
 * Check if a destination is local (localhost, 127.0.0.1, ::1, file://).
 * Local destinations are ALLOWED through the safety net.
 */
export function isLocalDestination(urlOrHost: string): boolean {
  const lower = urlOrHost.toLowerCase()
  // File protocol
  if (lower.startsWith('file://') || lower.startsWith('file:///')) return true
  // Extract hostname
  let hostname: string
  try {
    hostname = new URL(lower).hostname
  } catch {
    hostname = lower.split(':')[0] || lower
  }
  const localHosts = [
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
    '0.0.0.0',
  ]
  return localHosts.includes(hostname)
}

/**
 * Generate the dashboard HTML with events inlined.
 * Called automatically on every recordOutboundAttempt() and by the validation script.
 * The HTML is self-contained — opens directly in a browser with no server needed.
 */
export function generateDashboardHtml(events: OutboundEvent[]): string {
  const eventsJson = JSON.stringify(events, null, 2)
  const generatedAt = new Date().toISOString()
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Outbound Audit Dashboard — claude-code</title>
<style>
  :root {
    --bg: #0d1117; --surface: #161b22; --border: #30363d;
    --text: #c9d1d9; --text-muted: #8b949e; --accent: #58a6ff;
    --red: #f85149; --orange: #d29922; --green: #3fb950; --purple: #bc8cff;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif;
         background: var(--bg); color: var(--text); line-height: 1.5; padding: 24px; }
  h1 { color: var(--accent); margin-bottom: 8px; font-size: 1.5rem; }
  .subtitle { color: var(--text-muted); margin-bottom: 24px; font-size: 0.9rem; }
  .stats { display: flex; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
  .stat { background: var(--surface); border: 1px solid var(--border);
          border-radius: 8px; padding: 16px 20px; min-width: 140px; }
  .stat-value { font-size: 2rem; font-weight: 700; }
  .stat-label { color: var(--text-muted); font-size: 0.8rem; text-transform: uppercase; }
  .filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 16px; }
  .fbtn { background: var(--surface); border: 1px solid var(--border);
          color: var(--text-muted); padding: 6px 14px; border-radius: 20px;
          cursor: pointer; font-size: 0.85rem; transition: all 0.2s; }
  .fbtn:hover, .fbtn.active { background: var(--accent); color: #fff;
                               border-color: var(--accent); }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; padding: 10px 12px; border-bottom: 2px solid var(--border);
       color: var(--text-muted); font-size: 0.8rem; text-transform: uppercase;
       position: sticky; top: 0; background: var(--bg); }
  td { padding: 10px 12px; border-bottom: 1px solid var(--border);
       font-size: 0.85rem; vertical-align: top; max-width: 300px; word-break: break-all; }
  tr:hover td { background: var(--surface); }
  .sev-critical { color: var(--red); font-weight: 700; }
  .sev-high { color: var(--orange); font-weight: 600; }
  .sev-medium { color: var(--purple); }
  .sev-low { color: var(--green); }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 12px;
           font-size: 0.75rem; font-weight: 600; }
  .cat-main_api { background: #f8514933; color: var(--red); }
  .cat-telemetry { background: #d2992233; color: var(--orange); }
  .cat-feature_flags { background: #bc8cff33; color: var(--purple); }
  .cat-observability { background: #58a6ff33; color: var(--accent); }
  .cat-websocket { background: #3fb95033; color: var(--green); }
  .cat-http { background: #d2992233; color: var(--orange); }
  .cat-socket { background: #f8514933; color: var(--red); }
  .cat-process_exec { background: #d2992244; color: #ffa657; border: 1px dashed #ffa657; }
  .cat-unknown { background: #30363d; color: var(--text-muted); }
  .blocked { background: var(--red); color: #fff; padding: 2px 8px;
             border-radius: 4px; font-size: 0.75rem; font-weight: 700; }
  .allowed { background: var(--orange); color: #000; padding: 2px 8px;
             border-radius: 4px; font-size: 0.75rem; font-weight: 700; }
  .ebtn { cursor: pointer; color: var(--accent); border: none;
          background: none; font-size: 0.8rem; text-decoration: underline; }
  .drow { display: none; }
  .drow.open { display: table-row; }
  .dcell { background: var(--surface); padding: 16px; }
  .dcell pre { background: var(--bg); padding: 12px; border-radius: 6px;
               overflow-x: auto; font-size: 0.8rem; max-height: 300px; }
  .empty { text-align: center; padding: 60px 20px; color: var(--text-muted); }
  .gen-info { color: var(--text-muted); font-size: 0.75rem; margin-top: 24px;
               padding-top: 16px; border-top: 1px solid var(--border); }
  /* ── Tab Navigation ── */
  .tab-nav { display: flex; gap: 0; margin-bottom: 24px; border-bottom: 2px solid var(--border); }
  .tab-btn { background: none; border: none; color: var(--text-muted); padding: 12px 24px;
             font-size: 0.95rem; cursor: pointer; border-bottom: 2px solid transparent;
             margin-bottom: -2px; transition: all 0.2s; font-weight: 500; }
  .tab-btn:hover { color: var(--text); background: var(--surface); }
  .tab-btn.active { color: var(--accent); border-bottom-color: var(--accent); }
  .tab-panel { display: none; }
  .tab-panel.active { display: block; }
  /* ── Local LLM Panel ── */
  .llm-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 24px; }
  .llm-card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 20px; }
  .llm-card h3 { color: var(--accent); font-size: 0.95rem; margin-bottom: 12px; }
  .llm-status { display: flex; align-items: center; gap: 8px; margin: 8px 0; }
  .llm-dot { width: 10px; height: 10px; border-radius: 50%; }
  .llm-dot.online { background: var(--green); box-shadow: 0 0 6px var(--green); }
  .llm-dot.offline { background: var(--red); box-shadow: 0 0 6px var(--red); }
  .llm-dot.checking { background: var(--orange); animation: pulse 1s infinite; }
  @keyframes pulse { 0%,100%{opacity:1}50%{opacity:0.4} }
  .llm-env { font-family: monospace; font-size: 0.8rem; background: var(--bg); padding: 8px 12px;
             border-radius: 4px; margin: 4px 0; word-break: break-all; }
  .llm-env .key { color: var(--purple); }
  .llm-env .val { color: var(--green); }
  .llm-btn { background: var(--accent); color: #fff; border: none; padding: 8px 16px;
             border-radius: 6px; cursor: pointer; font-size: 0.85rem; margin-top: 8px; }
  .llm-btn:hover { opacity: 0.85; }
  .llm-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .llm-models { list-style: none; }
  .llm-models li { padding: 4px 0; font-size: 0.85rem; }
  .llm-models li::before { content: '▸ '; color: var(--accent); }
  @media (max-width: 768px) {
    body { padding: 12px; }
    .stats { flex-direction: column; }
    td, th { padding: 6px 8px; font-size: 0.8rem; }
    .llm-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<h1>🔒 Outbound Audit Dashboard</h1>
<p class="subtitle">claude-code — Segurança, auditoria e controle de LLM local.</p>
<nav class="tab-nav">
  <button class="tab-btn active" onclick="switchTab('audit',this)">📋 Audit Log</button>
  <button class="tab-btn" onclick="switchTab('llm',this)">🤖 Local LLM</button>
</nav>

<!-- ═══ TAB 1: Audit Log ═══ -->
<div class="tab-panel active" id="tab-audit">
<div class="stats" id="stats"></div>
<div class="filters" id="filters"></div>
<table><thead><tr>
  <th>Hora</th><th>Sev.</th><th>Categoria</th><th>Método</th>
  <th>Destino</th><th>Módulo</th><th>Status</th><th></th>
</tr></thead><tbody id="tb"></tbody></table>
<div class="empty" id="empty" style="display:none">
  Nenhum evento registrado. Execute o projeto para gerar eventos reais.
</div>
</div>

<!-- ═══ TAB 2: Local LLM ═══ -->
<div class="tab-panel" id="tab-llm">
<div class="llm-grid">
  <div class="llm-card">
    <h3>🦙 Ollama</h3>
    <div class="llm-status"><span class="llm-dot checking" id="ollama-dot"></span><span id="ollama-status">Verificando...</span></div>
    <div id="ollama-models"></div>
    <button class="llm-btn" onclick="checkOllama()">🔄 Verificar</button>
  </div>
  <div class="llm-card">
    <h3>🔄 LiteLLM Proxy</h3>
    <div class="llm-status"><span class="llm-dot checking" id="litellm-dot"></span><span id="litellm-status">Verificando...</span></div>
    <div id="litellm-models"></div>
    <button class="llm-btn" onclick="checkLiteLLM()">🔄 Verificar</button>
  </div>
  <div class="llm-card">
    <h3>⚙️ Configuração</h3>
    <div class="llm-env"><span class="key">ANTHROPIC_BASE_URL</span> = <span class="val" id="env-base-url">não definido</span></div>
    <div class="llm-env"><span class="key">ANTHROPIC_API_KEY</span> = <span class="val" id="env-api-key">não definido</span></div>
    <div class="llm-env"><span class="key">ANTHROPIC_MODEL</span> = <span class="val" id="env-model">não definido</span></div>
    <p style="color:var(--text-muted);font-size:0.8rem;margin-top:8px">Estas variáveis são lidas em runtime pelo claude-code.</p>
  </div>
  <div class="llm-card">
    <h3>📡 Teste de Pipeline</h3>
    <p style="font-size:0.85rem;color:var(--text-muted);margin-bottom:8px">Envia uma mensagem de teste pelo pipeline completo: Claude Code → LiteLLM → Ollama</p>
    <button class="llm-btn" id="test-btn" onclick="testPipeline()">▶ Testar Agora</button>
    <pre id="test-result" style="margin-top:8px;font-size:0.8rem;background:var(--bg);padding:8px;border-radius:4px;display:none;max-height:200px;overflow:auto"></pre>
  </div>
</div>
<div class="llm-card" style="margin-bottom:16px">
  <h3>📖 Como Iniciar</h3>
  <pre style="font-size:0.8rem;background:var(--bg);padding:12px;border-radius:6px;overflow-x:auto;color:var(--green)">
# 1. Ollama (se não estiver rodando)
ollama serve

# 2. LiteLLM Proxy
python -m litellm --config litellm-config.yaml --port 4000 --host 127.0.0.1

# 3. Claude Code (novo terminal)
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:4000"
$env:ANTHROPIC_API_KEY = "sk-local-dev"
$env:ANTHROPIC_MODEL = "claude-3-5-sonnet-20241022"
npx claude

# Ou use o script automatizado:
.\\scripts\\start-ollama-proxy.ps1</pre>
</div>
</div>

<p class="gen-info">Dashboard gerado dinamicamente em runtime. Última atualização: ${generatedAt}. Recarregue (F5) para atualizar.</p>
<script>
const E=${eventsJson};
const C=['main_api','telemetry','feature_flags','observability','websocket','http','socket','process_exec','unknown'];
let af=null;

/* ── Tab switching ── */
function switchTab(id,btn){
  document.querySelectorAll('.tab-panel').forEach(p=>p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b=>b.classList.remove('active'));
  document.getElementById('tab-'+id).classList.add('active');
  btn.classList.add('active');
  if(id==='llm'){checkOllama();checkLiteLLM();}
}

/* ── Audit tab (existing) ── */
function init(){
  if(!E.length){document.getElementById('empty').style.display='block';return;}
  rS();rF();rT(E);
}
function rS(){
  const el=document.getElementById('stats');
  const bc={};C.forEach(c=>bc[c]=0);
  E.forEach(e=>bc[e.category]=(bc[e.category]||0)+1);
  const blk=E.filter(e=>e.category!=='process_exec').length;
  const logged=E.filter(e=>e.category==='process_exec').length;
  el.innerHTML='<div class="stat"><div class="stat-value">'+blk+'</div><div class="stat-label">Bloqueados</div></div>'+
    (logged?'<div class="stat"><div class="stat-value">'+logged+'</div><div class="stat-label">Processos Logados</div></div>':'')+
    C.filter(c=>bc[c]).map(c=>'<div class="stat"><div class="stat-value">'+bc[c]+'</div><div class="stat-label">'+c.replace('_',' ')+'</div></div>').join('');
}
function rF(){
  const bc={};C.forEach(c=>bc[c]=0);
  E.forEach(e=>bc[e.category]=(bc[e.category]||0)+1);
  document.getElementById('filters').innerHTML='<button class="fbtn active" onclick="fA(this)">Todos</button>'+
    C.filter(c=>bc[c]).map(c=>'<button class="fbtn" onclick="fC(\\''+c+'\\',this)">'+c.replace('_',' ')+'</button>').join('');
}
function fA(b){af=null;document.querySelectorAll('.fbtn').forEach(x=>x.classList.remove('active'));b.classList.add('active');rT(E);}
function fC(c,b){af=c;document.querySelectorAll('.fbtn').forEach(x=>x.classList.remove('active'));b.classList.add('active');rT(E.filter(e=>e.category===c));}
function rT(ev){
  document.getElementById('tb').innerHTML=ev.map((e,i)=>{
    const isProc=e.category==='process_exec';
    const badge=isProc?'<span class="allowed">LOGGED</span>':'<span class="blocked">BLOCKED</span>';
    return '<tr><td>'+new Date(e.timestamp).toLocaleString()+'</td>'+
      '<td class="sev-'+e.severity+'">'+e.severity.toUpperCase()+'</td>'+
      '<td><span class="badge cat-'+e.category+'">'+e.category+'</span></td>'+
      '<td>'+e.method+'</td><td>'+e.url+'</td><td>'+e.source.module+'</td>'+
      '<td>'+badge+' '+e.responseSimulation.status+'</td>'+
      '<td><button class="ebtn" onclick="tg('+i+')">detalhes</button></td></tr>'+
      '<tr class="drow" id="d-'+i+'"><td colspan="8" class="dcell">'+
      '<b>Source:</b> '+e.source.file+' → '+e.source.function+
      '<br><b>Protocol:</b> '+e.protocol+'<br><b>Host:</b> '+e.host+
      '<br><b>Response:</b> '+e.responseSimulation.message+
      (e.notes.length?'<br><b>Notes:</b> '+e.notes.join(', '):'')+
      '<br><b>Headers:</b><pre>'+JSON.stringify(e.request.headers,null,2)+'</pre>'+
      '<br><b>Body:</b><pre>'+(e.request.bodyPreview||'(vazio)')+'</pre></td></tr>';
  }).join('');
}
function tg(i){document.getElementById('d-'+i).classList.toggle('open');}

/* ── Local LLM tab ── */
async function checkOllama(){
  const dot=document.getElementById('ollama-dot');
  const st=document.getElementById('ollama-status');
  const ml=document.getElementById('ollama-models');
  dot.className='llm-dot checking'; st.textContent='Verificando...';
  try{
    const r=await fetch('http://127.0.0.1:11434/api/tags',{signal:AbortSignal.timeout(5000)});
    const d=await r.json();
    dot.className='llm-dot online'; st.textContent='Online — '+d.models.length+' modelo(s)';
    ml.innerHTML='<ul class="llm-models">'+d.models.map(m=>'<li>'+m.name+' ('+formatBytes(m.size)+')</li>').join('')+'</ul>';
  }catch(e){
    dot.className='llm-dot offline'; st.textContent='Offline — '+e.message;
    ml.innerHTML='<p style="color:var(--text-muted);font-size:0.8rem">Execute: ollama serve</p>';
  }
}
async function checkLiteLLM(){
  const dot=document.getElementById('litellm-dot');
  const st=document.getElementById('litellm-status');
  const ml=document.getElementById('litellm-models');
  dot.className='llm-dot checking'; st.textContent='Verificando...';
  try{
    const r=await fetch('http://127.0.0.1:4000/health/liveliness',{headers:{'Authorization':'Bearer sk-local-dev'},signal:AbortSignal.timeout(5000)});
    if(r.ok){dot.className='llm-dot online'; st.textContent='Online — porta 4000';}
    else if(r.status === 401){dot.className='llm-dot offline'; st.textContent='Erro de Autenticação (401)';}
    else{dot.className='llm-dot offline'; st.textContent='Erro HTTP '+r.status;}
    try{
      const mr=await fetch('http://127.0.0.1:4000/v1/models',{headers:{'Authorization':'Bearer sk-local-dev'},signal:AbortSignal.timeout(5000)});
      if (mr.status === 401) {
        ml.innerHTML='<p style="color:var(--red);font-size:0.8rem">Chave API inválida ou não configurada corretamente</p>';
      } else {
        const md=await mr.json();
        if(md.data)ml.innerHTML='<ul class="llm-models">'+md.data.map(m=>'<li>'+m.id+'</li>').join('')+'</ul>';
      }
    }catch(e2){}
  }catch(e){
    dot.className='llm-dot offline'; st.textContent='Offline — Servidor não responde';
    ml.innerHTML='<p style="color:var(--text-muted);font-size:0.8rem">Detalhes: '+e.message+'<br>Execute: python -m litellm --config litellm-config.yaml --port 4000</p>';
  }
}
async function testPipeline(){
  const btn=document.getElementById('test-btn');
  const res=document.getElementById('test-result');
  btn.disabled=true; btn.textContent='⏳ Enviando...';
  res.style.display='block'; res.textContent='Enviando para LiteLLM → Ollama...';
  try{
    const r=await fetch('http://127.0.0.1:4000/v1/messages',{method:'POST',
      headers:{'Content-Type':'application/json','x-api-key':'sk-local-dev','anthropic-version':'2023-06-01'},
      body:JSON.stringify({model:'claude-3-5-sonnet-20241022',max_tokens:50,messages:[{role:'user',content:'Responda apenas: LOCAL_LLM_OK'}]}),
      signal:AbortSignal.timeout(120000)});
    if(r.status === 401) {
      res.textContent='❌ Falha: Autenticação negada (401). Verifique se a chave sk-local-dev está no litellm-config.yaml';res.style.color='var(--red)';
    } else {
      const d=await r.json();
      if(d.content){res.textContent='✅ Sucesso!\\n\\nResposta: '+d.content.map(c=>c.text||'').join('');res.style.color='var(--green)';}
      else if(d.error){res.textContent='❌ Erro do provedor:\\n'+JSON.stringify(d.error,null,2);res.style.color='var(--red)';}
      else{res.textContent='⚠️ Resposta recebida (formato pode variar):\\n'+JSON.stringify(d,null,2);res.style.color='var(--orange)';}
    }
  }catch(e){
    res.textContent='❌ Falha na conexão ou timeout:\\nDetalhes: '+e.message;res.style.color='var(--red)';
  }
  btn.disabled=false; btn.textContent='▶ Testar Agora';
}
function formatBytes(b){if(!b)return'?';const u=['B','KB','MB','GB'];let i=0;while(b>=1024&&i<3){b/=1024;i++;}return b.toFixed(1)+' '+u[i];}

init();
</script>
</body>
</html>`
}
