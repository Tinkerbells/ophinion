import {
  PROGRAM_DEFAULT_TOPIC,
  type ProgramConcept,
  type ProgramConceptDiff,
  type ProgramConceptFieldChanges,
  type ProgramDiff,
  type ProgramGraphConcept,
  type ProgramGraphInput,
  type ProgramPrerequisiteChanges,
} from './descriptor.js';
import type { ProgramDocument } from './descriptor.js';

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function graphConceptsOf(graph: ProgramGraphInput): readonly ProgramGraphConcept[] {
  return 'concepts' in graph ? graph.concepts : graph;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function fieldChanges(
  documentConcept: ProgramConcept,
  graphConcept: ProgramGraphConcept,
): ProgramConceptFieldChanges {
  const changes: ProgramConceptFieldChanges = {};
  if (documentConcept.title !== graphConcept.title) {
    changes.title = { from: graphConcept.title, to: documentConcept.title };
  }
  const graphDescription = graphConcept.description ?? null;
  const documentDescription = documentConcept.description ?? null;
  if (documentDescription !== graphDescription) {
    changes.description = { from: graphDescription, to: documentDescription };
  }
  const graphTopic = graphConcept.topic.length > 0 ? graphConcept.topic : PROGRAM_DEFAULT_TOPIC;
  if (documentConcept.topic !== graphTopic) {
    changes.topic = { from: graphTopic, to: documentConcept.topic };
  }
  return changes;
}

function prerequisiteChanges(
  documentPrerequisites: readonly string[],
  graphPrerequisites: readonly string[],
): ProgramPrerequisiteChanges {
  const desired = sortedUnique(documentPrerequisites);
  const current = sortedUnique(graphPrerequisites);
  const desiredSet = new Set(desired);
  const currentSet = new Set(current);
  return {
    added: desired.filter((id) => !currentSet.has(id)),
    removed: current.filter((id) => !desiredSet.has(id)),
  };
}

function compareConcept(
  documentConcept: ProgramConcept,
  graphConcept: ProgramGraphConcept | undefined,
): { diff: ProgramConceptDiff; prerequisiteChanged: boolean } {
  if (graphConcept === undefined) {
    const prerequisites = prerequisiteChanges(documentConcept.prerequisites, []);
    return {
      diff: {
        id: documentConcept.id,
        status: 'created',
        fields: {},
        prerequisites,
      },
      prerequisiteChanged: prerequisites.added.length > 0,
    };
  }
  const fields = fieldChanges(documentConcept, graphConcept);
  const prerequisites = prerequisiteChanges(
    documentConcept.prerequisites,
    graphConcept.prerequisites,
  );
  const prerequisiteChanged = prerequisites.added.length > 0 || prerequisites.removed.length > 0;
  const changed = Object.keys(fields).length > 0 || prerequisiteChanged;
  return {
    diff: {
      id: documentConcept.id,
      status: changed ? 'updated' : 'unchanged',
      fields,
      prerequisites,
    },
    prerequisiteChanged,
  };
}

/**
 * Compare a validated program document with the current concept graph. Document concepts are
 * reported one by one; graph concepts absent from the document are ignored because apply never
 * deletes unlisted concepts.
 */
export function diffProgramAgainstGraph(
  document: ProgramDocument,
  graph: ProgramGraphInput,
): ProgramDiff {
  const graphById = new Map<string, ProgramGraphConcept>();
  for (const concept of graphConceptsOf(graph)) {
    if (!graphById.has(concept.id)) graphById.set(concept.id, concept);
  }

  const concepts = [...document.concepts].sort((left, right) => compareStrings(left.id, right.id));
  const conceptsDiff: ProgramConceptDiff[] = [];
  const created: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  const prerequisitesChanged: string[] = [];

  for (const documentConcept of concepts) {
    const { diff, prerequisiteChanged } = compareConcept(
      documentConcept,
      graphById.get(documentConcept.id),
    );
    conceptsDiff.push(diff);
    if (diff.status === 'created') created.push(diff.id);
    else if (diff.status === 'updated') updated.push(diff.id);
    else unchanged.push(diff.id);
    if (prerequisiteChanged) prerequisitesChanged.push(diff.id);
  }

  return {
    concepts: conceptsDiff,
    created,
    updated,
    unchanged,
    prerequisitesChanged,
    summary: {
      created: created.length,
      updated: updated.length,
      unchanged: unchanged.length,
      prerequisitesChanged: prerequisitesChanged.length,
    },
  };
}
