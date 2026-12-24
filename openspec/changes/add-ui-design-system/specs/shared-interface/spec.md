# Spec Delta

## Purpose

Give learners consistent controls, readable text and predictable navigation when changing device, input method or appearance.

## ADDED Requirements

### Requirement: Live appearance changes

The interface SHALL support light, dark, system and supplied custom appearances. It MUST update all visible surfaces together without losing text, selection, focus or the current task. An invalid custom appearance MUST leave the last valid appearance active and return a reason.

#### Scenario: Change appearance during editing

- **WHEN** a learner changes appearance with an editor open
- **THEN** the underlying page, editor, icons, caret and feedback use the new appearance and the draft and selection remain intact

#### Scenario: Follow system appearance only by choice

- **WHEN** the system changes from light to dark
- **THEN** a surface following the system becomes dark while an explicit appearance remains unchanged

#### Scenario: Reject an incomplete appearance

- **WHEN** a supplied appearance lacks a required color or has an invalid value
- **THEN** the author receives a reason and the displayed appearance does not partially change

### Requirement: Readable content and identifiable states

Active text SHALL meet at least 4.5:1 contrast against its actual background. Essential control boundaries, state markers and focus indicators SHALL meet at least 3:1 against adjacent colors. Feedback MUST convey its meaning without relying on color alone.

#### Scenario: Read feedback in any accepted appearance

- **WHEN** a learner encounters an unconfirmed change, a rejection or stale content
- **THEN** the state has distinct readable text, with a safe reason for rejection, and no state is represented only by a colored mark

#### Scenario: Reject a low-contrast appearance

- **WHEN** the supplied appearance makes the primary action label or keyboard focus marker fall below its required contrast
- **THEN** the change is refused and identifies the failing color pair

### Requirement: Layout and input density

List-and-detail views SHALL show one pane below 600 logical units of available width and both panes at 600 or above. Compact or touch-primary environments MUST provide non-overlapping targets of at least 44 by 44 logical units. Wide fine-pointer environments SHALL use aligned 32-unit default controls and 28-unit small controls at normal text size.

#### Scenario: Resize across the boundary

- **WHEN** a user editing a detail resizes from 600 to 599 units and back
- **THEN** compact mode keeps the selected detail with a way back to its list, and wide mode restores both panes without resetting the edit

#### Scenario: Wide tablet and narrow desktop

- **WHEN** the same task runs on a wide touch-primary tablet and in a narrow desktop window
- **THEN** both offer full touch targets, but only the tablet shows both panes

#### Scenario: Enlarged text

- **WHEN** text is doubled at a width of 320 logical units
- **THEN** labels, errors and actions remain readable and reachable without clipping or horizontal page scrolling

### Requirement: Predictable actions and inputs

Interactive controls SHALL expose their name, role and state to assistive technology. Keyboard users MUST see focus and be able to activate controls, change selections and correct invalid input. Busy and disabled actions MUST prevent repeat submission without moving neighboring controls.

#### Scenario: Perform an action once

- **WHEN** a user presses an action again while it is busy or disabled
- **THEN** no additional action is dispatched and the control retains its label space and accessible name

#### Scenario: Correct a field

- **WHEN** a user submits a blank reading sample
- **THEN** the field keeps its label and draft, identifies the error visually and to assistive technology, and accepts a correction before applying

#### Scenario: Choose with a keyboard

- **WHEN** a keyboard user moves through appearance choices and selects one
- **THEN** the focus indicator remains visible and the chosen option is identified both visually and to assistive technology

### Requirement: Adaptive focused tasks

A focused task SHALL appear as a bottom sheet in compact mode and a centered dialog in wide mode, with the same content and actions. Only the top layer SHALL receive interaction. Dismissal MUST restore focus to the opener if present or a logical fallback otherwise.

#### Scenario: Dismiss a nested task

- **WHEN** the user opens a confirmation over an editor and cancels with Escape, system Back or the visible cancel action where supported
- **THEN** only the confirmation closes, focus returns to its trigger, and the editor draft is unchanged

#### Scenario: Navigate a modal task

- **WHEN** the task opens and the user tabs or navigates with assistive technology
- **THEN** focus enters the named task and cannot move to the underlying surface until dismissal

#### Scenario: Edit with the keyboard visible

- **WHEN** the on-screen keyboard opens or the device rotates while editing
- **THEN** the focused input and actions stay reachable above system obstructions, with scrolling if needed, and the draft survives the layout change

### Requirement: Local reading preferences

The reference screen SHALL let a user preview appearance, text size and sample text and apply or discard edits for the current app session. It MUST work without network access, a daemon or enabled plugins and MUST NOT present local edits as recorded learning data.

#### Scenario: Apply and reopen

- **WHEN** the user applies valid edits and reopens the editor in the same session
- **THEN** the reading preview and editor show the applied values

#### Scenario: Cancel a preview

- **WHEN** a user previews another theme and changes the sample, then confirms discarding those edits
- **THEN** the previous appearance, text size and sample return together and no change is submitted
