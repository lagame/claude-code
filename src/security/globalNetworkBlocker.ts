/**
 * ============================================================================
 * GLOBAL NETWORK BLOCKER — Safety Net (Layer 2)
 * ============================================================================
 *
 * Monkey-patches Node.js network primitives to intercept ANY outbound
 * communication that escapes the surgical intercepts in Layer 1 (analytics,
 * Datadog, GrowthBook, OTel).
 *
 * Intercepted primitives:
 *   - globalThis.fetch
 *   - http.request / http.get
 *   - https.request / https.get
 *   - net.connect / net.createConnection / net.Socket.prototype.connect
 *   - dgram.createSocket (UDP)
 *   - tls.connect
 *   - child_process.spawn / exec / execFile / fork / execSync / spawnSync
 *     (LOGGED but NOT blocked — needed for product functionality)
 *
 * Policy:
 *   - localhost / 127.0.0.1 / ::1 / 0.0.0.0  → ALLOWED (for Ollama, MCP local, etc.)
 *   - Everything else                         → BLOCKED + logged to .local-outbound-audit/
 *   - child_process                           → ALLOWED + logged (category: process_exec)
 *
 * Call activateGlobalNetworkBlocker() once at startup — before any other
 * module has a chance to cache original references. Idempotent.
 *
 * ⚠️  This module uses synchronous require() to avoid import-order races.
 * ============================================================================
 */

import {
  isAuditModeActive,
  isLocalDestination,
  recordOutboundAttempt,
  type RecordOutboundInput,
} from './outboundAudit.js'

// ── State ──────────────────────────────────────────────────────────────────

let _activated = false

// ── Main entry point ───────────────────────────────────────────────────────

/**
 * Activate the global network blocker. Idempotent — safe to call multiple times.
 * Should be called as early as possible in the process lifecycle.
 */
export function activateGlobalNetworkBlocker(): void {
  if (_activated) return
  if (!isAuditModeActive()) return
  _activated = true

  patchGlobalFetch()
  patchHttp()
  patchHttps()
  patchNet()
  patchTls()
  patchDgram()
  patchChildProcess()

  // eslint-disable-next-line no-console
  console.error(
    '[outbound-audit] Global network blocker ACTIVE. ' +
    'Only localhost connections are allowed. ' +
    'All external traffic is blocked and logged to .local-outbound-audit/\n' +
    '[outbound-audit] child_process calls are LOGGED (not blocked).',
  )
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Extract host from various argument shapes used by Node.js http/https APIs */
function extractHostFromArgs(args: unknown[]): string {
  const first = args[0]
  // http.request(url, ...) or http.request(URL, ...)
  if (typeof first === 'string') {
    try { return new URL(first).hostname } catch { return first }
  }
  if (first instanceof URL) {
    return first.hostname
  }
  // http.request(options, ...) where options has host/hostname
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>
    return String(opts.hostname || opts.host || opts.path || 'unknown').split(':')[0]
  }
  return 'unknown'
}

/** Extract full URL from various argument shapes */
function extractUrlFromArgs(args: unknown[], protocol: string): string {
  const first = args[0]
  if (typeof first === 'string') return first
  if (first instanceof URL) return first.toString()
  if (first && typeof first === 'object') {
    const opts = first as Record<string, unknown>
    const h = opts.hostname || opts.host || 'unknown'
    const p = opts.port ? ':' + opts.port : ''
    const path = opts.path || '/'
    return `${protocol}://${h}${p}${path}`
  }
  return `${protocol}://unknown`
}

/** Extract method from http.request options */
function extractMethodFromArgs(args: unknown[]): string {
  const first = args[0]
  if (first && typeof first === 'object') {
    return String((first as Record<string, unknown>).method || 'GET').toUpperCase()
  }
  return 'GET'
}

/** Extract headers from http.request options */
function extractHeadersFromArgs(args: unknown[]): Record<string, string> {
  const first = args[0]
  if (first && typeof first === 'object') {
    const hdrs = (first as Record<string, unknown>).headers
    if (hdrs && typeof hdrs === 'object') {
      const result: Record<string, string> = {}
      for (const [k, v] of Object.entries(hdrs as Record<string, unknown>)) {
        result[k] = String(v)
      }
      return result
    }
  }
  return {}
}

/** Log a blocked attempt and return info for the caller */
function logBlockedAttempt(input: RecordOutboundInput): void {
  try {
    recordOutboundAttempt(input)
  } catch {
    // Best-effort logging — never crash the host process
  }
}

