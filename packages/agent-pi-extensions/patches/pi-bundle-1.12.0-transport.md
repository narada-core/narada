# Transport diagnostics for managed Pi 1.12.0

The managed CLI loads `dist/bundle/chunks/openai-codex-responses-Q5PFL2F6.js`, not the separate `pi-ai/dist/api` module. Use this script only for the managed 1.12.0 build. It does not change the timeout or retry settings.

From `packages/agent-pi-extensions`, use PowerShell and Node 24:

```powershell
$release = "$HOME/.pi/agent/install/releases/1.12.0"
$bundle = "$release/node_modules/@earendil-works/pi-coding-agent/dist/bundle"
$patch = 'patches/pi-bundle-1.12.0-transport.mjs'
node $patch check $bundle
node patches/test-pi-bundle-1.12.0-transport.mjs $release
```

`check` does not write files. The test uses a temporary copy, the bundled provider registry, simulated connections and temporary SQLite files. It starts a new process for each version. It also tests repeat application, refusal of unexpected changes and exact restoration.

Only after approval, stop Pi processes that use the release. To install, run `node $patch apply $bundle`. To remove the instrumentation, run `node $patch restore $bundle`. Check the exit status and run `node $patch check $bundle` again. Start a new Pi process. `/reload` does not clear the provider module cache. This change affects the shared release, not only one session.

The script verifies the original SHA-256 and both directions of the transformation before replacement. It refuses unknown builds or other edits. Keep this version of the script for restoration. Do not bypass a failed check.

Use `/diagnostics operation=transport` after a new participant summary request. Match rows by request ID. `observer` comes from Narada. `ws_attempt` or `sse_attempt` confirms the adapter received the observer. Use `terminal_error` for the final cause. A WebSocket failure before fallback need not be the final failure. The patch cannot add detail to old records.
