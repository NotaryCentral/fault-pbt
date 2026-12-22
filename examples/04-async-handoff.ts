/** Synthetic teaching fixture. Replace adapters with real application boundaries. */
import { createAsyncHandoffAction, runProperty } from '../core';

type State = { owner: string[]; consumer: string[] };
export function annotationHandoffExample(stale = false) {
  return runProperty<State, State>({
    name: 'annotation-handoff-example',
    setup: () => ({ owner: [], consumer: [] }),
    observe: state => ({ owner: [...state.owner], consumer: [...state.consumer] }),
    actions: () => [createAsyncHandoffAction<State, string[], State>({
      name: 'approval-held-while-field-added',
      adapter: {
        begin: state => [...state.owner],
        release: (state, captured) => { state.owner = [...(stale ? captured : state.owner), 'approved']; },
        settle: state => { state.consumer = [...state.owner]; },
        observe: state => ({ owner: [...state.owner], consumer: [...state.consumer] }),
        dispose: () => {},
      },
      mutations: [{ name: 'add-later-field', run: state => { state.owner.push('later'); } }],
      assert: ({ after }) => {
        if (!after.owner.includes('later') || !after.consumer.includes('later')) {
          throw new Error('accepted-field-lost');
        }
      },
    })],
    properties: [],
  }, { runs: 10, maxSteps: 3, seed: 20261222, shrink: true });
}
