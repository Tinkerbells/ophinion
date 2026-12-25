# Spec Delta

## ADDED Requirements

### Requirement: Neutral interface hierarchy

The default light and dark appearances SHALL use neutral canvas, text, navigation, selection and primary action colors with reversed lightness between modes. Color MAY identify a group or status but MUST NOT be its only identifier. Navigation and toolbar text MUST be smaller than normal conversation prose at default text size.

#### Scenario: Switch appearance while choosing a model

- **WHEN** the learner switches from light to dark with a draft and an open selection surface
- **THEN** the canvas, sidebar, controls and open surface change together without losing the draft, current choice or focus
- **AND** switching to paper restores a warm reading surface rather than a neutral default

#### Scenario: Compare a conversation with settings

- **WHEN** the learner moves from a conversation to reading or model settings
- **THEN** equivalent actions retain the same shape, label hierarchy and focus treatment
- **AND** the conversation title uses interface typography rather than a large page heading

### Requirement: Distinct control feedback

Interactive controls SHALL distinguish rest, hover where supported, press, keyboard focus, selection and disabled states without shifting adjacent content. Disabled actions MUST retain their original hue at reduced emphasis.

#### Scenario: Hover and focus next to a selection

- **WHEN** a pointer hovers an unselected navigation row while another is selected and keyboard focus moves through the list
- **THEN** the current selection remains distinguishable from hover, focus is visible independently and row positions do not change
