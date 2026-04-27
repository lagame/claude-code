# 🔒 Local LLM Setup — Claude Code + Ollama (Zero Cloud)

> **Objetivo:** Rodar o `claude-code` 100% offline, sem nenhuma chamada à API da Anthropic,
> sem OAuth, sem telemetria — usando modelos locais via Ollama.

---

## Por que isso existe?

O Claude Code oficial exige:
1. Autenticação OAuth no browser (cloud.anthropic.com)
2. Chave de API válida (paga) para cada requisição
3. Envio de telemetria e dados de uso

Este fork substitui toda essa cadeia por um **proxy Node.js local** que intercepta as
chamadas do SDK Anthropic e as redireciona para o Ollama — sem dependência de nenhum
serviço externo.

---

## Arquitetura

```
┌──────────────────┐  Anthropic API (HTTP)  ┌─────────────────────┐  Ollama API (HTTP)  ┌──────────────┐
│   Claude Code    │ ──────────────────────▶ │   ollama-proxy.mjs  │ ───────────────────▶ │    Ollama    │
│ (TypeScript CLI) │    localhost:4000        │   (Node.js puro)    │   localhost:11434    │  (Local LLM) │
└──────────────────┘                         └─────────────────────┘                      └──────────────┘
```

**Tradução feita pelo proxy:**
| Anthropic (entrada) | Ollama (saída) |
|---------------------|----------------|
| `POST /v1/messages` | `POST /api/chat` |
| `tools[]` (input_schema) | `tools[]` (parameters) |
| `tool_use` blocks | `tool_calls` |
| `tool_result` messages | `{role: "tool"}` |
| SSE streaming | Resposta completa → SSE sintético |

---

## Pré-requisitos

