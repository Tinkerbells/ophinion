# Ophinion

Personal learning environment built on evidence-based learning practices, with a plugin-first core and a cross-platform UI.

- Direction and scope: [`docs/direction.md`](docs/direction.md)
- System design (requirements, components, scale, reliability): [`docs/system-design.md`](docs/system-design.md)
- Planning and specs: [OpenSpec](https://openspec.dev/) in [`openspec/`](openspec/)
- Agent instructions: [`AGENTS.md`](AGENTS.md)
- UI rules: [`.agents/skills/cross-platform-design-system/SKILL.md`](.agents/skills/cross-platform-design-system/SKILL.md)

## Workspace

```text
apps/
  app/                Expo + React Native client (web, iOS, Android, desktop wrapper)
packages/
  protocol/           shared wire protocol for daemon, clients, plugins
  client/             MobX models, view models, WebSocket sync layer
  daemon/             local daemon: learning loop core, plugin host, LLM gateway, storage
  plugin-sdk/         plugin contract and client/server APIs
  plugin-host/        plugin installation, lifecycle, runtime
  ui/                 design system: tokens, themes, semantic primitives, layout/density
```

## Development

Requirements: Node.js >= 22.20, pnpm 12.30.1 (via `packageManager`).

```sh
pnpm install
openspec list
```

OpenSpec workflows are installed as skills in `.agents/skills/openspec-*` (linked into `.claude/skills/`).
