# Proposal

## Why

Retry can pair edited text with an attachment removed after failure. The removed file may no longer be readable.

See [Direction: Application shell](../../../docs/direction.md).

## What Changes

- Retry the visible draft when a failed send was restored for editing.
- Keep a separate failed submission intact when a new draft already exists.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workspace-shell`: Consistent retry payloads and independent draft ownership.

## Impact

Coordinate with redesign-chat-workspace. Affects shell state, attachment ownership and tests. Excludes uploads, persistent drafts and a new transport.
