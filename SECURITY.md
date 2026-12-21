# Security Policy

This plugin handles WorkBuddy account credentials and cloud sandbox execution.

## What is stored locally

- Cookies and Bearer tokens are stored in DSH's local credential record named `dsh-workbuddy-sandbox/session`.
- Resolved sandbox access points are cached in the same credential record.
- Sandbox files and commands do not copy your local DSH workspace automatically.

## What you should not do

- Do not paste real cookies, refresh tokens, sandbox tokens, or private repository history into GitHub issues.
- Do not commit DSH credential stores, exported logs containing bearer headers, or browser cookie jars.
- Do not run the plugin against sandboxes you do not control.

## If a credential leaks

1. Sign out or invalidate the WorkBuddy session if possible.
2. Run `wb_auth action=clear` inside DSH to forget local cookies, tokens, sessions, and bindings.
3. Re-login using a fresh cookie or SMS login.
4. Rotate any related access keys outside this project.

## Reporting

For private vulnerability reports, open a GitHub private security advisory or contact the repository owner through a private channel. Do not disclose credentials in public issues.
