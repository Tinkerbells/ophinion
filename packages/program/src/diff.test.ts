import { describe, expect, test } from 'vitest';
import type { ProgramDocument, ProgramGraphConcept } from './descriptor.js';
import { diffProgramAgainstGraph } from './diff.js';

function documentWith(concepts: ProgramDocument['concepts']): ProgramDocument {
  return { schemaVersion: 1, program: 'frontend-interview', concepts };
}

const graphConcepts: ProgramGraphConcept[] = [
  {
    id: 'a',
    title: 'A',
    description: 'Original A',
    topic: 'general',
    prerequisites: [],
  },
  {
    id: 'b',
    title: 'B',
    topic: 'general',
    prerequisites: ['a', 'c'],
  },
  {
    id: 'unlisted',
    title: 'Unlisted',
    topic: 'general',
    prerequisites: ['a'],
  },
];

describe('program diff against graph', () => {
  test('classifies new, unchanged and changed concepts', () => {
    const document = documentWith([
      {
        id: 'c',
        title: 'C',
        description: 'New C',
        topic: 'javascript',
        prerequisites: ['a'],
      },
      {
        id: 'a',
        title: 'A',
        description: 'Original A',
        topic: 'general',
        prerequisites: [],
      },
      {
        id: 'b',
        title: 'B updated',
        description: 'Added B',
        topic: 'javascript',
        prerequisites: ['a'],
      },
    ]);
    const diff = diffProgramAgainstGraph(document, { concepts: graphConcepts });

    expect(diff.created).toEqual(['c']);
    expect(diff.unchanged).toEqual(['a']);
    expect(diff.updated).toEqual(['b']);
    expect(diff.summary).toEqual({
      created: 1,
      updated: 1,
      unchanged: 1,
      prerequisitesChanged: 2,
    });
    expect(diff.concepts.map((concept) => concept.id)).toEqual(['a', 'b', 'c']);
    expect(diff.concepts.find((concept) => concept.id === 'a')).toEqual({
      id: 'a',
      status: 'unchanged',
      fields: {},
      prerequisites: { added: [], removed: [] },
    });
    expect(diff.concepts.find((concept) => concept.id === 'b')).toEqual({
      id: 'b',
      status: 'updated',
      fields: {
        title: { from: 'B', to: 'B updated' },
        description: { from: null, to: 'Added B' },
        topic: { from: 'general', to: 'javascript' },
      },
      prerequisites: { added: [], removed: ['c'] },
    });
    expect(diff.concepts.find((concept) => concept.id === 'c')).toEqual({
      id: 'c',
      status: 'created',
      fields: {},
      prerequisites: { added: ['a'], removed: [] },
    });
  });

  test('reports prerequisite additions and removals deterministically', () => {
    const graph: ProgramGraphConcept[] = [
      { id: 'a', title: 'A', topic: 'general', prerequisites: [] },
      { id: 'b', title: 'B', topic: 'general', prerequisites: [] },
      { id: 'target', title: 'Target', topic: 'general', prerequisites: ['b', 'a'] },
    ];
    const document = documentWith([
      {
        id: 'target',
        title: 'Target',
        topic: 'general',
        prerequisites: ['b', 'c', 'd'],
      },
    ]);
    const diff = diffProgramAgainstGraph(document, graph);
    expect(diff.prerequisitesChanged).toEqual(['target']);
    expect(diff.concepts[0]?.status).toBe('updated');
    expect(diff.concepts[0]?.fields).toEqual({});
    expect(diff.concepts[0]?.prerequisites).toEqual({
      added: ['c', 'd'],
      removed: ['a'],
    });
  });

  test('treats reordered prerequisite lists as unchanged', () => {
    const graph: ProgramGraphConcept[] = [
      { id: 'a', title: 'A', topic: 'general', prerequisites: [] },
      { id: 'b', title: 'B', topic: 'general', prerequisites: [] },
      { id: 'c', title: 'C', topic: 'general', prerequisites: ['b', 'a'] },
    ];
    const document = documentWith([
      { id: 'c', title: 'C', topic: 'general', prerequisites: ['a', 'b'] },
    ]);
    const diff = diffProgramAgainstGraph(document, graph);
    expect(diff.unchanged).toEqual(['c']);
    expect(diff.updated).toEqual([]);
    expect(diff.prerequisitesChanged).toEqual([]);
  });

  test('distinguishes absent description from empty description', () => {
    const graph: ProgramGraphConcept[] = [
      { id: 'a', title: 'A', topic: 'general', prerequisites: [] },
    ];
    const diff = diffProgramAgainstGraph(
      documentWith([{ id: 'a', title: 'A', description: '', topic: 'general', prerequisites: [] }]),
      graph,
    );
    expect(diff.updated).toEqual(['a']);
    expect(diff.concepts[0]?.fields).toEqual({
      description: { from: null, to: '' },
    });
  });

  test('ignores unlisted graph concepts and accepts a bare concept array', () => {
    const diff = diffProgramAgainstGraph(
      documentWith([
        { id: 'a', title: 'A', description: 'Original A', topic: 'general', prerequisites: [] },
      ]),
      graphConcepts,
    );
    expect(diff.updated).toEqual([]);
    expect(diff.unchanged).toEqual(['a']);
    expect(diff.summary).toEqual({
      created: 0,
      updated: 0,
      unchanged: 1,
      prerequisitesChanged: 0,
    });
  });

  test('reports an empty diff for an empty document', () => {
    const diff = diffProgramAgainstGraph(documentWith([]), graphConcepts);
    expect(diff).toEqual({
      concepts: [],
      created: [],
      updated: [],
      unchanged: [],
      prerequisitesChanged: [],
      summary: { created: 0, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
    });
  });
});