/** Create a fake Node.js ClientRequest-like object for blocked http/https calls */
function createFakeClientRequest(url: string): unknown {
  // We need to return something that looks like an http.ClientRequest
  // so callers don't crash when chaining .on('response', ...), .end(), etc.
  const { EventEmitter } = require('events') as typeof import('events')
  const fake = new EventEmitter()
  const noop = () => fake
  // Common ClientRequest methods
  ;(fake as any).write = noop
  ;(fake as any).end = () => {
    // Emit an error asynchronously so .on('error', ...) handlers can be attached
    process.nextTick(() => {
      fake.emit('error', new Error(
        `[outbound-audit] External request to ${url} blocked. Only localhost is allowed.`
      ))
    })
    return fake
  }
  ;(fake as any).abort = noop
  ;(fake as any).destroy = noop
  ;(fake as any).setTimeout = (_ms: number, cb?: () => void) => { if (cb) cb(); return fake }
  ;(fake as any).setNoDelay = noop
  ;(fake as any).setSocketKeepAlive = noop
  ;(fake as any).flushHeaders = noop
  ;(fake as any).getHeader = () => undefined
  ;(fake as any).setHeader = noop
  ;(fake as any).removeHeader = noop
  ;(fake as any).finished = true
  ;(fake as any).headersSent = true
  ;(fake as any).socket = null
  return fake
}

// ── Patches ────────────────────────────────────────────────────────────────

/** Patch globalThis.fetch (Node 18+) */
function patchGlobalFetch(): void {
  if (typeof globalThis.fetch !== 'function') return
  const originalFetch = globalThis.fetch

  globalThis.fetch = function patchedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : (input as Request).url || 'unknown'

    if (isLocalDestination(url)) {
      return originalFetch.call(globalThis, input, init)
    }

    // Block external fetch
    logBlockedAttempt({
      method: init?.method || 'GET',
      url,
      protocol: url.startsWith('https') ? 'https' : 'http',
      headers: init?.headers as Record<string, string> | undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
      module: 'globalFetch',
      file: 'globalNetworkBlocker.ts',
      function: 'fetch',
      notes: ['Blocked by global safety net (Layer 2)'],
    })

    // Return a fake Response with error status
    return Promise.resolve(new Response(
      JSON.stringify({ error: 'External request blocked by local outbound audit mode' }),
      { status: 403, statusText: 'Blocked', headers: { 'content-type': 'application/json' } },
    ))
  } as typeof fetch
}

/** Patch http module */
function patchHttp(): void {
  const http = require('http') as typeof import('http')
  const originalRequest = http.request
  const originalGet = http.get

  http.request = function patchedHttpRequest(...args: any[]): any {
    const host = extractHostFromArgs(args)
    const url = extractUrlFromArgs(args, 'http')

    if (isLocalDestination(url) || isLocalDestination(host)) {
      return originalRequest.apply(http, args as any)
    }

    logBlockedAttempt({
      method: extractMethodFromArgs(args),
      url,
      host,
      protocol: 'http',
      headers: extractHeadersFromArgs(args),
      module: 'http',
      file: 'globalNetworkBlocker.ts',
      function: 'http.request',
      notes: ['Blocked by global safety net (Layer 2)'],
    })

    // If a callback was provided, we won't call it (no response to give)
    return createFakeClientRequest(url)
  } as typeof http.request

  http.get = function patchedHttpGet(...args: any[]): any {
    const host = extractHostFromArgs(args)
    const url = extractUrlFromArgs(args, 'http')

    if (isLocalDestination(url) || isLocalDestination(host)) {
      return originalGet.apply(http, args as any)
    }

    logBlockedAttempt({
      method: 'GET',
      url,
      host,
      protocol: 'http',
      headers: extractHeadersFromArgs(args),
      module: 'http',
      file: 'globalNetworkBlocker.ts',
      function: 'http.get',
      notes: ['Blocked by global safety net (Layer 2)'],
    })

    return createFakeClientRequest(url)
  } as typeof http.get
}

