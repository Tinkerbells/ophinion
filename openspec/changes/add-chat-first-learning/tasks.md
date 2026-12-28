# Tasks

## 1. Direction and compatibility

- [x] 1.1 Amend docs/direction.md and docs/system-design.md: make chat the primary trainer, retain optional Graph and Settings and explain manual access. Check that the plugin-free and no-model paths remain explicit.
- [x] 1.2 Reconcile the manual-learning, shell, persistence and streaming baseline requirements before sync. Verify that empty sessions, first saved steps, model-only send guards and stopped partials have unambiguous acceptance cases.
- [x] 1.3 Define versioned study operations, step projections, optional session model and bounded transcript variants. Test strict validation, old text-only history and incompatible client refusals.

## 2. Session persistence

- [x] 2.1 Migrate chat storage with backups and minimum-reader handling. Test nullable session selection, required model turns, first-card title and stable sequence ordering on upgrade.
- [x] 2.2 Implement start, resume, assistance, submitted answer revisions, skip and assessment transitions with serialized active claims. Test races, locked new concepts, due-only filtering before limiting and skip exhaustion.
- [x] 2.3 Implement paged entries and active-step recovery with sync updates. Test gap recovery, reload beyond the latest page and ordering relative to simultaneous chat completion.
- [x] 2.4 Keep drafts private, filter model history and freeze forked entries at the cutoff. Test forks before completion, deletion without evidence loss and restoration with a missing model.

## 3. Durable confirmation

- [x] 3.1 Bind confirmed attempts to a stable step and revision under the learning writer. Test two-client conflicting ratings, removed and recreated concepts, blank recall and optional diagnostic text.
- [x] 3.2 Carry confirmation receipts through journal replay, snapshots, compaction and backup. Test retry after eviction, original sync position and old records without step metadata.
- [x] 3.3 Reconcile unresolved chat links before subscription. Inject crashes before and after append, publication failure and missing acknowledgements; verify one result and no blind client retry.

## 4. Workspace cutover

- [x] 4.1 Connect MobX step state to the shared connection and session subscriptions. Test stale epochs, uncertain confirmation, refusal preserving edits, and delayed graph or plan refresh.
- [x] 4.2 Add home Continue, first concept, blocked, nothing-due and unavailable states plus direct actions after /program apply. Test with models and plugins disabled and a local-only program result. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
- [x] 4.3 Route /learn, /next, /review and /placement before model checks. Test home, local, saved, unavailable provider, unknown slash text and unchanged /program handling. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
- [x] 4.4 Build typed recall and diagnostic entries, topic selection, Reveal, Skip, rating, Continue and Finish. Test missing references, diagnostic mastery and relearning without premature credit. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
- [x] 4.5 Use one composer for Answer and Ask. Test distinct drafts, revised answers, attachments, IME, Stop and focus restoration during resize. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.
- [x] 4.6 After parity remove standalone screens and sidebar entries; redirect both legacy links and update user guidance. Test Graph handoff, desktop single handshake and explicit web/native connection. Verify compact and wide layouts, pointer and touch sizing, keyboard flow and accessible names.

## 5. Integration boundary

- [x] 5.1 Exercise a fresh manual session across restart and two clients with a real daemon; verify one journal outcome and a restored next action. Run the paired release journey in add-ai-tutor before shipping.
