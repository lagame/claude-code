#!/usr/bin/env node
/**
 * ============================================================================
 * validate-local-llm.mjs — Test the local LLM proxy stack
 * ============================================================================
 *
 * Validates:
 *   1. Ollama is running and reachable
 *   2. Target model is loaded
 *   3. LiteLLM proxy is translating correctly
 *   4. Anthropic Messages API format works through the proxy
 *
 * Usage:
 *   node scripts/validate-local-llm.mjs
 *   node scripts/validate-local-llm.mjs --ollama-port 11434 --litellm-port 4000
 * ============================================================================
 */

const OLLAMA_PORT = process.argv.includes('--ollama-port')
  ? parseInt(process.argv[process.argv.indexOf('--ollama-port') + 1], 10)
  : 11434

const LITELLM_PORT = process.argv.includes('--litellm-port')
  ? parseInt(process.argv[process.argv.indexOf('--litellm-port') + 1], 10)
  : 4000

const OLLAMA_URL = `http://127.0.0.1:${OLLAMA_PORT}`
const LITELLM_URL = `http://127.0.0.1:${LITELLM_PORT}`

// ── Helpers ────────────────────────────────────────────────────────────────

const green = (s) => `\x1b[32m${s}\x1b[0m`
const red = (s) => `\x1b[31m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`
const cyan = (s) => `\x1b[36m${s}\x1b[0m`
const dim = (s) => `\x1b[2m${s}\x1b[0m`

let passed = 0
let failed = 0
let warnings = 0

function ok(msg) { passed++; console.log(`  ${green('✓')} ${msg}`) }
function fail(msg) { failed++; console.log(`  ${red('✗')} ${msg}`) }
function warn(msg) { warnings++; console.log(`  ${yellow('⚠')} ${msg}`) }
function step(msg) { console.log(`  ${cyan('▸')} ${msg}`) }
function info(msg) { console.log(`    ${dim(msg)}`) }

async function fetchJSON(url, options = {}) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeout || 10000)
  try {
    const res = await fetch(url, { ...options, signal: controller.signal })
    clearTimeout(timeout)
    const text = await res.text()
    try { return { status: res.status, data: JSON.parse(text), raw: text } }
    catch { return { status: res.status, data: null, raw: text } }
  } catch (e) {
    clearTimeout(timeout)
    throw e
  }
}

// ── Test 1: Ollama ─────────────────────────────────────────────────────────

async function testOllama() {
  console.log('')
  console.log(`${cyan('━━━ Test 1: Ollama Connectivity ━━━')}`)
  step(`Checking ${OLLAMA_URL}/api/tags ...`)

  try {
    const { data } = await fetchJSON(`${OLLAMA_URL}/api/tags`)
    ok(`Ollama is running`)

    if (data?.models?.length > 0) {
      const modelNames = data.models.map(m => m.name)
      ok(`Models available: ${modelNames.join(', ')}`)
      return modelNames
    } else {
      warn('No models loaded in Ollama')
      info('Run: ollama pull qwen2.5-coder:7b')
      return []
    }
  } catch (e) {
    fail(`Ollama is NOT reachable at ${OLLAMA_URL}`)
    info(`Error: ${e.message}`)
    info('Start Ollama with: ollama serve')
    return null
  }
}

// ── Test 2: Ollama Direct Generation ───────────────────────────────────────

async function testOllamaGenerate(models) {
  console.log('')
  console.log(`${cyan('━━━ Test 2: Ollama Direct Generation ━━━')}`)

  if (!models || models.length === 0) {
    fail('Skipping — no models available')
    return false
  }

  const model = models[0].replace(':latest', '')
  step(`Testing direct generation with ${model} ...`)

  try {
    const { data } = await fetchJSON(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt: 'Say "hello" and nothing else.',
        stream: false,
        options: { num_predict: 20 }
      }),
      timeout: 60000
    })

    if (data?.response) {
      ok(`Ollama generates text: "${data.response.trim().substring(0, 80)}"`)
      return true
    } else {
      warn('Ollama responded but no text generated')
      info(JSON.stringify(data).substring(0, 200))
      return false
    }
  } catch (e) {
    fail(`Ollama generation failed: ${e.message}`)
    return false
  }
}

// ── Test 3: LiteLLM Health ─────────────────────────────────────────────────

async function testLiteLLMHealth() {
  console.log('')
  console.log(`${cyan('━━━ Test 3: LiteLLM Proxy Health ━━━')}`)
  step(`Checking ${LITELLM_URL}/health/liveliness ...`)

  try {
    const { status, data } = await fetchJSON(`${LITELLM_URL}/health/liveliness`)
    if (status === 200) {
      ok('LiteLLM proxy is healthy')
      return true
    } else {
      warn(`LiteLLM responded with status ${status}`)
      return true // still reachable
    }
  } catch (e) {
    fail(`LiteLLM is NOT reachable at ${LITELLM_URL}`)
    info(`Error: ${e.message}`)
    info('Start LiteLLM: python -m litellm --config litellm-config.yaml --port 4000')
    return false
  }
}

