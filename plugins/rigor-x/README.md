# RIGOR-X ChatGPT / Codex Plugin

**Release version:** `1.0.4`

A portable hybrid Plugin package for the RIGOR-X control-plane engine.

## Components

- `plugin.json`: portable Agent Plugins manifest with OpenAI presentation metadata (version `1.0.4`).
- `.codex-plugin/plugin.json`: Codex compatibility manifest (version `1.0.4`).
- `mcp.json` and `.mcp.json`: portable and Codex MCP connection declarations for the canonical Aetherica MCP endpoint.
- `skills/`: focused workflows for structured runs, evidence research, unit-aware computation, and topic memory.
- Persistent multilingual vector memory with hybrid semantic and lexical retrieval, authenticated tenant isolation, and per-record deletion.
- `assets/`: self-contained light/dark SVG brand marks and a compact square composer icon.

## One canonical engine, multiple MCP hosts

The package connects to one OAuth-protected MCP resource:

- Aetherica: `https://x.aetherica.workers.dev/mcp`

ChatGPT, Claude, Codex, Gemini CLI and other compatible MCP clients use this canonical endpoint and the same server-side tool contracts. Host-specific setup metadata is deliberately thin: it identifies the same endpoint and supported authentication method; business logic, authorization, orchestration and capability discovery remain in the canonical X runtime.

The X Worker serves MCP over Streamable HTTP and negotiates supported protocol revisions. Its `tools/list` response is assembled from the runtime capability surface, including optional capabilities only when their backend adapter is configured. Discovery metadata has a short cache lifetime; a host may still retain its own connector configuration or cache.

The Worker authenticates users through OAuth. User identity is derived server-side from the authenticated provider subject. Vector-memory operations are routed from X through the private `XR_INTERNAL` service binding; XR is not a public MCP endpoint and does not have a second user-facing OAuth resource.

## Runtime and adapters

- **ChatGPT / Codex:** use the packaged OpenAI and Codex manifests and the canonical MCP URL.
- **Claude:** connect a remote custom MCP connector to the same canonical URL using its OAuth discovery flow. Claude directory publication remains a separate host-side listing step.
- **Gemini CLI and generic MCP clients:** use their MCP configuration/extension format to reference the same canonical URL. The Gemini extension manifest remains independently versioned as a host package.
- **Cloudflare / Node:** the platform-neutral application layer is hosted by thin platform adapters. The Cloudflare Worker is the production public runtime; the Node runtime is an alternative deployment adapter, not a second public endpoint.

The host model remains responsible for choosing when to call tools and for actions performed outside RIGOR-X. RIGOR-X provides the shared control plane, policy gates, capability contracts, evidence ledger and memory operations.

## Tool and data boundaries

RIGOR-X provides structured workflow control, evidence and action ledgers, deterministic verification, unit-aware computation, source-resolution receipts, per-user topic memory and optional private vector memory. Browser tools are exposed only when their authenticated gateway is configured.

RIGOR-X verification checks stage order, requirement coverage, evidence references, receipts and other deterministic conditions. It does not establish that submitted claims are true or that a source supports a claim.

The service stores task and stage text as hashes and lengths. It also stores source references, selected reasons and identifiers, calculation inputs/results, action receipts and topic-memory text/keywords as described at the deployed privacy page:
https://x.aetherica.workers.dev/privacy

Terms:
https://x.aetherica.workers.dev/terms

## Host refresh and publication limits

A change to the canonical X runtime or its capability definitions is delivered by the GitHub Actions production-release workflow when the relevant `main` paths change and the required checks pass. MCP-compatible hosts discover the current runtime tool list after connecting or refreshing their MCP metadata.

This does **not** automatically publish or approve a marketplace/directory listing, change a host's stored connector configuration, or force an already-open client session to discard its cache. ChatGPT and Claude app/directory presentation, reviewer acceptance and publication remain host-specific processes.

## Validation status

This package describes the shared runtime contract; it is not a claim of automatic marketplace approval or publication.

Before changing a host listing:
1. Run the repository's exact-head tests and lint checks.
2. Validate the package against the current host manifest contract.
3. Test OAuth discovery, sign-in, tool discovery and representative positive/negative workflows in that host.
4. Refresh the live MCP connection and verify the tool list and authentication path.
5. Complete the applicable host directory, identity, reviewer and publication requirements.

A live runtime release and a host marketplace listing are separate release states.
