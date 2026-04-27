/**
 * ollama-proxy.mjs — Anthropic Messages API → Ollama Chat API
 * Supports: streaming, non-streaming, tool use (function calling)
 */
import http from 'http'
import { randomUUID } from 'crypto'

const PORT   = 4000
const OLLAMA = { host: '127.0.0.1', port: 11434 }
const MODEL  = process.env.OLLAMA_MODEL ?? 'qwen2.5-coder:7b'

function uid() { return randomUUID().replace(/-/g, '').slice(0, 24) }

function readBody(req) {
  return new Promise((res, rej) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end',  () => res(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rej)
  })
}

// Anthropic tools → Ollama tools
function toOllamaTools(tools) {
  if (!tools?.length) return undefined
  return tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? '',
      parameters: t.input_schema ?? { type: 'object', properties: {} }
    }
  }))
}

// Anthropic messages → Ollama messages (handles tool_use + tool_result)
function toOllamaMessages(messages, system) {
  const result = []

  if (system) {
    const text = typeof system === 'string' ? system
      : system.filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (text) result.push({ role: 'system', content: text })
  }

  for (const m of (messages ?? [])) {
    // Plain string content
    if (typeof m.content === 'string') {
      result.push({ role: m.role, content: m.content })
      continue
    }

    if (!Array.isArray(m.content)) continue

    // User message: may contain tool_result blocks
    if (m.role === 'user') {
      const toolResults = m.content.filter(b => b.type === 'tool_result')
      const texts = m.content.filter(b => b.type === 'text')
      for (const tr of toolResults) {
        const content = typeof tr.content === 'string' ? tr.content
          : Array.isArray(tr.content) ? tr.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
          : String(tr.content ?? '')
        result.push({ role: 'tool', content })
      }
      if (texts.length) result.push({ role: 'user', content: texts.map(b => b.text).join('\n') })
      continue
    }

    // Assistant message: may contain tool_use blocks
    if (m.role === 'assistant') {
      const toolUses = m.content.filter(b => b.type === 'tool_use')
      const texts    = m.content.filter(b => b.type === 'text')
      if (toolUses.length) {
        result.push({
          role: 'assistant',
          content: texts.map(b => b.text).join('\n') || '',
          tool_calls: toolUses.map(tu => ({
            function: { name: tu.name, arguments: tu.input ?? {} }
          }))
        })
      } else {
        const text = texts.map(b => b.text).join('\n')
        if (text) result.push({ role: 'assistant', content: text })
      }
      continue
    }

    // Fallback
    const text = m.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    if (text) result.push({ role: m.role, content: text })
  }

  return result
}

