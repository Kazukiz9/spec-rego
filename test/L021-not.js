// L021-not: Negation: `not expr`, undefined as true. Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const run = (query, extra = {}) => rego({ query, input: '{"a":true,"b":false}', ...extra });
const holds = (query, extra) => run(query, extra) !== '[]';

test('not holds of false and of undefined, and of nothing else', () => {
  assert.equal(holds('not false'), true);
  assert.equal(holds('not input.b'), true);
  assert.equal(holds('not input.zzz'), true);
  assert.equal(holds('not true'), false);
  assert.equal(holds('not input.a'), false);
  assert.equal(holds('not 0'), false);
  assert.equal(holds('not ""'), false);
  assert.equal(holds('not null'), false);
});

test('not of a call, a comparison and a unification', () => {
  assert.equal(holds('not true = false'), true);
  assert.equal(holds('not true = true'), false);
  assert.equal(holds('x := 1; not x = 2'), true);
  assert.equal(holds('x := 1; not x = 1'), false);
  assert.equal(holds('not 1 < 2'), false);
  assert.equal(holds('not 2 < 1'), true);
});

test('nothing inside a negation binds outside it', () => {
  assert.equal(run('not input.zzz; x := 1'),
    '[{"bindings":{"x":1},"expressions":[{"text":"not input.zzz","value":true},{"text":"x := 1","value":true}]}]');
});

test('a negated literal is read after what binds it, wherever that stands', () => {
  const modules = ['package t\nf(x) := x\np := a if { not a = f(1); a = f(2) }'];
  assert.equal(rego({ modules, query: 'data.t.p = x' }),
    '[{"bindings":{"x":2},"expressions":[{"text":"data.t.p = x","value":true}]}]');
  assert.equal(holds('not a = 1; a = 2'), true);
  assert.equal(holds('not a = 2; a = 2'), false);
});

test('not { … } negates a body', () => {
  assert.equal(holds('not { input.a; input.b }'), true);
  assert.equal(holds('not { input.a; input.a }'), false);
  assert.equal(holds('not { input.a and input.b }'), true);
  assert.equal(holds('not (input.b or input.a)'), false);
  assert.equal(holds('not (input.b or input.zzz)'), true);
});

test('a variable nothing binds is unsafe inside a negation', () => {
  assert.throws(() => run('not a = 1'), (err) => err.code === 'rego_unsafe_var_error');
});
