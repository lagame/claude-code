# 🔒 Local LLM Setup — Claude Code com Ollama

> **Objetivo:** Rodar o `claude-code` 100% offline, usando modelos locais via Ollama, sem nenhuma chamada externa real.

## Arquitetura

```
┌──────────────┐     Anthropic API      ┌──────────────┐     OpenAI API      ┌──────────────┐
│  Claude Code │ ─────────────────────▸  │   LiteLLM    │ ─────────────────▸  │    Ollama    │
│  (TypeScript)│     localhost:4000      │   (Proxy)    │    localhost:11434  │  (Local LLM) │
└──────────────┘                         └──────────────┘                     └──────────────┘
```

**Por que não apontar direto?**
O `claude-code` usa o SDK da Anthropic (`@anthropic-ai/sdk`), que fala o protocolo **Anthropic Messages API** (`POST /v1/messages`). O Ollama expõe **OpenAI-compatible API** (`POST /v1/chat/completions`). São formatos diferentes — o LiteLLM faz a tradução automaticamente.

---

## Pré-requisitos

| Componente | Versão Mínima | Instalação |
|------------|--------------|------------|
| **Ollama** | 0.3+ | [ollama.com/download](https://ollama.com/download) |
| **Python** | 3.9+ | [python.org](https://python.org) |
| **LiteLLM** | 1.40+ | `pip install "litellm[proxy]"` |
| **Node.js** | 18+ | Já instalado (para claude-code) |

---

## Guia Rápido

### 1. Instalar e iniciar o Ollama

```powershell
# Baixar um modelo (recomendado para código)
ollama pull qwen2.5-coder:7b

# Verificar que está rodando
ollama list
```

> O Ollama inicia automaticamente na instalação. Se não estiver rodando:
> ```powershell
> ollama serve
> ```

### 2. Instalar o LiteLLM

```powershell
pip install "litellm[proxy]"
```

### 3. Iniciar tudo (script automatizado)

```powershell
# A partir da raiz do projeto claude-code:
.\scripts\start-ollama-proxy.ps1
```

O script:
- ✅ Verifica se Ollama está rodando
- ✅ Verifica se o modelo está disponível
- ✅ Instala LiteLLM se necessário
- ✅ Inicia o proxy na porta 4000
- ✅ Configura as variáveis de ambiente
- ✅ Testa a tradução de API

### 4. Ou configure manualmente

```powershell
# Terminal 1: LiteLLM proxy
python -m litellm --config litellm-config.yaml --port 4000 --host 127.0.0.1

# Terminal 2: Claude Code
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:4000"
$env:ANTHROPIC_API_KEY = "sk-local-dev"
$env:ANTHROPIC_MODEL = "claude-3-5-sonnet-20241022"
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1"

npx claude
```

---

## Validação

```powershell
# Testar o stack completo
node scripts/validate-local-llm.mjs

# Testar apenas Ollama
curl http://127.0.0.1:11434/api/tags

# Testar LiteLLM
curl http://127.0.0.1:4000/health/liveliness

# Testar tradução Anthropic
curl -X POST http://127.0.0.1:4000/v1/messages `
  -H "Content-Type: application/json" `
  -H "x-api-key: sk-local-dev" `
  -H "anthropic-version: 2023-06-01" `
  -d '{"model":"claude-3-5-sonnet-20241022","max_tokens":20,"messages":[{"role":"user","content":"ping"}]}'
```

---

## Modelo Testado

| Modelo | Tamanho | RAM Necessária | Qualidade para Código |
|--------|---------|---------------|----------------------|
| `qwen2.5-coder:7b` | ~4.5 GB | 8 GB+ | ⭐⭐⭐ Boa |
| `qwen2.5-coder:14b` | ~9 GB | 16 GB+ | ⭐⭐⭐⭐ Muito boa |
| `deepseek-coder-v2:16b` | ~10 GB | 16 GB+ | ⭐⭐⭐⭐ Muito boa |
| `codellama:34b` | ~20 GB | 32 GB+ | ⭐⭐⭐⭐⭐ Excelente |

Para trocar o modelo:
1. `ollama pull <modelo>`
2. Edite `litellm-config.yaml` → troque `ollama/qwen2.5-coder:7b` pelo novo modelo
3. Reinicie o LiteLLM

---

## Variáveis de Ambiente

| Variável | Valor | Descrição |
|----------|-------|-----------|
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:4000` | Redireciona SDK para o LiteLLM local |
| `ANTHROPIC_API_KEY` | `sk-local-dev` | Chave dummy (LiteLLM aceita qualquer uma) |
| `ANTHROPIC_MODEL` | `claude-3-5-sonnet-20241022` | Nome mapeado no `litellm-config.yaml` |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` | Desabilita telemetria e traffic desnecessário |

---

## Limitações Conhecidas

### ⚠️ Funcionalidades que NÃO funcionam com modelos locais

| Feature | Status | Motivo |
|---------|--------|--------|
| **Tool Use / Function Calling** | ⚠️ Parcial | Modelos menores podem não formatar tool calls corretamente |
| **Extended Thinking** | ❌ Não funciona | Feature exclusiva dos modelos Claude |
| **Prompt Caching** | ❌ Não funciona | Feature da API Anthropic, ignorada pelo LiteLLM |
| **1M Context Window** | ❌ Não funciona | Modelos locais têm contexto menor (4K-128K) |
| **Image/Vision Input** | ⚠️ Parcial | Depende do modelo Ollama escolhido |
| **Streaming** | ✅ Funciona | LiteLLM traduz corretamente |
| **Multi-turn Conversations** | ✅ Funciona | Tradução transparente |
| **Code Generation** | ✅ Funciona | Qualidade depende do modelo |

### ⚠️ Erros esperados

- **`tool_use` errors:** O claude-code pode tentar chamar tools que o modelo local não suporta. Alguns comandos avançados podem falhar.
- **`max_tokens` warnings:** Modelos locais podem ter limites diferentes.
- **Respostas mais lentas:** Modelos locais dependem da sua GPU/CPU. Espere 5-30s por resposta com modelos 7B em CPU.
- **Formatação diferente:** O modelo local pode não seguir exatamente as convenções de formatação do Claude.

---

## Segurança

### O que continua protegido

- ✅ **Safety net ativo:** O `globalNetworkBlocker.ts` continua bloqueando todas as conexões externas
- ✅ **Localhost permitido:** Conexões para `127.0.0.1`, `localhost`, `::1` passam normalmente
- ✅ **Dashboard de auditoria:** Todas as tentativas bloqueadas continuam sendo logadas
- ✅ **Aba "Local LLM":** O dashboard mostra o status do Ollama e LiteLLM em tempo real
- ✅ **Zero telemetria:** Nenhum dado sai da máquina

### Verificação

Abra o dashboard de auditoria para confirmar:
```
.local-outbound-audit/dashboard.html
```

A aba **"Local LLM"** mostra:
- Status do Ollama (online/offline)
- Status do LiteLLM (online/offline)
- Modelo ativo
- Variáveis de ambiente configuradas
- Log de chamadas locais permitidas

---

## Voltar para o Modo Seguro (sem provider)

Para desconectar do Ollama e voltar ao estado "totalmente bloqueado":

```powershell
# Remover variáveis
Remove-Item Env:\ANTHROPIC_BASE_URL -ErrorAction SilentlyContinue
Remove-Item Env:\ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
Remove-Item Env:\ANTHROPIC_MODEL -ErrorAction SilentlyContinue

# Parar LiteLLM (encontre o PID)
Get-Process -Name python | Where-Object { $_.CommandLine -like '*litellm*' } | Stop-Process

# Parar Ollama (opcional)
ollama stop
```

O safety net continuará ativo — todas as chamadas externas permanecem bloqueadas.

---

## Troubleshooting

### "Ollama is not running"
```powershell
ollama serve   # Inicia o serviço
ollama list    # Verifica modelos
```

### "LiteLLM failed to start"
```powershell
# Verificar se a porta está livre
Get-NetTCPConnection -LocalPort 4000

# Iniciar com debug
python -m litellm --config litellm-config.yaml --port 4000 --detailed_debug
```

### "Model not found"
```powershell
ollama pull qwen2.5-coder:7b
# Edite litellm-config.yaml se usar outro modelo
```

### "Translation error"
O LiteLLM pode ter problemas com alguns formatos. Verifique:
```powershell
# Teste direto ao Ollama (OpenAI format)
curl -X POST http://127.0.0.1:11434/v1/chat/completions `
  -H "Content-Type: application/json" `
  -d '{"model":"qwen2.5-coder:7b","messages":[{"role":"user","content":"hello"}]}'
```

---

## Arquivos Relacionados

| Arquivo | Descrição |
|---------|-----------|
| `litellm-config.yaml` | Configuração do proxy LiteLLM |
| `scripts/start-ollama-proxy.ps1` | Script de setup automatizado |
| `scripts/validate-local-llm.mjs` | Script de validação do stack |
| `.local-outbound-audit/dashboard.html` | Dashboard com aba Local LLM |
| `src/security/globalNetworkBlocker.ts` | Safety net (permite localhost) |
| `src/security/outboundAudit.ts` | Engine de auditoria |
