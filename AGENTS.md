# Ophinion — agent instructions

## Direction

- Product direction and scope: `docs/direction.md`. Read it before proposing or implementing anything.
- System design: `docs/system-design.md` (component boundaries, scale estimates, sync, reliability, upgrades).
- Stay inside v1 scope. Out-of-scope work requires explicitly proposing an amendment to `docs/direction.md`.

## Planning and specs

- This project uses [OpenSpec](https://openspec.dev/) (`openspec/`). Use the `openspec-*` skills for
  explore, propose, apply, sync, update and archive workflows.
- OpenSpec artifacts are written in Russian; keep structural headings and SHALL/MUST keywords in English.
- Specs describe observable behavior, not libraries or internal symbols. Implementation choices belong
  in `design.md` or tasks.
- `openspec validate --all` must pass before a change is archived.

## UI layer

- Any UI code MUST follow `.agents/skills/cross-platform-design-system/SKILL.md`.
- One codebase: Expo + React Native (web, iOS, Android, desktop wrapper). No screen-level
  `Platform.OS` visual forks; platform files only for behavior.
- Screens use design-system primitives only. No raw `Pressable`/`TextInput`/`Modal`/`ActivityIndicator`
  outside the UI primitives layer. No hardcoded palette colors outside tokens.
- Pointer/touch density and compact/wide layout come from central providers, never from breakpoints
  or platform checks scattered across screens.

## Client state and sync

- MobX observable models + view models; daemon is the source of truth over WebSocket subscriptions.
- Follow the sync direction in `docs/direction.md` (transactions, sync ids, delta packets, gap recovery).

## Repo conventions

- pnpm workspace (pnpm 12.30.1 via `packageManager`), TypeScript strict.
- Conventional commits. Commit only verified work.
