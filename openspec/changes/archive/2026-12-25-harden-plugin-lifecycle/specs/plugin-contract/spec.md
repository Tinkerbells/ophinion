# Spec Delta

## ADDED Requirements

### Requirement: Server activation retirement notification

Each server activation SHALL receive an independent lifetime notification that fires once on retirement before cleanup. Existing plugins that ignore it MUST retain bounded activation and cleanup behavior.

#### Scenario: Activation timeout

- **WHEN** activation exceeds its deadline while waiting for work
- **THEN** the plugin can stop waiting, late contributions remain invisible and any late cleanup runs once

#### Scenario: Replacement activation

- **WHEN** a plugin is disabled and started again or reloaded
- **THEN** retiring the old activation does not cancel its replacement

#### Scenario: Shutdown

- **WHEN** the host closes with active plugins
- **THEN** each activation receives retirement before its cleanup and unrelated cleanup failures cannot suppress it