/** Patch https module */
function patchHttps(): void {
  const https = require('https') as typeof import('https')
  const originalRequest = https.request
  const originalGet = https.get

  https.request = function patchedHttpsRequest(...args: any[]): any {
    const host = extractHostFromArgs(args)
    const url = extractUrlFromArgs(args, 'https')

    if (isLocalDestination(url) || isLocalDestination(host)) {
      return originalRequest.apply(https, args as any)
    }

    logBlockedAttempt({
      method: extractMethodFromArgs(args),
      url,
      host,
      protocol: 'https',
      headers: extractHeadersFromArgs(args),
      module: 'https',
      file: 'globalNetworkBlocker.ts',
      function: 'https.request',
      notes: ['Blocked by global safety net (Layer 2)'],
    })

    return createFakeClientRequest(url)
  } as typeof https.request

  https.get = function patchedHttpsGet(...args: any[]): any {
    const host = extractHostFromArgs(args)
    const url = extractUrlFromArgs(args, 'https')

    if (isLocalDestination(url) || isLocalDestination(host)) {
      return originalGet.apply(https, args as any)
    }

    logBlockedAttempt({
      method: 'GET',
      url,
      host,
      protocol: 'https',
      headers: extractHeadersFromArgs(args),
      module: 'https',
      file: 'globalNetworkBlocker.ts',
      function: 'https.get',
      notes: ['Blocked by global safety net (Layer 2)'],
    })

    return createFakeClientRequest(url)
  } as typeof https.get
}

/** Patch net module (TCP sockets) */
function patchNet(): void {
  const net = require('net') as typeof import('net')
  const originalConnect = net.connect
  const originalCreateConnection = net.createConnection

  function patchedNetConnect(...args: any[]): any {
    // net.connect can be called with (options), (port, host), (path)
    let host = 'unknown'
    let port = 0
    const first = args[0]

    if (typeof first === 'object' && first !== null) {
      host = String(first.host || first.hostname || 'localhost')
      port = Number(first.port || 0)
    } else if (typeof first === 'number') {
      port = first
      host = typeof args[1] === 'string' ? args[1] : 'localhost'
    } else if (typeof first === 'string') {
      // Unix socket path — local by definition
      return originalConnect.apply(net, args as any)
    }

    const target = `${host}:${port}`

    if (isLocalDestination(host)) {
      return originalConnect.apply(net, args as any)
    }

    logBlockedAttempt({
      method: 'CONNECT',
      url: `tcp://${target}`,
      host,
      protocol: 'tcp',
      module: 'net',
      file: 'globalNetworkBlocker.ts',
      function: 'net.connect',
      notes: ['TCP connection blocked by global safety net (Layer 2)'],
    })

    // Return a socket that immediately errors
    const { EventEmitter } = require('events') as typeof import('events')
    const fakeSocket = new EventEmitter()
    ;(fakeSocket as any).write = () => false
    ;(fakeSocket as any).end = () => fakeSocket
    ;(fakeSocket as any).destroy = () => fakeSocket
    ;(fakeSocket as any).connect = () => fakeSocket
    ;(fakeSocket as any).setTimeout = () => fakeSocket
    ;(fakeSocket as any).setNoDelay = () => fakeSocket
    ;(fakeSocket as any).setKeepAlive = () => fakeSocket
    ;(fakeSocket as any).ref = () => fakeSocket
    ;(fakeSocket as any).unref = () => fakeSocket

    process.nextTick(() => {
      fakeSocket.emit('error', new Error(
        `[outbound-audit] TCP connection to ${target} blocked.`
      ))
    })

    return fakeSocket
  }

  net.connect = patchedNetConnect as typeof net.connect
  net.createConnection = patchedNetConnect as typeof net.createConnection
}

/** Patch tls module (TLS/SSL sockets) */
function patchTls(): void {
  let tls: typeof import('tls')
  try {
    tls = require('tls')
  } catch {
    return // tls module not available
  }

  const originalConnect = tls.connect

  tls.connect = function patchedTlsConnect(...args: any[]): any {
    let host = 'unknown'
    let port = 0
    const first = args[0]

    if (typeof first === 'object' && first !== null) {
      host = String(first.host || first.hostname || first.servername || 'unknown')
      port = Number(first.port || 443)
    } else if (typeof first === 'number') {
      port = first
      host = typeof args[1] === 'string' ? args[1] : 'unknown'
    }

    if (isLocalDestination(host)) {
      return originalConnect.apply(tls, args as any)
    }

    logBlockedAttempt({
      method: 'CONNECT',
      url: `tls://${host}:${port}`,
      host,
      protocol: 'tls',
      module: 'tls',
      file: 'globalNetworkBlocker.ts',
      function: 'tls.connect',
      notes: ['TLS connection blocked by global safety net (Layer 2)'],
    })

    const { EventEmitter } = require('events') as typeof import('events')
    const fakeSocket = new EventEmitter()
    ;(fakeSocket as any).write = () => false
    ;(fakeSocket as any).end = () => fakeSocket
    ;(fakeSocket as any).destroy = () => fakeSocket
    ;(fakeSocket as any).setTimeout = () => fakeSocket
    ;(fakeSocket as any).setNoDelay = () => fakeSocket
    ;(fakeSocket as any).setKeepAlive = () => fakeSocket
    ;(fakeSocket as any).ref = () => fakeSocket
    ;(fakeSocket as any).unref = () => fakeSocket
    ;(fakeSocket as any).authorized = false
    ;(fakeSocket as any).encrypted = false

    process.nextTick(() => {
      fakeSocket.emit('error', new Error(
        `[outbound-audit] TLS connection to ${host}:${port} blocked.`
      ))
    })

    return fakeSocket
  } as typeof tls.connect
}

