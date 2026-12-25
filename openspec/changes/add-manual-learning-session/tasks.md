# Tasks

## 1. Connection and state

- [x] 1.1 Wire the client workspace entry points into Expo builds. Add explicit session-only connection and disconnect with masked input, endpoint validation and safe authentication errors. Verify no connections at startup, no credential leakage and cleanup on replacement.
- [x] 1.2 Bind the graph and plan to MobX. Test loading, failed, empty, nothing due and reordered plans, stale callbacks, refresh and initial concept creation with rejected and replayed saves.
- [x] 1.3 Implement recall, reveal, rating, submit and confirmation states. Test all three outcomes, missing references, blank input, changed eligibility, refused writes, duplicate actions and failed refresh after acceptance.

## 2. Practice destination

- [x] 2.1 Register the practice route and build connection, plan, first-concept and empty states using shared primitives. Preserve chat drafts through navigation.
- [x] 2.2 Build the recall editor, reference reveal, assessment, save feedback and confirmed progress with continue and finish actions. Verify focus transfer and accessible validation.

## 3. Integrated acceptance

- [x] 3.1 Exercise the production app against an isolated loopback daemon with no plugins or providers. Start from an empty graph, save an attempt, lose the acknowledgement, reconnect and restart. Verify a single durable attempt and the recovered recommendation.
- [ ] 3.2 Check compact and wide layouts, pointer and touch sizing, keyboard-only navigation, long text and live appearance changes. Export web, iOS and Android and record native keyboard and screen-reader results separately from browser evidence.
- [x] 3.3 Document connection and recovery limits, run the focused client, app and browser checks, validate the change strictly and run pnpm run ci.

## Verification

- Browser acceptance: 14 Practice checks and 50 Practice unit checks passed against a real loopback daemon. Shell, Reading and chat acceptance passed alongside them. The web, iOS and Android exports succeeded; native keyboard and screen-reader behavior remains unverified because no native target is available on this host.
- OMP no-tools verified with a real OMP response from `alibaba-token-plan/deepseek-v4.1-flash-1214`; no external requests run in automated tests.
- `pnpm run ci` passed formatting, linting, type checking, 110 test files / 1204 tests and OpenSpec validation.
