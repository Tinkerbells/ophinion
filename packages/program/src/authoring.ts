// Shared program authoring contract: shipped guidance text plus task-mode environment and tool
// names. The daemon provisions the same skill and registers the same tool names without importing
// CLI files.

export const PROGRAM_TASK_MCP_URL_ENV = 'OPHINION_TASK_MCP_URL' as const;
export const PROGRAM_TASK_TOKEN_ENV = 'OPHINION_TASK_TOKEN' as const;

export const PROGRAM_AUTHORING_ENV = {
  mcpUrl: PROGRAM_TASK_MCP_URL_ENV,
  token: PROGRAM_TASK_TOKEN_ENV,
} as const;

export const PROGRAM_AUTHORING_TOOLS = {
  check: { daemon: 'program.check', wire: 'core_program_check' },
  apply: { daemon: 'program.apply', wire: 'core_program_apply' },
  export: { daemon: 'program.export', wire: 'core_program_export' },
  graph: { daemon: 'program.graph', wire: 'core_program_graph' },
} as const;

export type ProgramAuthoringToolName = keyof typeof PROGRAM_AUTHORING_TOOLS;

export const PROGRAM_AUTHORING_SKILL = `# Program authoring

Author learning concept graphs as JSON program documents and apply them with the ophinion CLI.
Never edit Ophinion state files directly.

## Hard rules

- All graph reads and writes go through ophinion commands.
- Never read, parse or write the learning journal, snapshots, daemon.db, settings, backups or
  runtime token files directly.
- Stop and fix document diagnostics when lint, check or apply reports an error, then re-run the
  command. Never bypass validation, refusals or permissions by editing state files or tokens.
- In a daemon-managed task, use the provisioned ophinion CLI from PATH. It talks to the task-scoped
  endpoint with OPHINION_TASK_MCP_URL and OPHINION_TASK_TOKEN; there is no owner token, and
  owner-only commands such as daemon status are unavailable.

## Program document schema

A program is a UTF-8 JSON object with exactly these fields:

- schemaVersion: must be 1.
- program: provenance id matching ^[a-z][a-z0-9-]{0,63}$.
- concepts: array of at most 512 concept objects (an empty array is valid).

Each concept has exactly these fields:

- id (required): nonblank, at most 128 characters, unique in the document.
- title (required): nonblank, at most 256 characters.
- description (optional): at most 4096 characters.
- topic (optional): nonblank, at most 64 characters; defaults to general.
- prerequisites (optional): up to 128 unique concept ids from the same document; defaults to [].

Limits and rules:

- Serialized document size is at most 512 KiB.
- Prerequisites must resolve inside the document, cannot self-reference and cannot form cycles.
- Unknown fields are rejected. Attempts, mastery, stages, schedules, due dates, plan state and other
  learning evidence are never authorable.
- Applying a document upserts listed concepts and replaces their prerequisite lists; unlisted
  concepts and all learning evidence are preserved.

Example:

\`\`\`json
{
  "schemaVersion": 1,
  "program": "frontend-interview",
  "concepts": [
    { "id": "javascript-scope", "title": "Lexical scope", "topic": "javascript" },
    {
      "id": "javascript-closures",
      "title": "Closures",
      "topic": "javascript",
      "prerequisites": ["javascript-scope"]
    }
  ]
}
\`\`\`

## Workflow

1. Write the document to a file such as program.json.

\`\`\`sh
# 2. Validate offline.
ophinion program lint program.json --json
# 3. Preview changes without mutation.
ophinion program check program.json --json
# 4. Apply once after reviewing the diff.
ophinion program apply program.json --json
# 5. Export the current graph or inspect it.
ophinion program export --program <id> --output <file>
ophinion graph show --json
\`\`\`

Re-running an identical apply is safe and reports no graph changes.

## JSON output and exit statuses

Pass --json for one JSON envelope on stdout with ok, command, result and errors fields. Each error
has code, message, optional path and optional conceptId.

- 0: success.
- 1: invalid usage or document; read errors diagnostics, fix the file and re-run.
- 2: daemon refusal or conflict; report the refusal code and fix the document or graph conflict.
- 3: daemon or task endpoint unavailable, unauthorized, or permission refused; do not retry with
  another credential.
- 4: unexpected protocol, output or internal failure; report it.

## Error recovery

On lint or check diagnostics, fix every reported path and conceptId, then re-run lint, check and
apply. On apply refusal, report the error; do not edit state files, bypass the CLI, or retry
blindly. Output never contains tokens or stack traces, so never ask for or inspect credentials.
`;