| Componente | Versão | Link |
|------------|--------|------|
| **Ollama** | 0.3+ | [ollama.com/download](https://ollama.com/download) |
| **Node.js** | 18+ | [nodejs.org](https://nodejs.org) |
| **claude** CLI | qualquer | `npm i -g @anthropic-ai/claude-code` |

Python e LiteLLM **não são necessários** — o proxy é Node.js puro, sem dependências.

---

## Início Rápido

### 1. Instalar Ollama e baixar um modelo

```powershell
# Recomendado: equilíbrio velocidade × qualidade de código
ollama pull qwen2.5-coder:3b

# Alternativa mais rápida (geral)
ollama pull llama3.2:3b

# Alternativa mais capaz (código complexo)
ollama pull qwen2.5-coder:7b
```

### 2. Iniciar o stack completo

```powershell
# A partir da raiz do projeto:
.\scripts\start-ollama-proxy.ps1
```

O script faz automaticamente:
- ✅ Verifica se o Ollama está rodando e o modelo disponível
- ✅ Mata instâncias antigas do proxy na porta 4000
- ✅ Inicia o `ollama-proxy.mjs` em background
- ✅ Configura todas as variáveis de ambiente
- ✅ Valida o proxy (health → models → mensagem de teste)
- ✅ Abre o Claude Code em **bare mode** (sem login, sem OAuth)

### 3. Escolher um modelo diferente

```powershell
.\scripts\start-ollama-proxy.ps1 -Model "qwen2.5-coder:7b"
.\scripts\start-ollama-proxy.ps1 -Model "llama3.2:3b"
.\scripts\start-ollama-proxy.ps1 -SkipClaude    # só sobe o proxy, sem abrir o Claude
.\scripts\start-ollama-proxy.ps1 -SkipValidation # pula os testes de health
```

---

## Como o Login foi Eliminado

O Claude Code usa o campo `CLAUDE_CODE_SIMPLE=1` (bare mode) para:
- Autenticar **estritamente** por `ANTHROPIC_API_KEY` (env var)
- Pular todo o fluxo OAuth / browser
- Não fazer leituras de keychain ou credenciais do sistema

Combinado com `ANTHROPIC_BASE_URL=http://127.0.0.1:4000`, o SDK nunca tenta
contato com os servidores da Anthropic.

```powershell
# Variáveis configuradas pelo script:
$env:ANTHROPIC_BASE_URL   = "http://127.0.0.1:4000"
$env:ANTHROPIC_API_KEY    = "sk-local-dev"        # qualquer valor, proxy aceita
$env:ANTHROPIC_AUTH_TOKEN = "sk-local-dev"
$env:CLAUDE_CODE_SIMPLE   = "1"                   # bare mode — sem OAuth
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"
$env:DISABLE_TELEMETRY    = "1"
$env:DISABLE_UPDATES      = "1"
```

---

## Modelos Testados

| Modelo | Tamanho | Velocidade | Tool Use | Ideal para |
|--------|---------|-----------|----------|-----------|
| `llama3.2:3b` | 1.9 GB | ⚡⚡⚡ | ✅ | Respostas rápidas, uso geral |
| `qwen2.5-coder:3b` | 1.9 GB | ⚡⚡⚡ | ✅ | **Padrão recomendado** — código + velocidade |
| `qwen2.5-coder:7b` | 4.4 GB | ⚡⚡ | ✅ | Código complexo, raciocínio técnico |
| `llama3.1:8b` | 4.6 GB | ⚡⚡ | ✅ | Equilíbrio geral |
| `qwen2.5-coder:14b` | 8.4 GB | ⚡ | ✅ | Máxima qualidade, hardware alto |

> **Nota sobre Tool Use:** modelos menores às vezes emitem a chamada de ferramenta
> como JSON no texto em vez de `tool_calls` estruturado. O proxy detecta e converte
> automaticamente via `parseTextToolCalls()`.

---

## Limitações Conhecidas

| Feature | Status | Motivo |
|---------|--------|--------|
| **Tool Use / Function Calling** | ⚠️ Parcial | Modelos 3B podem alucinar tool calls |
| **Extended Thinking** | ❌ | Feature exclusiva Claude — parâmetro descartado pelo proxy |
| **Prompt Caching** | ❌ | Feature da API Anthropic — ignorada silenciosamente |
| **Contexto > 128K** | ❌ | Limitação dos modelos locais |
| **Vision / Imagens** | ❌ | Não implementado no proxy |
| **Streaming SSE** | ✅ | Proxy coleta resposta completa e emite SSE sintético |
| **Multi-turn / histórico** | ✅ | Conversão bidirecional de mensagens |
| **Geração de código** | ✅ | Qualidade depende do modelo |
| **Comandos bash locais** | ✅ | Claude Code executa localmente — modelo só decide o comando |

---

## Arquivos do Fork

| Arquivo | Função |
|---------|--------|
| `scripts/ollama-proxy.mjs` | Proxy Node.js (Anthropic API → Ollama) |
| `scripts/start-ollama-proxy.ps1` | Bootstrap: inicia stack + valida + abre Claude |
| `scripts/validate-local-llm.mjs` | Validação isolada do stack |
| `scripts/validate-outbound-audit.mjs` | Auditoria de chamadas externas |
| `src/security/globalNetworkBlocker.ts` | Bloqueia chamadas externas em runtime |
| `src/security/outboundAudit.ts` | Log de todas as tentativas de rede |
| `src/services/analytics/*` | Telemetria da Anthropic — neutralizada |
| `litellm-config.yaml` | Config legada do LiteLLM (substituído, mantido como referência) |

---

## Troubleshooting

### "Not logged in · Run /login"
Não é um erro bloqueante — o Claude Code exibe o aviso mas opera normalmente
em bare mode. Se o Claude Code abrir uma URL do browser, certifique-se de que
`CLAUDE_CODE_SIMPLE=1` está setado antes de iniciar.

### Proxy não responde
```powershell
# Verificar se está escutando
Get-NetTCPConnection -LocalPort 4000 -State Listen

# Testar manualmente
Invoke-RestMethod http://127.0.0.1:4000/health
```

### Resposta muito lenta
```powershell
# Trocar para modelo menor
.\scripts\start-ollama-proxy.ps1 -Model "qwen2.5-coder:3b"
# ou
.\scripts\start-ollama-proxy.ps1 -Model "llama3.2:3b"
```

### Modelo emite tool call como texto JSON
O proxy tem detecção automática (`parseTextToolCalls`) — se o modelo emitir
`{"name":"Bash","arguments":{...}}` no texto, o proxy converte para `tool_use`
e sinaliza `stop_reason: "tool_use"` para o Claude Code executar normalmente.

### Ollama não está rodando
```powershell
ollama serve        # Inicia o daemon
ollama list         # Verifica modelos instalados
ollama pull qwen2.5-coder:3b  # Baixa o modelo padrão
```

---

## Voltar ao Modo Sem Proxy

```powershell
# Parar o proxy
Get-NetTCPConnection -LocalPort 4000 -State Listen |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }

# Limpar variáveis do ambiente atual
Remove-Item Env:\ANTHROPIC_BASE_URL, Env:\ANTHROPIC_API_KEY,
            Env:\CLAUDE_CODE_SIMPLE, Env:\ANTHROPIC_AUTH_TOKEN -ErrorAction SilentlyContinue
```
