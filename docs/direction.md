# Ophinion — direction

> What we are building, for whom, and by which rules. This document describes direction only:
> implementation details (schemas, data structures, APIs, specific libraries) don't belong here —
> they appear in OpenSpec changes (`openspec/changes/*/design.md`).
> This is the source of truth for scope: anything that contradicts it needs an explicit revision
> of this document.
>
> Planning and specs: [OpenSpec](https://openspec.dev/) (`openspec/`).

## The essence

Ophinion is a personal learning environment built on evidence-based practices:
retrieval practice, spaced repetition, interleaving, mastery learning with prerequisites,
worked examples, and self-explanation. Not a content library, not notes, not a chat wrapper:
a trainer that takes you from a goal to retained knowledge and shows what to study next.

## Invariant: one learning loop

**goal → concept graph with prerequisites → diagnostics → session (explanation → question → feedback) →
recorded evidence → spaced repetition → frontier recalculation.**

Anything outside this loop is a candidate for a plugin or for cutting from v1.
The three entry points — material, goal description, chat — are not separate subsystems but
different ways to create or extend the same loop.

## For whom and why (v1 scenarios)

1. Preparing for a frontend developer interview: quickly refresh the fundamentals and close gaps;
   diagnostics cut out what you already know; questions draw on real interviews,
   not only LLM generation.
2. Preparing for a backend interview from scratch: strict prerequisites, presented "as it is asked".
3. Humanities (philosophy, economics, literary history): input is a textbook,
   long explanations and free-form answers, many interdisciplinary links.
4. Marketing, business, and similar: free chat as the primary input from which
   concepts and questions are born.

## Learning principles the product must embody

- **Retrieval practice:** a node is closed by reproducing it, not by rereading.
- **Spacing:** the repetition interval depends on the outcome of an attempt, not on the calendar.
- **Interleaving:** the daily queue mixes topics.
- **Mastery + prerequisites:** a node opens after its ancestors are mastered; diagnostics remove
  what is already known.
- **Worked example → fading:** a novice first sees a worked example, then keeps a scaffold, then is asked
  to do it alone.
- **Step-based feedback and self-explanation:** a reasoning step is graded, "why" is asked separately.
- **Honesty about effects:** the product promises retention and targeting, not "2σ magic".

Poorly understood material does not get a longer interval: it goes into re-explanation and
prerequisite checks.

## Agent-led learning in chat

With tutoring enabled, the learner describes a goal or asks a question. The tutor decides when
it needs clarification, a diagnostic, an explanation or another attempt. It reads eligible work
and proposes a path through the graph using granted tools. The learner reviews consequential
changes in the conversation: agreeing to generate a program does not apply it. The core validates
prerequisites, owns scheduling and records only confirmed ratings.

A session puts one question in front of the learner. When there is a useful choice, suggest a
next task and a small number of alternatives with reasons, rather than a curriculum browser.
For new material, work an example, remove support gradually and vary the problem. For a due
review, ask before explaining. In practice, show the reasoning even after a correct choice;
check the justification separately when it matters. In a test, show answered and unanswered
counts and withhold solutions and verdicts until submission. Daily effort, demonstrated mastery
and any forecast are different measures. See the [Math Academy walkthrough](math-academy.md).

The tutor can compose explanations, math, code, diagrams and interactive questions in a message.
The learner can change a choice before submission, ask a side question and return to the same
work. Submission continues the lesson without a separate grading command. A one-off exercise
can be solved unseen; admitting it to the reusable question bank is a separate decision.

## Plugin-first

The app is clay: a small core plus one plugin contract. First-party and third-party
features use the same interface; first-party differs only in distribution and signing.
There is no separate "extensions" category for in-house features.

- **The core owns the loop invariant:** evidence journal, mastery state, repetition queue,
  daily plan, the graph and its integrity, secrets and LLM access, storage, transport, plugin host.
- **A plugin proposes, the core records.** A plugin does not rewrite history or silently replace
  the scheduler.
- **With all plugins disabled and no model configured, the app remains a working trainer.**
  A learner can create a first concept in chat, check prior knowledge, recall, reveal a reference,
  assess the answer, confirm progress and return for scheduled reviews.
- **Three plugin environments:** shared part (contract), server side (daemon), client side (native
  React Native components in each connected client). Plugins register real components; no
  per-plugin build of the app is needed. A tutor can select and combine those components as data.
  Generated material never installs a plugin, defines a trusted action or inherits plugin privileges.
- **Trust model:** plugins are trusted, not sandboxed. Installing or updating one that requires new
  capabilities happens only after explicit consent. This is a deliberate price for rich UI and
  a native stack.
- **Heavy and sensitive things are core services behind an explicit capability:** LLM gateway with
  budgets, document extraction, vector search. Model tool calling, core and plugin tools exposed
  over an internal MCP endpoint, and harness-native tools run under explicit user consent and
  declared permission policies; tool access is never enabled silently.
- **A plugin extends the loop, it is not a separate product:** chat that does not turn into a concept
  or a question dilutes the product.

## UI direction

One codebase in React Native + Expo: web, iOS, Android, and a desktop wrapper around the web build.
The UI layer follows the
[`cross-platform-design-system`](../.agents/skills/cross-platform-design-system/SKILL.md) skill:

- tokens and themes → semantic primitives → layout/density → platform behavior;
- screens assemble layouts from primitives and do not style raw buttons, inputs, modals, or pills;
- density (touch/pointer) and adaptivity (compact/wide) live in providers, not in screens;
- appearance is not forked per platform; only behavior differs (platform files);
- the design system is part of the core, not a plugin; plugins draw through the same primitives;
- drift from the system is caught by a lint, contrast by tests.

Rule of thumb: a good interface is part of the product, so UI primitives belong to the core,
while product screens and panels may come from plugins.

### Application shell

The primary frame is a familiar AI workspace: a collapsible leading sidebar with new session,
search, session history and navigation; a central chat workspace for study and diagnostics;
and an optional trailing
context pane on wide viewports. Compact viewports show one active pane, with the sidebar and
context pane presented as overlays.

The shell is core, not a plugin; product screens and plugin panels fill its regions through the
public slot contract. Model and reasoning selection belongs to the session composer or top bar and
binds to the active session rather than a global default. Graph and Settings are optional supporting
surfaces. Practice and placement are actions in chat, not separate destinations.

Keep the question, response and feedback in the transcript. Use one composer for free text.
Make its destination clear at submission without a permanent Answer/Ask switch, tutor toolbar
or separate task panel. Keep both drafts when asking for help. Keep one primary action visible
at a time, including on short screens. Manual actions and slash shortcuts remain available in
chat without model calls. Only explicit confirmation of a rating records evidence. Reading,
asking, revealing a reference, skipping and model suggestions never grant credit.

## Client and synchronization

- Client state is **MobX**: observable models, computed values, view models for screens
  (reference — [mobx-view-model](https://github.com/js2me/mobx-view-model)).
- Transport is **WebSocket**. The daemon is the source of truth; the client subscribes to the slices
  of state it needs and receives changes as a stream instead of polling.
- The sync direction follows the ideas of the Linear Sync Engine
  ([analysis](https://github.com/wzhudev/reverse-linear-sync-engine)): observable models, client
  transactions with a monotonic sync id, delta packets from the server, gap recovery, optimistic
  changes with rollback.
- Plugin client code uses the same state and subscription layer, not its own transport.
- Readiness for offline mode is built into the sync model, but offline sync itself is out of v1.

## v1 scope

- Single user, local daemon, thin cross-platform clients.
- AI access: a core LLM gateway with user-configured providers (model APIs, local inference and
  CLI agent harnesses), budgets, routing and durable tasks. Models can call tools through the
  gateway — built-in web search and page reading, core and plugin tools exposed over an internal
  MCP endpoint, user-configured MCP tools (for example browser automation) and harness-native
  tools — under explicit user-chosen permission policies and core workspaces; tools are never
  enabled without explicit consent.
- Goals, materials (textbooks, documents, web pages), chat → concept graph with prerequisites;
  manual graph editing.
- Diagnostics (placement) and mastery states distinguishable from "just looked at it".
- Agent-led sessions and manual study in chat: recall, explanation, code reading without
  execution, choice and structured responses, guided practice and deferred-feedback tests.
- Native learning widgets from a bounded catalog, with specialized widgets available on demand.
- **Scope amendment: optional interactive demonstrations.** A learner may open a generated
  illustration in isolation, with a readable alternative wherever isolation is unavailable.
  Illustrations cannot run learner submissions, assess answers or modify learning state.
- Spaced repetition, re-explanation for poorly understood material, daily plan.
- Application shell: collapsible sidebar with navigation, search and session history; central
  session workspace with transcript, bottom composer and per-session model selection; optional
  trailing context pane on wide viewports; compact viewports use overlays.
- First-party plugins on the shared contract: program generation, material sources, exercise types,
  session modes, statistics, chat.
- Change planning via OpenSpec: proposal → spec → tasks → implementation → archive.

## Out of v1

- Running learner or exercise code, general-purpose runners, an editor or console inside the app.
  The only generated-code exception is an isolated illustrative demonstration, never code in
  ordinary messages or assessed work. Model tool use is limited to granted web, MCP,
  core/plugin and harness tools under explicit permission policies.
- Built-in browser automation broker/host and `browser_*` tools; browser use is available only
  through a user-configured MCP server or harness-native tooling, and a built-in browser broker is
  deferred to a later change.
- Marketplace, registry, signing of third parties.
- Multi-user, sharing, social features.
- Offline sync (protocol direction only).
- Personalization beyond the chosen interval model.
- Books and immersive reading, video and YouTube.
- Partners and IM, relay, E2EE, QR pairing, push notifications.
- Plugin sandboxing: the model is trusted plugins with explicit consent.

## How we make decisions

- This document is the source of truth for direction and scope.
- Changes are planned in OpenSpec (`openspec/`); a spec describes observable behavior
  without implementation details, technical decisions live in the change's `design.md`.
- Any UI work must follow the `cross-platform-design-system` skill.
- Going beyond v1 is possible only through an explicit revision of this document.

## References

- [OpenSpec](https://openspec.dev/) — planning and living specs.
- [System design](system-design.md) — requirements, component boundaries, estimates, reliability, upgrades.
- [cross-platform-design-system](../.agents/skills/cross-platform-design-system/SKILL.md) — UI layer rules.
- [MobX](https://mobx.js.org/) — client state.
- [mobx-view-model](https://github.com/js2me/mobx-view-model) — view models for React + MobX.
- [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine) — Linear sync analysis.
- Paseo — reference for plugin-first architecture and cross-platform UI (Apache-2.0).
