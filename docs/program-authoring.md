# Program authoring

A program document is a UTF-8 JSON file that declares a self-contained concept graph: concept
identifiers, titles, optional descriptions and topics, and prerequisite references inside the same
document. Programs describe graph definitions only; learning evidence and plan state are not
authorable.

## Document schema

The root object has exactly these fields:

| Field           | Type   | Required | Rules                                                                                   |
| --------------- | ------ | -------- | --------------------------------------------------------------------------------------- |
| `schemaVersion` | number | yes      | Must be `1`. Other versions are rejected.                                               |
| `program`       | string | yes      | Provenance identifier matching `^[a-z][a-z0-9-]{0,63}$`. It is not part of concept ids. |
| `concepts`      | array  | yes      | At most `512` concept objects. An empty array is valid.                                 |

Each concept object has exactly these fields:

| Field           | Type   | Required | Rules                                                                                                                                          |
| --------------- | ------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`            | string | yes      | Nonblank, at most `128` characters, no control characters. Unique within the document. This is the same identity used by manual graph editing. |
| `title`         | string | yes      | Nonblank, at most `256` characters.                                                                                                            |
| `description`   | string | no       | At most `4096` characters.                                                                                                                     |
| `topic`         | string | no       | Nonblank, at most `64` characters. Omitted topic defaults to `general`.                                                                        |
| `prerequisites` | array  | no       | Up to `128` identifiers of concepts in this document. Omitted defaults to `[]`. Entries must be unique.                                        |

## Document bounds

- At most `512` concepts per document.
- At most `512 KiB` (`524288` UTF-8 bytes) per serialized document. Oversize documents are rejected
  before any state is read or changed.
- Unknown fields at the root or on any concept are rejected instead of ignored.

## Prerequisites

- Every prerequisite reference MUST resolve to a concept `id` in the same document. External or
  stale graph references are invalid.
- A concept cannot list itself as a prerequisite.
- Prerequisite references cannot form a cycle, including a direct two-concept cycle or a longer
  chain.
- Fresh documents declare prerequisites for each concept that needs them. Applying a listed concept
  replaces its prerequisite list with the document's list; unlisted graph concepts keep their
  prerequisites.

## Evidence exclusions

Program documents never author attempts, mastery, review schedules or plan state. Fields such as
`attempts`, `attempt`, `attemptCount`, `attemptId`, `lastAttemptAt`, `lastOutcome`, `mastery`,
`masterySource`, `stage`, `intervalDays`, `dueAt`, `needsReexplanation`, `diagnosticMastered`,
`lastDiagnosticOutcome`, `evidence`, `schedule`, `schedules`, `reviewSchedule`, `nextReviewAt`,
`reviewedAt`, `plan`, `plans`, `planItem` and `planItems` are rejected with the
`program.evidence_not_allowed` diagnostic anywhere in the document.

## Validation diagnostics

Validation returns stable diagnostic codes with document locations. Locations use dot and bracket
paths such as `concepts[2].title` or `concepts[2].prerequisites[0]`; document-level failures use
`$`. Example codes: `program.missing_field`, `program.blank_field`, `program.invalid_type`,
`program.field_too_long`, `program.unknown_field`, `program.evidence_not_allowed`,
`program.unsupported_schema_version`, `program.duplicate_concept_id`,
`program.duplicate_prerequisite`, `program.too_many_prerequisites`, `program.too_many_concepts`,
`program.oversize`, `program.unresolved_prerequisite`, `program.self_prerequisite` and
`program.prerequisite_cycle`.

## Example

```json
{
  "schemaVersion": 1,
  "program": "frontend-interview",
  "concepts": [
    {
      "id": "javascript-scope",
      "title": "Lexical scope",
      "description": "Explain how closures capture bindings.",
      "topic": "javascript",
      "prerequisites": []
    },
    {
      "id": "javascript-closures",
      "title": "Closures",
      "description": "Explain how a function retains access to its lexical environment.",
      "topic": "javascript",
      "prerequisites": ["javascript-scope"]
    }
  ]
}
```
