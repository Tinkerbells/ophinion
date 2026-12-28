# Tasks

## 1. Conversation and persistence

- [x] 1.1 Replace tutor verb routing with conversation and targeted response contracts. Test mismatched peers, disabled grants, explicit answer sharing and plain chat isolation. Document the consent change.
- [x] 1.2 Persist one live request with the terminal turn and project it through history and sync. Test legacy steps, duplicate effects, abort, fork, paging, deletion and restart.
- [x] 1.3 Tie a submitted revision to a durable continuation intent. Test two-client conflicts, lost acknowledgements, stale revision, skip, revocation and crashes before and after dispatch.

## 2. Tutor and provider lifecycle

- [x] 2.1 Adapt tutor instructions, validation and projections. Test goal clarification, separate generation and apply, prerequisite proposal, blind review, side questions, remediation and no hidden keys.
- [x] 2.2 Support terminal input requests and harness settlement. With a one-slot gateway test immediate reuse, matching results, mixed calls, unsupported isolation, cancellation, budget and uncertain delivery without paid replay.
- [x] 2.3 Drive feedback from authorized submitted work. Test wrong reasoning with a correct conclusion, revision during evaluation, manual fallback and exactly one explicit confirmed attempt.

## 3. Conversation surface

- [x] 3.1 Replace permanent tutor controls and panel with the in-message question, named submission, side discussion and manual actions. Test private drafts across sessions and missing-provider first use. Update study instructions. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
- [x] 3.2 Make correction exclusive, restore focus and constrain composer height. Measure at least 120 logical pixels of transcript at 320 × 450 and 420 × 430, then verify reachable controls with the keyboard open. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.

## 4. Integrated journey

- [x] 4.1 Exercise a real daemon with controlled provider from a goal through graph review, diagnosis, help, submission, correction, restart and due review without mode buttons, commands or page changes. Repeat with revoked consent and no plugins; compare provider counts to the four-request baseline. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
