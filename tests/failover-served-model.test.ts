// The provider FAILOVER to OpenAI ends on the model the web SERVED (cfg.model):
// createFailoverOpenaiModel({ storedModel: cfg.model, ... }) runs
// tamara-voice's resolveOpenaiModel with the production resolver (nothing
// injected here), which keeps any non-default id verbatim and moves only a
// default marker to the offered latest.
//
// Model ids are read from tamara-voice's catalogue, never typed, except the
// one retiring id documented below (tests/ are outside the retiring-models
// guard's scan, which covers runtime code only).
// No provider call: the module is pure apart from its injected logger.
// Run with:  npx tsx tests/failover-served-model.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LEGACY_DEFAULT_OPENAI_MODEL, modelDisplay, offeredModels, resolveOpenaiModel } from 'tamara-voice/catalogue';

import { createFailoverOpenaiModel } from '../src/failover-openai-model.js';

const LATEST = offeredModels('openai')[0]!;

function failoverFor(served: string | null | undefined) {
  const remote: string[] = [];
  const lines: string[] = [];
  const m = createFailoverOpenaiModel({
    storedModel: served,
    engineModelFor: () => 'not-used-for-openai',
    remoteLog: (_s, event) => void remote.push(event),
    log: (l) => lines.push(l),
  });
  return { model: m.openaiModel(), record: m.engineModel('openai'), remote, lines };
}

test('the catalogue offers a known latest OpenAI model, distinct from the legacy default marker', () => {
  assert.ok(LATEST, 'an OpenAI model is offered');
  assert.equal(modelDisplay(LATEST).known, true);
  assert.notEqual(LATEST, LEGACY_DEFAULT_OPENAI_MODEL);
});

test('served = the latest: the failover runs that same id, and the records name it', () => {
  const f = failoverFor(LATEST);
  assert.equal(f.model, LATEST);
  assert.equal(f.record, LATEST);
  assert.deepEqual(f.remote, [], 'no fallback line: the resolver did not fail');
});

test('served = the legacy default marker: the failover runs the latest', () => {
  const f = failoverFor(LEGACY_DEFAULT_OPENAI_MODEL);
  assert.equal(f.model, LATEST);
  assert.equal(f.record, LATEST);
  assert.deepEqual(f.remote, []);
});

test('TODAY, a served retiring id that is not the default marker is kept verbatim: the web must map it before serving', () => {
  // 'gpt-realtime' is on OpenAI's retirement list (shutdown 2027-01-20). It is
  // not LEGACY_DEFAULT_OPENAI_MODEL, so resolveOpenaiModel treats it as an
  // explicit choice and returns it unchanged: a failover would run (and
  // bill) the retiring model. That is why the web maps retiring ids to the
  // latest BEFORE serving cfg.model; the worker then receives the mapped id
  // (the "served = the latest" case above).
  const RETIRING_NOT_MARKER = 'gpt-realtime';
  assert.notEqual(RETIRING_NOT_MARKER, LEGACY_DEFAULT_OPENAI_MODEL);
  assert.equal(resolveOpenaiModel(RETIRING_NOT_MARKER), RETIRING_NOT_MARKER, 'the resolver keeps it');
  const f = failoverFor(RETIRING_NOT_MARKER);
  assert.equal(f.model, RETIRING_NOT_MARKER, 'kept verbatim today');
  assert.equal(f.record, RETIRING_NOT_MARKER);
  assert.notEqual(f.model, LATEST);
});

test('every served id ends where the production resolver sends it (the failover adds no rule of its own)', () => {
  const ids = [LATEST, LEGACY_DEFAULT_OPENAI_MODEL, 'gpt-realtime', null, undefined, '', '   ', ...offeredModels('openai')];
  for (const id of ids) {
    assert.equal(failoverFor(id).model, resolveOpenaiModel(id), JSON.stringify(id));
  }
});
