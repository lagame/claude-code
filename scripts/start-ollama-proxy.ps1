<#
.SYNOPSIS
    Inicia o proxy local Anthropic→Ollama e abre o Claude Code em modo bare (sem OAuth).

.DESCRIPTION
    1. Verifica se o Ollama está rodando
    2. Verifica se o modelo está disponível (faz pull se necessário)
    3. Sobe o proxy Node.js (scripts/ollama-proxy.mjs) em background
    4. Valida o proxy com chamadas de saúde e teste de mensagem
    5. Seta variáveis de ambiente (incluindo CLAUDE_CODE_SIMPLE para bare mode)
    6. Abre o Claude Code com `claude --bare`

.EXAMPLE
    .\scripts\start-ollama-proxy.ps1
    .\scripts\start-ollama-proxy.ps1 -Model "qwen2.5-coder:14b"
    .\scripts\start-ollama-proxy.ps1 -SkipClaude
    .\scripts\start-ollama-proxy.ps1 -SkipValidation
#>

param(
    [string]$Model      = "qwen2.5-coder:3b",   # recomendado: evita tool hallucinations; alt: "7b" (mais inteligente), "llama3.2:3b" (rápido, mas instável)
    [int]$ProxyPort         = 4000,
    [int]$OllamaPort        = 11434,
    [switch]$SkipClaude,
    [switch]$SkipValidation
)

$ErrorActionPreference = "Stop"
$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir

function Write-Step { param($m) Write-Host "  ▸ $m" -ForegroundColor Cyan }
function Write-Ok   { param($m) Write-Host "  ✓ $m" -ForegroundColor Green }
function Write-Warn { param($m) Write-Host "  ⚠ $m" -ForegroundColor Yellow }
function Write-Fail { param($m) Write-Host "  ✗ $m" -ForegroundColor Red; exit 1 }

Write-Host ""
Write-Host "╔══════════════════════════════════════════════════════════╗" -ForegroundColor Blue
Write-Host "║      🔒 Claude Code  →  Ollama (local, bare mode)       ║" -ForegroundColor Blue
Write-Host "╚══════════════════════════════════════════════════════════╝" -ForegroundColor Blue
Write-Host ""

# ── 1. Ollama ────────────────────────────────────────────────────────────────
Write-Step "Verificando Ollama em http://127.0.0.1:$OllamaPort ..."
try {
    $tags = Invoke-RestMethod -Uri "http://127.0.0.1:$OllamaPort/api/tags" -TimeoutSec 5
    Write-Ok "Ollama está rodando"

    $modelNames = $tags.models | ForEach-Object { $_.name }
    $hasModel = $modelNames -contains $Model -or $modelNames -contains "$Model`:latest"

    if (-not $hasModel) {
        Write-Warn "Modelo '$Model' não encontrado. Baixando..."
        ollama pull $Model
        if ($LASTEXITCODE -ne 0) { Write-Fail "Falha ao baixar '$Model'" }
        Write-Ok "Modelo '$Model' baixado"
    } else {
        Write-Ok "Modelo '$Model' disponível"
    }
} catch {
    Write-Fail "Ollama não está acessível. Inicie com: ollama serve"
}

# ── 2. Node.js ───────────────────────────────────────────────────────────────
Write-Step "Verificando Node.js ..."
try {
    $nodeVer = node --version 2>&1
    Write-Ok "Node.js: $nodeVer"
} catch {
    Write-Fail "Node.js não encontrado. Instale em https://nodejs.org"
}

# ── 3. Proxy ─────────────────────────────────────────────────────────────────
$proxyScript = Join-Path $ScriptDir "ollama-proxy.mjs"
if (-not (Test-Path $proxyScript)) {
    Write-Fail "Proxy não encontrado: $proxyScript"
}

# Matar instâncias antigas na porta
$oldPid = (Get-NetTCPConnection -LocalPort $ProxyPort -State Listen -ErrorAction SilentlyContinue).OwningProcess
if ($oldPid) {
    Write-Warn "Porta $ProxyPort em uso (PID $oldPid). Reiniciando..."
    Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
    Start-Sleep 1
}

