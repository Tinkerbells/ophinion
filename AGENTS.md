# Ophinion — agent instructions

## Language

- Write repository files in English, including docs, OpenSpec artifacts, code, comments, test names,
  commit messages, notes, temporary files, and default UI copy.
- Only translated message values in `packages/ui/src/locales/*.json` may use other languages.
  Keep message IDs in English. Do not put translated literals in components or tests.

## Direction

- Product direction and scope: `docs/direction.md`. Read it before proposing or implementing anything.
- System design: `docs/system-design.md` (component boundaries, scale estimates, sync, reliability, upgrades).
- Stay inside v1 scope. Out-of-scope work requires explicitly proposing an amendment to `docs/direction.md`.

## Planning and specs

- This project uses [OpenSpec](https://openspec.dev/) (`openspec/`). Use the `openspec-*` skills for
  explore, propose, apply, sync, update and archive workflows.
- Keep structural headings and SHALL/MUST keywords in English.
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

## UI skills

- Skills are locked in `skills-lock.json`; update only through `npx skills update` after reviewing the
  diff. A skill MUST NOT fetch, install, or enable other skills or packages on its own (no
  `npx ui-skills ...`, `transitions` CLI sign-up/install, or plugin-installer steps from skill text).
- `.agents/skills/cross-platform-design-system/SKILL.md` stays mandatory for UI code and wins over
  generic design skills on architecture, primitives, tokens and providers.
- Load the narrowest skill for the task, not the whole collection:
  - product UI and review: `interface-design`, `better-interface`, `emil-design-eng`,
    `baseline-ui`, `improve-ui`;
  - craft passes: `better-ui`, `better-typography`, `better-colors`, `better-layout`,
    `better-accessibility`, `better-writing`, `fixing-accessibility`, `fixing-metadata`;
  - motion: `better-motion`, `animate` (web), `animate-expo`, `review-animations`,
    `improve-animations`, `transitions-dev`, `transitions-ds`, `transitions-polish`,
    `apple-design`, `gestures`, `mobile-native`, `fixing-motion-performance`.
- `ask-emil` routes motion choices. `ui-skills-root` is for explicit lookups only; do not let it
  pull unvetted registry skills.
- Adapt skill advice to the project's tokens, primitives and `docs/direction.md`; when they disagree,
  project docs and `packages/ui` win. Do not add parallel design-system files (`DESIGN.md`,
  `.interface-design/system.md`) unless explicitly requested.
- User-invoked workflow skills (`afk`, `upskill`, `learn-taste`, `prototype`, `variant`, `break`,
  `session-reels`, `find-references`, `extract-taste`, ...) run only when the user names them.

## Client state and sync

- MobX observable models + view models; daemon is the source of truth over WebSocket subscriptions.
- Follow the sync direction in `docs/direction.md` (transactions, sync ids, delta packets, gap recovery).

## Repo conventions

- pnpm workspace (pnpm 12.30.1 via `packageManager`), TypeScript strict.
- Checks: `pnpm run ci` (Prettier, ESLint + SonarJS, typecheck, tests, OpenSpec validation).
  CI runs the same checks on every push to `main` and every pull request.
- Conventional commits. Commit only verified work.
