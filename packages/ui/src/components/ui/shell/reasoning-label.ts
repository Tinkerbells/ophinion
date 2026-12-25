/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef:
 * packages/app/src/agent-controls/labels.ts (thinking option labels) and
 * packages/server/src/server/agent/providers/* (known effort ids and display labels).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

function sentenceCase(value: string): string {
  if (value.length === 0) return value;
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

function splitCompactLabel(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Paseo's thinking-option label rule: compact xhigh/extrahigh read as "Extra high", every other
 * provider or custom id is split apart and sentence-cased instead of dropped.
 */
export function formatReasoningLabel(id: string): string {
  const raw = id.trim();
  if (raw.length === 0) return id;
  const compact = raw.replace(/[\s_-]+/g, '').toLowerCase();
  if (compact === 'xhigh' || compact === 'extrahigh') return 'Extra high';
  if (compact === 'ultracode') return 'Ultra code';
  return sentenceCase(splitCompactLabel(raw));
}
