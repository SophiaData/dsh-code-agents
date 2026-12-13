# dsh-code-agents

First-class local **Codex** and **Antigravity (agy)** agent presets for DeepSeek Harness.

This package is intentionally separate from `@sophiadata-ai/dsh-claude`. Claude Code uses the Anthropic Agent SDK/CLI contract; Codex and agy expose different native process protocols, so keeping them in a separate bundle avoids coupling release and compatibility behavior.

## Presets

After installing the bundle into a DSH profile, new conversations can select:

- **Codex** — starts `codex app-server` and drives its JSON-RPC thread/turn protocol.
- **Antigravity** — starts `agy --input-format stream-json --output-format stream-json` and drives the native local CLI stream over stdio, reusing the CLI's existing login state.

Both runtimes stay local. DSH owns the outer conversation, process lifetime, cancellation, and presentation; the selected CLI owns its internal tools and agent loop.

## Current scope

The first implementation provides separate presets, per-agent managed processes, text output from native CLI turns, native tool execution inside the selected CLI, and cancellation on process teardown. It does not yet promise Claude-level incremental activity cards, complete permission mediation, history replay, Skills/Hooks/MCP projection, or Desktop release packaging. Those are follow-up compatibility milestones and must be verified against each CLI version.

## Install

Install the package into the active DSH profile with the official plugin manager, then restart DSH if the profile loader requests it. The package does not patch the DSH installation or store credentials.
