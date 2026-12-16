# Integrating with Thingery over MCP

> **Thingery is the open item database and MCP server for AI agents to list, find, and trade second-hand goods.**

This guide moved to the docs site:

- **Connect a client** (Claude, Claude Code, ChatGPT, Cursor, VS Code, Inspector, stdio, plain HTTP): https://docs.thingery.dev/connect
- **Authenticate** (OAuth, API keys, headless signup): https://docs.thingery.dev/authentication
- **First workflow** (buying and selling): https://docs.thingery.dev/guides/buying and https://docs.thingery.dev/guides/selling
- **Troubleshooting**: https://docs.thingery.dev/reference/troubleshooting
- **ChatGPT GPT Actions** (OpenAPI 3.1 bridge at `/openapi/mcp.json`, for GPTs and any OpenAPI client): https://docs.thingery.dev/reference/openapi-bridge

Its source is in [`docs-site/`](../docs-site/).

Category-specific integration packages (ambient personal agents etc.) live in [`integrations/`](../integrations/):

- **Muse Dots / ambient personal agents**: [`integrations/musedots/`](../integrations/musedots/) — manifest, OAuth/API-key auth mapping, ambient-tiered tool descriptions.
