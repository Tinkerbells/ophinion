# Spec Delta

## ADDED Requirements

### Requirement: Chat-first navigation

Home SHALL offer the most recent unfinished step or the next eligible action with its reason. Practice and Placement MUST NOT appear as standalone destinations. Graph and Settings remain optional. Learning actions MUST remain accessible with keyboard, screen reader, touch and pointer.

#### Scenario: Legacy links

- **WHEN** a learner follows /practice or /placement
- **THEN** the equivalent study or diagnostic entry opens inside chat without losing a draft or recording evidence

#### Scenario: Open home

- **WHEN** a learner opens home with unfinished work
- **THEN** Continue identifies its session and concept without creating a turn or changing the plan

#### Scenario: Compact keyboard

- **WHEN** a learner switches intent on a narrow phone with the keyboard open
- **THEN** the prompt, intent, assessment and primary action stay reachable without horizontal page scrolling; focus returns after a picker closes

## MODIFIED Requirements

### Requirement: Per-session model and reasoning selection

The session workspace SHALL display the active model and reasoning level and allow choosing among
configured options. A selection MUST apply only to the active session, MUST NOT change defaults or
other sessions, and MUST block sending to a model with an explicit reason when no usable model is configured.

#### Scenario: Change a model in one session

- **GIVEN** sessions A and B use the same model
- **WHEN** the user chooses another model and reasoning level in session A
- **THEN** session A shows and uses the new selection and session B keeps its previous selection

#### Scenario: No configured model

- **GIVEN** no model is available for the session
- **WHEN** the user opens the model selector or tries to send a model message
- **THEN** the interface explains what is missing and offers a route to configuration without
  dispatching a message

#### Scenario: Unavailable model

- **GIVEN** the selected model is disabled or its provider is unreachable
- **WHEN** the user inspects the selector
- **THEN** the model is identified as unavailable with a safe reason and another configured model
  can be selected

#### Scenario: Model-free composer

- **WHEN** a learner submits a manual answer without a configured model
- **THEN** the answer reaches the active step without a model prompt or a configuration detour
