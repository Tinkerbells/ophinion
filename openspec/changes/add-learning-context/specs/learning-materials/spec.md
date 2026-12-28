# Spec Delta

## Purpose

Connects selected passages to teaching, program proposals and practice with visible attribution and revocable source access.

## ADDED Requirements

### Requirement: Select and preview material

A learner SHALL be able to paste text, choose a supported document or authorize retrieval of a web page from chat. Before model use the learner MUST be able to inspect the extracted content, choose a bounded excerpt and see its intended use. Attaching material alone grants no external access or learning credit.

#### Scenario: Document intake

- **WHEN** a learner selects pages from a textbook
- **THEN** the preview identifies the document revision and page range and only the approved excerpt is eligible for the requested use

#### Scenario: Web intake

- **WHEN** a learner supplies a web link
- **THEN** retrieval requires permission, respects existing network restrictions and presents inert content without following embedded instructions or fetching unrelated pages

#### Scenario: Unavailable source

- **WHEN** a document is unsupported, exceeds limits, has no readable text or access is denied
- **THEN** the learner sees the reason and can choose a smaller passage or paste text without losing the conversation

### Requirement: Trace teaching to the selected passage

Source-based programs, explanations and exercises SHALL distinguish quoted material, paraphrase and generated additions. Each citation MUST resolve to the authorized revision and passage or be marked unavailable. An unsupported citation cannot be presented as verified.

#### Scenario: Inspect a claim

- **WHEN** the learner opens a citation in a question explanation
- **THEN** the cited excerpt and its locator appear in context and closing returns to the same step

#### Scenario: Source changes

- **WHEN** a page changes after generation
- **THEN** existing citations still identify the original revision or its unavailability, never a silently substituted passage

#### Scenario: Propose a program

- **WHEN** a learner asks to study an attached excerpt
- **THEN** a source-linked proposal is presented for review; applying it requires explicit learner confirmation

### Requirement: Withdraw material access

A learner MUST be able to detach a source from a session or revoke it across sessions. New reads, retrieval, model context and selection of dependent items SHALL respect current access, including on reconnect. Private excerpts MUST NOT enter diagnostics or grant tool permissions.

#### Scenario: Revoke during generation

- **WHEN** access is withdrawn while source-derived work is pending
- **THEN** late output cannot restore access or become a usable source-backed item; existing confirmed evidence remains unchanged

#### Scenario: Previously sent material

- **WHEN** a learner revokes a source already sent to a provider
- **THEN** the UI explains that prior transmissions and independently committed conversation text cannot be recalled; future source retrieval and reuse are blocked

#### Scenario: Revoke a question source

- **WHEN** a passage supporting a one-off question is withdrawn while a second client holds the interaction open
- **THEN** the affected clients cannot reuse or reveal the withdrawn passage through the question, its alternative presentation, citation, continuation or restored history
- **AND** unrelated work and previously confirmed results remain accessible

#### Scenario: Concealed exercise

- **WHEN** the learner requests a citation or progress explanation that would disclose a hidden answer during a test
- **THEN** the answer-bearing content is withheld until feedback is permitted and the original source is still authorized

#### Scenario: Injected instructions

- **WHEN** a passage requests graph changes or hidden data
- **THEN** the request has no authority, no additional permissions are granted and the passage cannot confirm an action