Write-Step "Iniciando proxy Node.js na porta $ProxyPort ..."
$env:OLLAMA_MODEL = $Model
$proxyProcess = Start-Process -FilePath "node" `
    -ArgumentList $proxyScript `
    -WorkingDirectory $ProjectRoot `
    -PassThru -WindowStyle Minimized

Start-Sleep 2

# Verificar se subiu
$listening = Get-NetTCPConnection -LocalPort $ProxyPort -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
    Write-Fail "Proxy não subiu na porta $ProxyPort. Verifique erros acima."
}
Write-Ok "Proxy rodando (PID $($proxyProcess.Id)) em http://127.0.0.1:$ProxyPort"

# ── 4. Variáveis de ambiente ─────────────────────────────────────────────────
Write-Host ""
Write-Host "  ── Configurando ambiente ──" -ForegroundColor Magenta

$env:ANTHROPIC_BASE_URL  = "http://127.0.0.1:$ProxyPort"
$env:ANTHROPIC_API_KEY   = "sk-local-dev"
$env:ANTHROPIC_AUTH_TOKEN = "sk-local-dev"
$env:ANTHROPIC_MODEL     = "claude-3-5-sonnet-20241022"

# Bare mode: auth estritamente por ANTHROPIC_API_KEY, sem OAuth, sem login
$env:CLAUDE_CODE_SIMPLE  = "1"

# Desabilitar telemetria e tráfego não essencial
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
$env:DISABLE_TELEMETRY   = "1"
$env:DISABLE_UPDATES     = "1"

Write-Ok "ANTHROPIC_BASE_URL   = $env:ANTHROPIC_BASE_URL"
Write-Ok "ANTHROPIC_API_KEY    = sk-local-***"
Write-Ok "ANTHROPIC_AUTH_TOKEN = sk-local-***"
Write-Ok "ANTHROPIC_MODEL      = $env:ANTHROPIC_MODEL"
Write-Ok "CLAUDE_CODE_SIMPLE   = 1  (bare mode – sem OAuth)"

# ── 5. Validação do proxy ─────────────────────────────────────────────────────
if (-not $SkipValidation) {
    Write-Host ""
    Write-Host "  ── Validando proxy ──" -ForegroundColor Magenta

    # 5a. Health
    Write-Step "GET /health ..."
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$ProxyPort/health" -TimeoutSec 5
        Write-Ok "Health: $($health.status)"
    } catch {
        Write-Warn "Health check falhou: $_"
    }

    # 5b. Models
    Write-Step "GET /v1/models ..."
    try {
        $models = Invoke-RestMethod -Uri "http://127.0.0.1:$ProxyPort/v1/models" -TimeoutSec 5
        Write-Ok "Models: $($models.data[0].id)"
    } catch {
        Write-Warn "Models check falhou: $_"
    }

    # 5c. Mensagem de teste via Anthropic API
    Write-Step "POST /v1/messages (teste rápido via Ollama) ..."
    $testBody = @{
        model      = "claude-3-5-sonnet-20241022"
        max_tokens = 32
        messages   = @(@{ role = "user"; content = "Reply with exactly: PROXY_OK" })
    } | ConvertTo-Json -Depth 5

    try {
        $testHeaders = @{
            "Content-Type"  = "application/json"
            "Authorization" = "Bearer sk-local-dev"
            "x-api-key"     = "sk-local-dev"
        }
        $testResp = Invoke-RestMethod `
            -Uri "http://127.0.0.1:$ProxyPort/v1/messages" `
            -Method POST `
            -Headers $testHeaders `
            -Body $testBody `
            -TimeoutSec 60
        $reply = $testResp.content[0].text
        Write-Ok "Resposta do Ollama: $reply"
        Write-Ok "✅ Proxy funcionando corretamente!"
    } catch {
        Write-Warn "Teste de mensagem falhou: $_"
        Write-Warn "O proxy pode estar OK mesmo assim. Continuando..."
    }
}

# ── 6. Resumo ────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "╔══════════════════════════════════════════════════════════╗" -ForegroundColor Green
Write-Host "║                   ✓ Stack pronto!                       ║" -ForegroundColor Green
Write-Host "╠══════════════════════════════════════════════════════════╣" -ForegroundColor Green
Write-Host "║  Ollama:  http://127.0.0.1:$OllamaPort                      ║" -ForegroundColor Green
Write-Host "║  Proxy:   http://127.0.0.1:$ProxyPort                       ║" -ForegroundColor Green
Write-Host "║  Modelo:  $($Model.PadRight(44))║" -ForegroundColor Green
Write-Host "║  Modo:    bare (CLAUDE_CODE_SIMPLE=1)              ║" -ForegroundColor Green
Write-Host "╚══════════════════════════════════════════════════════════╝" -ForegroundColor Green
Write-Host ""

# ── 7. Claude Code ───────────────────────────────────────────────────────────
if (-not $SkipClaude) {
    Write-Step "Iniciando Claude Code em modo bare (sem login)..."
    Write-Host ""

    # Usar o binário global instalado com flag --bare para auth por env var
    & claude --bare
}