// ── Test 4: LiteLLM Model List ─────────────────────────────────────────────

async function testLiteLLMModels() {
  console.log('')
  console.log(`${cyan('━━━ Test 4: LiteLLM Model Routing ━━━')}`)
  step(`Checking ${LITELLM_URL}/v1/models ...`)

  try {
    const { data } = await fetchJSON(`${LITELLM_URL}/v1/models`, {
      headers: { 'Authorization': 'Bearer sk-local-dev' }
    })

    if (data?.data?.length > 0) {
      const modelIds = data.data.map(m => m.id)
      ok(`LiteLLM serves ${modelIds.length} model(s): ${modelIds.join(', ')}`)
      return modelIds
    } else {
      warn('LiteLLM returned no models')
      return []
    }
  } catch (e) {
    fail(`Could not list LiteLLM models: ${e.message}`)
    return null
  }
}

// ── Test 5: Anthropic Messages API Translation ─────────────────────────────

async function testAnthropicTranslation() {
  console.log('')
  console.log(`${cyan('━━━ Test 5: Anthropic Messages API Translation ━━━')}`)
  step('Sending Anthropic-format request through LiteLLM → Ollama ...')

  try {
    const { status, data, raw } = await fetchJSON(`${LITELLM_URL}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'sk-local-dev',
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 50,
        messages: [
          { role: 'user', content: 'Reply with exactly: LOCAL_LLM_OK' }
        ]
      }),
      timeout: 120000 // 2 minutes for slow local models
    })

    if (status === 200 && data) {
      if (data.content) {
        const text = data.content.map(c => c.text || '').join('')
        ok(`Translation works! Response: "${text.trim().substring(0, 100)}"`)
        return true
      } else if (data.choices) {
        // OpenAI format — LiteLLM may not fully translate response
        const text = data.choices[0]?.message?.content || ''
        warn(`Response in OpenAI format (not fully translated): "${text.trim().substring(0, 100)}"`)
        info('This may still work with claude-code depending on SDK version')
        return true
      }
      ok('Got a response (format may vary)')
      return true
    } else {
      warn(`LiteLLM responded with status ${status}`)
      info(`Response: ${raw?.substring(0, 300)}`)
      return false
    }
  } catch (e) {
    fail(`Anthropic translation failed: ${e.message}`)
    info('This is the critical test — claude-code needs this to work')
    return false
  }
}

// ── Test 6: Environment Variables ──────────────────────────────────────────

function testEnvironment() {
  console.log('')
  console.log(`${cyan('━━━ Test 6: Environment Variables ━━━')}`)

  const checks = [
    { name: 'ANTHROPIC_BASE_URL', expected: `http://127.0.0.1:${LITELLM_PORT}`, value: process.env.ANTHROPIC_BASE_URL },
    { name: 'ANTHROPIC_API_KEY', expected: 'any non-empty', value: process.env.ANTHROPIC_API_KEY },
    { name: 'ANTHROPIC_MODEL', expected: 'any value', value: process.env.ANTHROPIC_MODEL },
  ]

  for (const { name, expected, value } of checks) {
    if (value) {
      const display = name === 'ANTHROPIC_API_KEY' ? value.substring(0, 10) + '***' : value
      ok(`${name} = ${display}`)
    } else {
      warn(`${name} is not set (expected: ${expected})`)
      info(`Set it: $env:${name} = "${expected === 'any non-empty' ? 'sk-local-dev' : expected}"`)
    }
  }
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('')
  console.log('╔══════════════════════════════════════════════════════════╗')
  console.log('║       🔒 Local LLM Stack Validation                     ║')
  console.log('║       Claude Code → LiteLLM → Ollama                   ║')
  console.log('╚══════════════════════════════════════════════════════════╝')

  const models = await testOllama()
  if (models) await testOllamaGenerate(models)

  const litellmOk = await testLiteLLMHealth()
  if (litellmOk) {
    await testLiteLLMModels()
    await testAnthropicTranslation()
  }

  testEnvironment()

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log('')
  console.log('═══════════════════════════════════════════════════════════')
  console.log(`  Results: ${green(`${passed} passed`)}, ${failed > 0 ? red(`${failed} failed`) : `${failed} failed`}, ${warnings > 0 ? yellow(`${warnings} warnings`) : `${warnings} warnings`}`)

  if (failed === 0) {
    console.log('')
    console.log(green('  ✓ Stack is ready! Run claude-code with:'))
    console.log('')
    console.log(`    $env:ANTHROPIC_BASE_URL = "http://127.0.0.1:${LITELLM_PORT}"`)
    console.log('    $env:ANTHROPIC_API_KEY = "sk-local-dev"')
    console.log('    $env:ANTHROPIC_MODEL = "claude-3-5-sonnet-20241022"')
    console.log('    npx claude')
  } else {
    console.log('')
    console.log(red('  ✗ Some checks failed. Fix the issues above before running claude-code.'))
  }
  console.log('')

  process.exit(failed > 0 ? 1 : 0)
}

main().catch(e => {
  console.error(red(`Fatal: ${e.message}`))
  process.exit(1)
})