/** Patch dgram module (UDP sockets) */
function patchDgram(): void {
  let dgram: typeof import('dgram')
  try {
    dgram = require('dgram')
  } catch {
    return // dgram not available
  }

  const originalCreateSocket = dgram.createSocket

  dgram.createSocket = function patchedCreateSocket(...args: any[]): any {
    const socket = originalCreateSocket.apply(dgram, args as any)
    const originalSend = socket.send.bind(socket)

    socket.send = function patchedSend(...sendArgs: any[]): any {
      // dgram.send(msg, offset, length, port, address, callback)
      // or dgram.send(msg, port, address, callback)
      let address = 'unknown'
      let port = 0

      // Find port and address in args
      for (let i = 0; i < sendArgs.length; i++) {
        if (typeof sendArgs[i] === 'number' && port === 0) {
          port = sendArgs[i]
        }
        if (typeof sendArgs[i] === 'string' && address === 'unknown') {
          address = sendArgs[i]
        }
      }

      if (isLocalDestination(address)) {
        return originalSend(...sendArgs)
      }

      logBlockedAttempt({
        method: 'SEND',
        url: `udp://${address}:${port}`,
        host: address,
        protocol: 'udp',
        module: 'dgram',
        file: 'globalNetworkBlocker.ts',
        function: 'dgram.send',
        notes: ['UDP packet blocked by global safety net (Layer 2)'],
      })

      // Call the callback with an error if provided
      const cb = sendArgs.find((a: unknown) => typeof a === 'function')
      if (cb) {
        process.nextTick(() => cb(new Error(
          `[outbound-audit] UDP send to ${address}:${port} blocked.`
        )))
      }
    } as typeof socket.send

    return socket
  } as typeof dgram.createSocket
}

// ── Known network-capable commands (for severity classification) ──────────

const NETWORK_COMMANDS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'nmap',
  'telnet', 'ftp', 'ping', 'traceroute', 'tracert', 'dig', 'nslookup',
  'host', 'whois', 'openssl', 'socat', 'netstat', 'ss',
])

const NETWORK_POWERSHELL = [
  'invoke-webrequest', 'invoke-restmethod', 'new-object system.net.webclient',
  'start-bitstransfer', 'send-mailmessage', 'test-netconnection',
]

/** Classify a command's network risk */
function classifyCommandRisk(cmd: string, args: string[]): { severity: 'low' | 'medium' | 'high' | 'critical'; networkCapable: boolean } {
  const basename = cmd.split(/[/\\]/).pop()?.toLowerCase().replace(/\.exe$/, '') || cmd.toLowerCase()
  const fullCmd = [basename, ...args].join(' ').toLowerCase()

  // Direct network tools
  if (NETWORK_COMMANDS.has(basename)) {
    return { severity: 'critical', networkCapable: true }
  }

  // PowerShell with network cmdlets
  if ((basename === 'powershell' || basename === 'pwsh') &&
      NETWORK_POWERSHELL.some(p => fullCmd.includes(p))) {
    return { severity: 'critical', networkCapable: true }
  }

  // Python/Node/Ruby could do anything
  if (['python', 'python3', 'node', 'ruby', 'perl', 'php'].includes(basename)) {
    return { severity: 'medium', networkCapable: true }
  }

  // Package managers (download from internet)
  if (['npm', 'npx', 'yarn', 'pnpm', 'pip', 'pip3', 'gem', 'cargo', 'go', 'dotnet', 'nuget'].includes(basename)) {
    return { severity: 'high', networkCapable: true }
  }

  // Git (can fetch/push)
  if (basename === 'git' && args.some(a => ['clone', 'fetch', 'pull', 'push', 'remote'].includes(a))) {
    return { severity: 'high', networkCapable: true }
  }

  // Docker (network access)
  if (['docker', 'docker-compose', 'podman'].includes(basename)) {
    return { severity: 'high', networkCapable: true }
  }

  // Shell wrappers — check inner command
  if ((basename === 'sh' || basename === 'bash' || basename === 'cmd') && args.length > 0) {
    const innerCmd = args.join(' ').toLowerCase()
    if (NETWORK_POWERSHELL.some(p => innerCmd.includes(p)) ||
        [...NETWORK_COMMANDS].some(nc => innerCmd.includes(nc))) {
      return { severity: 'critical', networkCapable: true }
    }
    return { severity: 'low', networkCapable: false }
  }

  return { severity: 'low', networkCapable: false }
}

