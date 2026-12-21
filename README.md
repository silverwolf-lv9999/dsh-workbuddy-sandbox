# dsh-workbuddy-sandbox

Drive a WorkBuddy cloud sandbox (E2B envd + ACP) from DeepSeek Harness with a set of `wb_*` tools.

一个把 WorkBuddy 官方云端沙箱（E2B envd + ACP）接进 DeepSeek Harness 的插件：模型可以在沙箱里跑命令、读写文件、来回同步产物，也可以把任务交给云端 agent。

[中文说明](docs/DETAIL.md) · [License: GPL-3.0-only](LICENSE)

## Features

- `wb_exec` runs `/bin/sh -c` in a WorkBuddy cloud sandbox without spending cloud credits and without creating a cloud chat record.
- `wb_read` / `wb_write` / `wb_edit` / `wb_ls` operate on sandbox files through the envd gateway.
- `wb_sync` moves files between the local DSH working directory and the cloud sandbox.
- `wb_chat` sends an instruction to the cloud agent over ACP, either synchronously or as a DSH background job.
- `wb_keepalive` inspects and extends the sliding sandbox access point; it can also install an in-sandbox self-ping loop.
- `target=<conversation id>` selects any sandbox per call; `targets=[id, ...]` fans out read/exec/write/edit operations across several sandboxes at once.

## Install

In the DSH Web UI, open **Plugins → Add plugin** and enter:

```text
https://github.com/silverwolf-lv9999/dsh-workbuddy-sandbox
# or: github:silverwolf-lv9999/dsh-workbuddy-sandbox
```

From a local checkout, enter its absolute directory path instead.

If you are driving DSH from an agent, use the `plugin_manager` tool with
`action: install_bundle` and the same URL or directory as `target`.

The package is not published to npm yet, so installing by the npm name
`dsh-workbuddy-sandbox` will not work until it is published.

Then restart DSH, or wait for profile hot reload if your harness has it enabled.

## Quick start

```text
wb_auth action=cookie cookie=<browser Cookie header>
wb_sessions action=list
wb_use target=<conversation id>       # optional default
wb_exec target=<conversation id> command="python3 -V && ls -la /workspace"
wb_sync direction=down localPath=out remotePath=/workspace/out
```

After login, sandbox tools are visible without a prior `wb_use`. `wb_use` only sets the default target for calls that omit `target`.

## Security

Do not paste real cookies, tokens, or private repository history into issues. The plugin stores credentials only in DSH's local credential record, not in profile patch files.

## License

GPL-3.0-only. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
