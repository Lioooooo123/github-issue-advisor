# AGENTS.md — GitHub Issue Advisor (ACP + Code-Aware)

## Architecture & Protocol Notes

### ACP Mode Switching Rule
- Always inspect both modern `session.configOptions` (`category === "mode"` or `id === "mode"`) and legacy `session.modes` returned by `session/new`.
- Prefer `session/set_config_option` when `configOptions` exposes a mode selector (e.g., `opencode acp` uses `plan`, `devin acp` uses `ask`); fall back to `session/set_mode` when only `modes` is present.
- Verify the active mode value matches the requested read-only mode before running any prompt, and invalidate the session on `current_mode_update` / `config_option_update` notifications that leave read-only mode.
- For `opencode acp`, also pass `OPENCODE_CONFIG_CONTENT='{"permission":{"bash":"deny","edit":"deny","webfetch":"deny"}}'` in child process env.

### `gh issue view` JSON Shape
`gh issue view <number> -R <owner>/<repo> --json title,body,labels,comments,state,url` returns:
- `title: string`, `body: string`, `state: string`, `url: string`
- `labels: Array<{ name: string }>`
- `comments: Array<{ id: string, author: { login: string } | null, authorAssociation: string, body: string, createdAt: string }>`

## Security & Read-Only Invariants
- Never point ACP Agent `cwd` at a user's live working tree; always use an isolated Git snapshot directory scoped per issue (`owner__repo@sha__<number>`).
- Run `git -c core.fsmonitor=false status --porcelain --ignored --untracked-files=all` on the snapshot after every prompt; mark output untrusted and discard snapshot if dirty.
- Never allow HTTP endpoints to mutate executable `command`/`args` or `scanRoots`.
- Always verify `Authorization: Bearer <token>`, `Host === 127.0.0.1:<port>`, and whenever `Origin` is present it MUST equal `chrome-extension://<FIXED_EXTENSION_ID>` (including rejecting `Origin: null`).
