<!-- Context: project-intelligence/technical | Priority: critical | Version: 1.0 | Updated: 2026-12-21 -->

# Technical Domain

**Purpose**: Tech stack, architecture, and development patterns for the TeamDynamix MCP server and its sibling SDK.
**Last Updated**: 2026-12-21

## Quick Reference

**Update Triggers**: Tech stack changes | New patterns | Architecture decisions
**Audience**: Developers, AI agents

## Primary Stack

| Layer           | Technology                    | Version    | Rationale                                  |
| --------------- | ----------------------------- | ---------- | ------------------------------------------ |
| Language        | TypeScript (strict)           | 6.x        | Shared types across SDK and MCP            |
| Runtime         | Node.js                       | 22+        | ESM MCP stdio server, SDK client           |
| Package manager | pnpm                          | 10.x       | Locked dependencies in both repos          |
| MCP framework   | @modelcontextprotocol/sdk     | ^1.30      | Tool registration, stdio transport         |
| API client      | openapi-fetch + zod           | ^0.17 / ^4 | SDK generated from live TDX OpenAPI spec   |
| Build           | tsup (MCP) / Vite + tsc (SDK) | latest     | Single-file Node bundle; typed ESM package |
| Testing         | Vitest                        | 4/5.x      | Unit, MSW-backed SDK tests, drift guards   |
| Quality         | oxlint + oxfmt, rumdl         | latest     | CI lint/format/markdown gates              |
| Docs            | VitePress                     | ^1.6       | SDK and MCP documentation sites            |

## Architecture Pattern

- Two-repo system: `teamdynamix-ts` (SDK) is consumed by `teamdynamix-mcp` (MCP server).
- SDK exposes generated read routes (from the live TDX OpenAPI spec) plus curated mutations/helpers.
- MCP tools are thin boundaries: Zod-parse payload → `UnifiedTeamDynamixClient` → `render()` response.
- Active MCP surface: 11 domain gateways (`teamdynamix_tickets`, etc.), watch tools, bulk tools.

## Code Patterns

### MCP Gateway Action

```ts
case 'get_ticket_feed': {
  const parsed = parsePayload(
    z.object({ app_id: TeamDynamixAppIdSchema, ticket_id: z.number().int().positive() }),
    payload,
    action,
  );
  const feed = await client.getTicketFeed(parsed.app_id, parsed.ticket_id);
  return toSuccessResponse(
    { appId: parsed.app_id, ticketId: parsed.ticket_id, entries: feed },
    response_format,
  );
}
```

### SDK Route / Service Method

```ts
return executeSdkRoute(
  client,
  {
    domain: 'tickets',
    methodName: 'getTicketFeed',
    operationId: 'getAppIdTicketsIdFeed',
    path: '/api/{appId}/tickets/{id}/feed',
    httpMethod: 'GET',
    tags: ['Tickets'],
    mutating: false,
    destructive: false,
  },
  { params: { path: { appId, id: ticketId } } },
);
```

- Keep tool handlers thin; put domain logic in `UnifiedTeamDynamixClient` or the SDK.
- Return `{ content: [{ type: 'text', text: render(...) }], structuredContent }` or `toSuccessResponse(payload, format)`.
- Errors: SDK throws `TeamDynamixClientError`; MCP catches and returns `{ isError: true }` (`toErrorResponse`).

## Naming Conventions

| Type                | Convention                                     | Example                                  |
| ------------------- | ---------------------------------------------- | ---------------------------------------- |
| Files               | kebab-case, domain-prefixed for tools          | `teamdynamix.tickets.tools.ts`           |
| Functions / methods | camelCase                                      | `createConfiguredTeamDynamixClient`      |
| Types / schemas     | PascalCase                                     | `TicketSearchSchema`, `TeamDynamixSdk`   |
| MCP tools / actions | snake_case                                     | `teamdynamix_tickets`, `get_ticket_feed` |
| SDK domains         | camelCase                                      | `ticketRelationships`, `referenceData`   |
| Env vars            | SCREAMING_SNAKE, `TEAMDYNAMIX_` prefix         | `TEAMDYNAMIX_ENABLE_WRITE_TOOLS`         |
| Tests               | co-located `*.test.ts` / SDK `tests/*.test.ts` | `teamdynamix.kb.tools.test.ts`           |

## Code Standards

- TypeScript strict; no `any` — use `unknown` + type guards, generics, or unions.
- Prefer `const`, early returns, optional chaining, nullish coalescing, async/await.
- Validate inputs at boundaries with Zod; MCP schemas live in `src/schemas/teamdynamix/index.ts`.
- Keep tools thin; services/SDK own API logic; avoid premature abstractions.
- TDD Red → Green → Refactor; run `typecheck`, `lint`, `format:check`, `test`, `build` before push.
- Update `docs/reference/tools.md` and `skills/teamdynamix/references/tool-catalog.md` when tool surface changes (drift test enforces this).
- Conventional commits; preserve pre-existing work; do not add unrequested features.
- Respect TDX rate limits (60 req/60s); batch/cap extra reads, perform writes sequentially.

## Security Requirements

- HTTPS-only base URL (`ensureHttps`); reject non-HTTPS config.
- Credentials from environment only — never hardcode or log secrets; redact config output.
- Write/delete/admin tools disabled by default; require `TEAMDYNAMIX_ENABLE_WRITE_TOOLS` / `TEAMDYNAMIX_ENABLE_DELETE_TOOLS`.
- Destructive actions require explicit `confirm: true`.
- Validate/sanitize all tool payloads before API calls; treat tool input as untrusted.
- SDK runtime validation defaults to fail-closed; MCP uses fail-open after Zod validation (live-spec drift).
- Watch tools are strictly read-only toward TDX; local ledger writes are atomic and fail-closed on corruption.
- Retry with backoff on 429/5xx; never expose auth tokens in errors.

## 📂 Codebase References

- `src/index.ts` — MCP entrypoint; registers gateways, watch, bulk, resources
- `src/tools/teamdynamix.domain-gateways.tools.ts` — active gateway tools
- `src/tools/teamdynamix.watch.tools.ts` — read-only watch tools
- `src/services/teamdynamix/client.factory.ts` — `UnifiedTeamDynamixClient`, write/delete gates
- `src/services/teamdynamix/render.service.ts` — markdown/JSON rendering
- `src/schemas/teamdynamix/index.ts` — Zod schemas
- `src/client/sdk-client.factory.ts` — SDK client config (fail-open validation, spec path)
- `src/config.ts` — environment configuration parsing
- `../teamdynamix-ts/src/client/sdk/build-sdk.ts` — curated SDK mutations/helpers
- `../teamdynamix-ts/src/client/sdk/request.ts` — shared `executeSdkRoute`
- `../teamdynamix-ts/src/generated/sdk-routes.ts` — generated route manifest
- `../teamdynamix-ts/src/spec/openapi.yaml` — live OpenAPI spec source
- `../teamdynamix-ts/tests/sdk.test.ts` — MSW-backed SDK tests

## Related Files

- `navigation.md` — Project intelligence index
- `../teamdynamix-ts/docs/guide/sdk-domains.md` — SDK domain reference
- `docs/development/architecture.md`, `docs/development/contributing.md` — project architecture and gates
