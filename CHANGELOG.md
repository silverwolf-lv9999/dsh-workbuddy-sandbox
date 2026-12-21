# Changelog

## 0.2.2 — 2026-12-21

- Added a sandbox capability prompt: public port URL template, `/workspace` volume persistence, idle recycling, keepalive, and syncing artifacts back.
- Added `sandboxPrompt` config (default `true`) to control the prompt injection.

## 0.2.1 — 2026-12-21

- Renamed the public package and repository to `dsh-workbuddy-sandbox` so the plugin purpose is clear.
- Updated the bundle row name and credential record name to match the public package.

## 0.2.0 — 2026-12-21

- `target=<conversation id>` on every sandbox tool; omitted target falls back to the session default.
- `wb_use` is now an optional default-target setter, not a prerequisite for seeing tools.
- Sandbox tools become visible once WorkBuddy login is present (`requireBinding: false` by default).
- `targets=[id, ...]` fan-out for `wb_exec`, `wb_ls`, `wb_read`, `wb_write`, and `wb_edit`, with per-sandbox output sections.
- `wb_keepalive` accepts `target` as an alias of `id`.
- Added target parsing tests and updated documentation.

## 0.1.0 — 2026-12-07

- Initial implementation: envd file/process tools, ACP chat, local/cloud sync, keepalive, console auth and token renewal.
