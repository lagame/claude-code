# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Context

This is an extracted copy of the TypeScript source from the `@anthropic-ai/claude-code` v2.1.88 npm package, obtained from the `cli.js.map` source map. It is **not** a buildable standalone project — it has no `tsconfig.json`, no build scripts, no test runner, and no lint configuration at the repo root. The actual build system lives in Anthropic's internal monorepo (Bun bundler, Biome linter).

The code is useful for reading, referencing, and understanding the internals of Claude Code, but cannot be compiled or run directly from this repo.

## Architecture

### Entry & Main Loop

- **`src/main.tsx`** — Application entry point. Bootstraps the React/Ink terminal UI and the `AppState` context.
- **`src/query.ts`** — Main query processing loop: sends messages to Claude API, handles streaming responses, dispatches tool calls.
- **`src/QueryEngine.ts`** — Low-level API communication, retry logic, and message assembly.

### State Management

Centralized Zustand-style store:
- **`src/state/AppStateStore.ts`** — Store shape (settings, model config, tasks, agents, UI flags, bridge/remote session state).
- **`src/state/store.ts`** — Store implementation (get/set).
- **`src/state/selectors.ts`** — Memoized selectors for state slices.
- **`src/state/onChangeAppState.ts`** — Side-effect handler that reacts to state transitions.

### Tools

Each tool lives in `src/tools/<ToolName>/` with a consistent interface defined in `src/tools/Tool.ts`. Tool registration (including feature-flag gating) is in `src/tools/tools.ts`.

Key tool categories:
- **File I/O:** `FileReadTool`, `FileWriteTool`, `FileEditTool`, `NotebookEditTool`
- **Search:** `GlobTool`, `GrepTool`
- **Execution:** `BashTool`, `PowerShellTool`, `REPLTool`
- **Web:** `WebFetchTool`, `WebSearchTool`
- **Planning:** `EnterPlanModeTool`, `ExitPlanModeV2Tool`
- **Tasks/Agents:** `TaskCreateTool`, `TaskGetTool`, `TaskListTool`, `TaskUpdateTool`, `AgentTool`, `SkillTool`
- **MCP:** `MCPTool`, `ListMcpResourcesTool`, `ReadMcpResourceTool`

### Commands

`src/commands.ts` registers 80+ slash commands. Each command has its own directory under `src/commands/<name>/` containing an `index.ts` and optional `.tsx` React components for interactive UI.

### Services

`src/services/` contains business-logic modules decoupled from UI:
- `api/` — Claude API client, errors, token management
- `mcp/` — Multi-Model Context Protocol server integration
- `compact/` — Message compaction strategies for long conversations
- `plugins/` — Plugin loading
- `analytics/` — Event tracking, GrowthBook experiments
- `tools/` — `StreamingToolExecutor` and tool orchestration

### UI Layer

Built with [Ink](https://github.com/vadimdemedes/ink) (React for terminals). Components live in `src/components/`. The root component is `src/components/App.tsx`.

### Bridge / Remote Sessions

`src/bridge/` implements an always-on persistent session mode. Transport implementations (`WebSocketTransport`, `SSETransport`, `HybridTransport`) are in `src/cli/transports/`.

### Key Utility Areas

- `src/utils/bash/` — Bash AST parsing, shell quoting, command specs, tree-sitter analysis
- `src/utils/permissions/` — Permission modes (`default | ask | allow | deny | bypass`) and denial tracking
- `src/utils/settings/` — Reading/writing user settings
- `src/utils/git/` — Git operation helpers
- `src/utils/model/` — Model selection and token counting

### Task System

`src/Task.ts` defines the task abstraction. Task types: `local_bash`, `local_agent`, `remote_agent`, `in_process_teammate`, `local_workflow`, `monitor_mcp`, `dream`. Each type has a unique ID prefix (`b/a/r/t/w/m/d`).

### Feature Flags

Dead-code elimination is done at bundle time using Bun's `feature()` calls. Feature-gated code (e.g., `VOICE_MODE`, `BRIDGE_MODE`) may appear in source but is stripped in the distributed binary.

### Linting

The codebase uses [Biome](https://biomejs.dev/) — look for `// biome-ignore` suppression comments rather than eslint-disable.
