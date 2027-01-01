# GLAV GitHub Action

Runs a free GLAV Lite scan on every pull request, comments with the issues found, and fails the check when open Critical or High issues remain.

The Action calls the existing GLAV API. It does not scan the site itself. This folder is self-contained: `action.yml` runs `index.mjs` with Node, and that file imports only `./lib.mjs`.

## Version

Publish this folder as `glavai/glav-action`. Tag releases as `v1`, `v1.0.0`, and later `v1.x.y`. Customers pin the moving major tag:

```yaml
- uses: glavai/glav-action@v1
```

## Setup

1. In GLAV, open **API Access → Tokens** and create a **GitHub Action token**. Store the secret as `GLAV_API_TOKEN`.
2. Copy [the example workflow](example.yml) to `.github/workflows/glav.yml`.
3. For a preview URL, leave `target-url` as `preview`. For a fixed test site, set `target-url` to that site.

The comment links to the paid plan with `utm_source=github-action`.

## Inputs

| Input             | Required | Meaning                              |
| ----------------- | -------- | ------------------------------------ |
| `api-token`       | yes      | Workspace API token                  |
| `target-url`      | no       | Site URL, or `preview`               |
| `use-preview-url` | no       | `true` to always use the preview URL |
| `api-url`         | no       | Defaults to `https://api.glav.ai`    |
