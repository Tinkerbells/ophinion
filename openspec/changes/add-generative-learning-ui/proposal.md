# Proposal

## Why

The [in-chat lesson](../../../docs/direction.md#agent-led-learning-in-chat) needs to combine formatted explanations with different ways to respond without adding a screen or a permanent control for every skill.

## What Changes

- Let authorized tutors compose messages from checked native components and formatted text. Keep ordinary text, even plausible control markup, inert.
- Offer small built-in contracts and on-demand discovery of installed specialist widgets without loading every definition into each request.
- Stream readable content, bind controls only to committed requests, and replay stable responses with a usable fallback across clients.
- **BREAKING**: require compatible readers for the new versioned message content and explicit access to additional tool capabilities.

## Capabilities

### New Capabilities

- `learning-messages`: safe message composition, delivery, interaction and history.
- `learning-widget-catalog`: owned contracts, discovery and availability.

### Modified Capabilities

None.

## Impact

Extends the pending request in refactor-agent-led-learning. Affects plugin contributions, tutor tools, protocol, chat storage, shared Markdown and native UI. No executable markup, general-purpose app builder, grading policy, video player or separate exercise route.
