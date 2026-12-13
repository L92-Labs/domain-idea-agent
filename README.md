# Domain Idea Agent

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Describe a project to generate and rank domain names, check availability
and build a visual identity. Use the web app, call the HTTP API or connect
an MCP client. Availability is a point-in-time estimate. The app never
registers a domain.

[Web app](https://domain-agent.l92-labs.com) · [HTTP reference](docs/api-reference.md) · [OpenAPI](docs/openapi.json) · [MCP tools](apps/api/mcp/README.md)

![Domain Idea Agent showing a generated brand concept](docs/images/domain-idea-agent-home.png)

## Run locally

Use Node.js 24 and pnpm 10.22.0. Run these commands at the repository root.

```sh
pnpm install --frozen-lockfile
pnpm db:migrate:local
pnpm dev
```

Open http://localhost:3000. The API runs at http://localhost:8787 and
serves MCP at `/mcp`. D1, KV and Durable Objects use local storage.
The source configuration uses RDAP and logs email locally. Availability
checks need network access. Real generation uses Cloudflare Workers AI
and may incur charges. Keep local secrets in `apps/api/.dev.vars`.

## Check the local API

With the development server running, use a second terminal to see which availability provider is active.

```sh
curl -fsS http://localhost:8787/healthz
```

## Verify changes

```sh
pnpm typecheck
pnpm lint
node --test scripts/dev-config.test.mjs
pnpm test
pnpm --filter @domain-idea-agent/web build
```

The API and web app share [schemas](packages/schemas). Run `pnpm docs:api`
after changing route contracts and include the updated files under `docs/`.

## Deployment

Replace the D1 and KV placeholders in [the API configuration](apps/api/wrangler.jsonc)
with your own resource IDs. Apply migrations and configure your own email,
AI and Turnstile settings. Set `NEXT_PUBLIC_API_ORIGIN` and
`NEXT_PUBLIC_TURNSTILE_SITE_KEY` before building the web app, and add your
web origin to the API's [allowed origins](apps/api/src/app.ts).
Use your own Cloudflare resources and secrets. Local defaults are for development.

[MIT license](LICENSE)

## Releases

After CI passes on main, maintainers can push a stable version tag such as `v1.2.3` to publish [release notes and source archives](https://github.com/L92-Labs/domain-idea-agent/releases).
