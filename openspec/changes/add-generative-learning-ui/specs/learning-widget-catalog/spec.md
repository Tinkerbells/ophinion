# Spec Delta

## Purpose

Makes specialized instructional components discoverable when needed without giving a model general access to the application.

## ADDED Requirements

### Requirement: Discover only usable teaching components

A tutor SHALL receive a small basic vocabulary and be able to search and inspect specialist capabilities on demand. Discovery and use MUST respect current permissions, availability, compatibility and teaching phase. Discovery alone cannot grant access or launch a demonstration.

#### Scenario: Request a trace

- **WHEN** the tutor needs to illustrate a sequence of callbacks
- **THEN** it can find a matching permitted component and request just that component's input contract, events and example without sending unrelated definitions or learner history

#### Scenario: Permission changed

- **WHEN** a component is disabled or access is revoked between lookup and use
- **THEN** the attempted interaction is refused safely and the learner can continue in the same conversation

### Requirement: Stable ownership and lifecycle

Installed contributions SHALL identify an owner, compatible revision, bounded inputs, permitted events and readable alternative. A contribution MUST NOT replace another owner's component, claim privileged actions or reinterpret historical answers after an update.

#### Scenario: Conflicting registration

- **WHEN** another contribution requests an already owned identity or a reserved confirmation action
- **THEN** registration fails without affecting the existing component or granting additional capabilities

#### Scenario: Reopen after removal

- **WHEN** the original contribution is absent or incompatible on reopening submitted work
- **THEN** authorized historical content and confirmed results remain readable without executing a new version or granting fresh access