function ollamaChat(messages, maxTokens, tools) {
  return new Promise((resolve, reject) => {
    const payload = {
      model: MODEL,
      messages,
      stream: false,
      options: { num_predict: maxTokens ?? 4096 },
      ...(tools?.length ? { tools } : {})
    }
    const body = JSON.stringify(payload)
    const req = http.request({
      ...OLLAMA, path: '/api/chat', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (e) { reject(new Error('Invalid JSON from Ollama: ' + e.message)) }
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

function mkUsage(inp, out) {
  return { input_tokens: inp, output_tokens: out, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
}

// Detect tool calls emitted as raw JSON text (fallback for models that don't use tool_calls field)
function parseTextToolCalls(text) {
  if (!text) return null
  const t = text.trim()
  // Try to extract JSON object(s) that look like tool call(s)
  // Patterns: {"name":"X","arguments":{...}} or [{"name":"X","arguments":{...}}]
  try {
    // Strip markdown code fences if present
    const cleaned = t.replace(/^```[\w]*\n?|\n?```$/g, '').trim()
    const parsed = JSON.parse(cleaned)
    const calls = Array.isArray(parsed) ? parsed : [parsed]
    // Must have name + arguments (or name + input/parameters)
    const valid = calls.filter(c => typeof c?.name === 'string' &&
      (c.arguments !== undefined || c.input !== undefined || c.parameters !== undefined))
    if (!valid.length) return null
    return valid.map(c => ({
      type: 'tool_use',
      id: 'toolu_' + uid(),
      name: c.name,
      input: c.arguments ?? c.input ?? c.parameters ?? {}
    }))
  } catch {
    return null
  }
}

// Build Anthropic response from Ollama response (handles tool_calls)
function buildAnthropicMsg(ollamaResp, inputTokens) {
  const msg      = ollamaResp?.message ?? {}
  const outTok   = ollamaResp?.eval_count ?? 1
  const id       = 'msg_' + uid()
  const content  = []

  // Structured tool_calls from Ollama (preferred path)
  if (msg.tool_calls?.length) {
    if (msg.content?.trim()) content.push({ type: 'text', text: msg.content })
    for (const tc of msg.tool_calls) {
      let input = tc.function?.arguments ?? {}
      if (typeof input === 'string') { try { input = JSON.parse(input) } catch { input = {} } }
      content.push({ type: 'tool_use', id: 'toolu_' + uid(), name: tc.function?.name ?? 'unknown', input })
    }
    return { id, type: 'message', role: 'assistant', content, model: MODEL, stop_reason: 'tool_use', stop_sequence: null, usage: mkUsage(inputTokens, outTok) }
  }

  // Fallback: model emitted tool call as raw JSON text
  const textContent = msg.content ?? ''
  const textTools = parseTextToolCalls(textContent)
  if (textTools) {
    console.log(`[proxy] ⚙ text-based tool call detected: ${textTools.map(t => t.name).join(', ')}`)
    content.push(...textTools)
    return { id, type: 'message', role: 'assistant', content, model: MODEL, stop_reason: 'tool_use', stop_sequence: null, usage: mkUsage(inputTokens, outTok) }
  }

  content.push({ type: 'text', text: textContent })
  return { id, type: 'message', role: 'assistant', content, model: MODEL, stop_reason: 'end_turn', stop_sequence: null, usage: mkUsage(inputTokens, outTok) }
}

function msgToSSE(msg) {
  const { id, content, stop_reason, usage: { input_tokens: inp, output_tokens: out } } = msg
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], model: MODEL, stop_reason: null, stop_sequence: null, usage: mkUsage(inp, 1) } })}`,
    `event: ping\ndata: ${JSON.stringify({ type: 'ping' })}`
  ]

  content.forEach((block, idx) => {
    const cb = block.type === 'text'
      ? { type: 'text', text: '' }
      : { type: 'tool_use', id: block.id, name: block.name, input: {} }
    events.push(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: idx, content_block: cb })}`)

    if (block.type === 'text') {
      events.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: block.text } })}`)
    } else {
      events.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })}`)
    }
    events.push(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}`)
  })

  events.push(
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: out } })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`
  )
  return events.map(e => e + '\n\n').join('')
}

// ── Server ──────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return }

  const url = req.url.split('?')[0]

  if (url === '/health' || url === '/health/liveliness') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', model: MODEL }))
    return
  }

  if (req.method === 'GET' && url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [
      { id: 'claude-3-5-sonnet-20241022', object: 'model', created: 1700000000, owned_by: 'local' },
      { id: MODEL, object: 'model', created: 1700000000, owned_by: 'ollama' }
    ]}))
    return
  }

  if (req.method === 'POST' && url.startsWith('/v1/messages')) {
    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Bad JSON body' } }))
      return
    }

    const { model, messages, system, max_tokens, stream = false, tools } = body
    // betas, thinking, metadata, top_p, etc. intentionally dropped

    const ollamaMessages = toOllamaMessages(messages, system)
    const ollamaTools    = toOllamaTools(tools)
    const inputTokens    = Math.ceil(JSON.stringify(ollamaMessages).length / 4)

    console.log(`[${new Date().toISOString()}] ${model ?? '?'} → ${MODEL} stream=${stream} tools=${tools?.length ?? 0}`)

    try {
      const ollamaResp = await ollamaChat(ollamaMessages, max_tokens, ollamaTools)
      const msg = buildAnthropicMsg(ollamaResp, inputTokens)
      console.log(`[${new Date().toISOString()}] ✓ stop=${msg.stop_reason} out_tokens=${msg.usage.output_tokens}`)

      if (stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' })
        res.end(msgToSSE(msg))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(msg))
      }
    } catch (err) {
      console.error(`[proxy] Error: ${err.message}`)
      res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: err.message } }))
    }
    return
  }

  // Unknown route — log and 404
  console.log(`[proxy] 404: ${req.method} ${url}`)
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: { message: `Not found: ${url}` } }))
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[proxy] Anthropic→Ollama on http://127.0.0.1:${PORT}`)
  console.log(`[proxy] Model: ${MODEL} @ ${OLLAMA.host}:${OLLAMA.port}`)
})
