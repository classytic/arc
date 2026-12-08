You are reviewing a proposed release plan for @classytic/arc-ai, a TypeScript agent library built on the Vercel AI SDK v7. Review it independently: verify every claim against the source, and say where the plan is wrong, risky, incomplete, or over-built. Do not edit any file and do not run any git command that changes state.

## Where things are

- arc-ai (the package under review): D:\projects\classytic\arc-ai. Read CLAUDE.md first; it has the repo rules.
- AI SDK source, current: E:\repos\ai\ai (packages/ai, packages/harness, packages/harness-claude-code, packages/mcp, packages/provider-utils). arc-ai's installed versions are in arc-ai/node_modules: ai 7.1.x, @ai-sdk/mcp 2.0.110, @ai-sdk/harness 1.0.202, @ai-sdk/harness-claude-code 1.0.206, @ai-sdk/provider-utils 5.0.88.
- MCP SDK source: E:\Work\learning-resources\typescript-sdk
- Sibling packages arc-ai builds on: @classytic/arc (D:\projects\classytic\arc, Fastify framework), @classytic/primitives (D:\projects\ecom\commerce\packages\primitives), @classytic/repo-core (D:\projects\packages\repo-core).
- To run arc-ai's tests, use the uppercase drive path D:\projects\classytic\arc-ai. A lowercase d: makes vitest fail every file.

## Context

- arc-ai 1.0.0 is published. The next release is 1.1.0, unreleased, and its working tree is uncommitted. changelog/v1.md has the 1.1.0 entry.
- 1.x follows semver: breaking changes wait for 2.0, except on surfaces the changelog marks experimental.
- Library rules: build on the SDK and never duplicate it; one name per concept; no back-compat shims; zero runtime dependencies; every wire edge is parsed; repo-core is the store contract; primitives owns identity (OperationContext).
- The maintainer will not publish 1.1 until the items below are done.

## The proposed plan

Priority order: security, then correctness, then less code, then new capability.

1. **MCP OAuth on Node uses a DNS-pinned fetch by default.**
   - Claim: since @ai-sdk/mcp 2.0.95, OAuth discovery against an untrusted authorization or token URL needs a guarded, DNS-pinned fetch, and provider-utils 5.0.80 made DNS-rebinding protection opt-in.
   - arc-ai's src/mcp/oauth.ts forwards `opts.fetch` only when the caller passes one.
   - Proposal: default to the SDK's guarded fetch when available, and also use it for attachment and web-fetch downloads.
   - Verify: the exact export name and package (it is NOT confirmed that a package `@ai-sdk/guarded-fetch` exists on npm), whether it runs on edge runtimes, and what fails today without it.
2. **Harness correctness: two tests, fix only if they fail.**
   - a. A resumed Claude Code session may report cumulative session usage as if it were the turn's usage, so src/session/chat-stream/usage.ts would double-count.
   - b. Stopping a harness turn that received a steered message (`experimental_steerTurn`), then sending again, may fail to resume.
   - Plan: scripted-harness tests in tests/fixtures/scripted-harness.ts style, plus one recorded-replay fixture each.
3. **Use native SDK features and delete arc-ai's copies:**
   - a. `result.stoppedBy === 'approval'` replaces content-part detection in src/spawn/approval-parts.ts, src/rooms/room.ts (around line 204) and src/integrations/chat-sdk/approval-cards.ts (around line 40). The part lists stay for rendering approval cards.
   - b. Steering with `{ interrupt: true }` for arc-ai's `priority: "now"` messages (src/messaging/steering.ts, around line 116).
   - c. `createMCPTools(definitions)` from @ai-sdk/mcp replaces the hand-built `stubTool` in src/mcp/connection.ts (around line 444). This also gives `isError` → `error-text` mapping before the first live call.
   - d. `LocalProcessSandbox` and `InMemorySandbox` honour `SandboxRunOptions.maxOutputLength` and return `stdoutLength`/`stderrLength`; the contract suite in src/testing/sandbox-contract.ts checks it.
   - e. Mid-stream retry moves to the SDK's `streamRetries` (backoff plus retry headers). src/error/retry.ts shrinks to whole-call retry only; src/models/fallback.ts stays, because the SDK has no model fallback.
   - f. `harnessChatAgent` exposes Claude Code's `autoMode` option.
4. **One identity shape.**
   - Today the actor is spelled five ways: `userId` and `senderId` (createChatStream), `actorId` (session permissions), `actor` and `tenant` (signals), `principal` (tasks, serveAsMcp), `requestedBy` (approvals).
   - Proposal: every entry point accepts `context: OperationContext` from @classytic/primitives/context (`actorId`, `organizationId`, …).
   - Open question: keep the old fields as deprecated aliases (the repo rules forbid shims), or make it a 2.0 change?
   - Also: serveAsMcp has no first-class tenant (jobs are keyed by principal only).
5. **Context controls.**
   - a. One switch, `createAgent({ contextManagement })`, that installs in-call compaction inside the existing prepareStep and caching chain, composing with a user's own `prepareStep` instead of being silently replaced (src/coding/coding-agent.ts does the latter today).
   - b. In-call prune clears old tool-result bodies with a placeholder and keeps the calls (today it deletes them via `pruneMessages(toolCalls: 'all')`, in src/context/with-context-compaction.ts around line 148). The provider strategy passes through Anthropic's other context-management options.
   - c. A `/context`-style breakdown on ContextStatus (instructions, tools, memory, messages).
   - d. Optional model-facing tools: `context_status`, and `compact_conversation({ instructions })`, which takes effect after the turn ends.
6. **Release gate before publish.** Run `npm run prepublishOnly` end to end, then the live e2e suite (tests/e2e) on OpenAI, Anthropic and Google.

Deferred on purpose; check that the reasoning holds:

- "A queued message shows as delivered before the model read it." The SDK steer call confirms acceptance only, with no later delivery signal, so this needs an upstream change.
- Converting 14 Error classes to `arcError` codes is breaking, so it goes in 2.0.
- Sandbox-edge credential injection, a shared multi-agent work queue, and "agent acting for person" identity are bigger features to plan separately.
- Hygiene: a GLOSSARY.md, enforced module boundaries, merging overlapping folders, test tidying, and splitting the 59 KB docs/05-tools.mdx.

## What to deliver

1. For each item 1–6:
   - **Verdict:** do as proposed / change it / drop it / defer it, with reasons.
   - **Verification:** confirm or refute each factual claim, with file:line evidence from the AI SDK source and the installed package (does the API exist in the installed version, is it stable or experimental, exact signature).
   - **Design:** the minimal API shape you would ship, named consistently with arc-ai's existing names, and whether it is breaking under semver.
   - **Risks and tests:** what can go wrong, and what tests prove it works.
2. Problems the plan misses: correctness or security issues you find in arc-ai's 1.1 working tree while verifying. Concentrate on src/session/chat-stream, src/session/compaction.ts, src/integrations/arc-tools.ts, src/mcp, src/approval/protected-paths.ts.
3. Whether the priority order is right, and anything that should block the release.
4. Anything in the plan that is over-engineered, or that duplicates the AI SDK.

Keep it concise, ranked by severity, with evidence for every claim. Say when you could not verify something rather than guessing.
