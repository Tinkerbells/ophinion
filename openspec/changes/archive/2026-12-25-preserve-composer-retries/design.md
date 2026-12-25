# Design

## Context

ShellModel.retry reads failed text and files independently. dispatchSend clears each field by equality and may restore the two fields into different drafts. AttachmentList releases removed browser URLs.

## Goals / Non-Goals

**Goals:** Preserve one coherent payload and one owner for each attachment.

**Non-Goals:** No visual redesign, new tokens or screen-level platform branches.

## Decisions

1. Track a per-session draft revision across text and attachment edits. On failure restore the entire submission only when that revision is unchanged; otherwise retain the entire failed pair separately. Empty text and an empty file list are deliberate edits.

2. For a restored failure retry the current draft. For an independent failure retry the retained pair without clearing equal values from the new revision. Bind completion to the sending controller and release browser URLs only after their last owner lets go.

3. Reuse ComposerFailureNotice, Button and AttachmentList with existing semantic spacing and density tokens. Distinguish retrying a previous message from sending an edited draft in the action label. Keep the compact and wide paths identical.

## Risks / Trade-offs

Hidden ownership → cover remove, replace, stop, session switch and repeated failure with independent revisions. Do not rely on object identity or text equality.