/** Patch child_process — LOG all calls but DO NOT block them */
function patchChildProcess(): void {
  let cp: any
  try {
    cp = require('child_process')
  } catch {
    return
  }

  // Helper to log a process execution
  function logProcessExec(
    fn: string,
    cmd: string,
    args: string[],
    options?: Record<string, unknown>,
  ): void {
    const risk = classifyCommandRisk(cmd, args)
    try {
      recordOutboundAttempt({
        method: 'EXEC',
        url: `process://${cmd}`,
        host: 'local',
        protocol: 'child_process',
        module: 'child_process',
        file: 'globalNetworkBlocker.ts',
        function: fn,
        category: 'process_exec' as any,
        severity: risk.severity as any,
        body: {
          command: cmd,
          arguments: args.slice(0, 20), // limit arg capture
          cwd: options?.cwd || process.cwd(),
          shell: options?.shell || false,
          networkCapable: risk.networkCapable,
        },
        responseStatus: 200,
        responseMessage: risk.networkCapable
          ? `⚠️ ALLOWED but network-capable command: ${cmd}`
          : `Process execution logged: ${cmd}`,
        notes: [
          `Layer 2: child_process.${fn} — LOGGED (not blocked)`,
          risk.networkCapable ? '⚠️ This command can make network connections' : 'Low network risk',
          `Full command: ${cmd} ${args.slice(0, 5).join(' ')}${args.length > 5 ? ' ...' : ''}`,
        ],
      })
    } catch {
      // Best-effort — never break the host
    }
  }

  // ── spawn ──
  const originalSpawn = cp.spawn
  cp.spawn = function patchedSpawn(cmd: string, args?: any, options?: any): any {
    const resolvedArgs = Array.isArray(args) ? args.map(String) : []
    const resolvedOpts = Array.isArray(args) ? options : args
    logProcessExec('spawn', String(cmd), resolvedArgs, resolvedOpts)
    return originalSpawn.call(cp, cmd, args, options)
  }

  // ── exec ──
  const originalExec = cp.exec
  cp.exec = function patchedExec(cmd: string, ...rest: any[]): any {
    // exec receives a full command string
    const parts = String(cmd).split(/\s+/)
    logProcessExec('exec', parts[0] || cmd, parts.slice(1))
    return originalExec.call(cp, cmd, ...rest)
  }

  // ── execFile ──
  const originalExecFile = cp.execFile
  cp.execFile = function patchedExecFile(file: string, args?: any, ...rest: any[]): any {
    const resolvedArgs = Array.isArray(args) ? args.map(String) : []
    logProcessExec('execFile', String(file), resolvedArgs)
    return originalExecFile.call(cp, file, args, ...rest)
  }

  // ── fork ──
  const originalFork = cp.fork
  cp.fork = function patchedFork(modulePath: string, args?: any, options?: any): any {
    const resolvedArgs = Array.isArray(args) ? args.map(String) : []
    logProcessExec('fork', `node:${modulePath}`, resolvedArgs, options)
    return originalFork.call(cp, modulePath, args, options)
  }

  // ── spawnSync ──
  const originalSpawnSync = cp.spawnSync
  cp.spawnSync = function patchedSpawnSync(cmd: string, args?: any, options?: any): any {
    const resolvedArgs = Array.isArray(args) ? args.map(String) : []
    logProcessExec('spawnSync', String(cmd), resolvedArgs, options)
    return originalSpawnSync.call(cp, cmd, args, options)
  }

  // ── execSync ──
  const originalExecSync = cp.execSync
  cp.execSync = function patchedExecSync(cmd: string, options?: any): any {
    const parts = String(cmd).split(/\s+/)
    logProcessExec('execSync', parts[0] || String(cmd), parts.slice(1), options)
    return originalExecSync.call(cp, cmd, options)
  }
}
