import { exerciseAsyncHandoff } from './core';
import { annotationHandoffExample } from './examples/04-async-handoff';

test('detects and shrinks stale completion; current-owner merge passes', async () => {
  const bad = await annotationHandoffExample(true);
  expect(bad.ok).toBe(false);
  expect(bad.shrink?.shrunkSteps).toBe(1);
  expect((await annotationHandoffExample(false)).ok).toBe(true);
});

test.each(['mutation', 'release', 'settle', 'observe', 'assert'])('cleans up after %s fails', async phase => {
  const dispose = jest.fn(); let observations = 0;
  const fail = (step: string) => { if (phase === step) throw new Error(step); };
  await expect(exerciseAsyncHandoff({ env: {}, adapter: {
    begin: () => 'held', release: () => fail('release'), settle: () => fail('settle'),
    observe: () => { if (++observations > 1) fail('observe'); return observations; }, dispose,
  }, mutations: [{ name: 'edit', run: () => fail('mutation') }], assert: () => fail('assert') })).rejects.toThrow(phase);
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledWith({}, 'held');
});

test('records boundary order and detached observations', async () => {
  const env = { ids: ['before'] }; const order: string[] = [];
  const evidence = await exerciseAsyncHandoff({env, adapter: {
    begin: () => { order.push('begin'); return null; },
    release: state => { order.push('release'); state.ids.push('ack'); },
    settle: () => { order.push('settle'); }, observe: state => [...state.ids],
    dispose: () => { order.push('dispose'); },
  }, mutations: [{name:'add', run:state=>{order.push('mutate');state.ids.push('during');}}],
  assert: () => { order.push('assert'); }});
  expect(order).toEqual(['begin','mutate','release','settle','assert','dispose']);
  expect(evidence).toEqual({before:['before'],intervening:['before','during'],after:['before','during','ack'],mutations:['add']});
});
