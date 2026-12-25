# Spec Delta

## ADDED Requirements

### Requirement: Retry draft ownership

Retry SHALL send text and attachments from one submission. Removing a restored attachment MUST exclude it from retry. Retrying an independently retained failure MUST NOT consume the next draft.

#### Scenario: Edited failure

- **WHEN** the user removes a file and edits text after a failed send was restored
- **THEN** retry sends the edited text without the removed file

#### Scenario: Separate next draft

- **WHEN** the user starts a new draft while a send is pending and that send fails
- **THEN** retry sends only the original submission and preserves the new draft even if some values match

#### Scenario: Attachment only edit

- **WHEN** only attachments change while the original send is pending
- **THEN** the new attachments stay separate from the failed submission and remain after retry
