# Validation

## 2026-12-14 local smoke

- `pnpm run check`: passed (TypeScript + tsdown build).
- `codex app-server`: `initialize` returned a Codex App Server user agent and Codex home; the process accepted the JSON-RPC handshake.
- `agy --input-format stream-json --output-format stream-json`: returned `init`, incremental `step_update`, and `result` events for a fixed prompt; response text was `AGY_STREAM_LOGIN_OK`, proving the existing local agy login is reused.
- `agy acp`: initialized, but its separate ACP `authenticate` flow returned `Sign-in was cancelled` in a non-interactive stdio process; the DSH adapter therefore uses agy's native stream-json mode instead of ACP.

This is a protocol and build smoke only. It does not claim Desktop installation, permission approval, history recovery, Skills/Hooks/MCP compatibility, or a successful authenticated Codex/agy turn.
