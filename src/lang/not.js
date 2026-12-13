// L021-not: Negation: `not expr`, undefined as true (DESIGN.md "Evaluation"). A negated literal holds exactly when
// the literal inside it does not: its expression is undefined, or takes the value false. Nothing inside binds
// outside it, so the env passes through unchanged, and an error the inside raises (a strict builtin error, a
// conflict) is the negation's error too. `not { … }` negates a whole body.
//
// A variable a negated literal reads must be bound by a positive literal of the same body, wherever that literal
// stands: OPA's safety stage reorders the body so the binding comes first. Until that stage lands (L031-safety),
// this leaf moves each negated literal behind the literals that bind what it reads, once compilation has passed
// (core/compile.js afterStages), and spells the same move to the compile's own unsafe-variable check, which
// reads a body in source order and would refuse `not a = f(1); a = f(2)` (core/respell.js).

import { afterStages } from '../core/compile.js';
import { evalBody, evalLiteral, intercept } from '../core/eval.js';
import { defineNode, defineSyntax } from '../core/registry.js';
import { spelling } from '../core/respell.js';
import { ASSIGN, UNIFY } from '../core/syntax.js';
import { isNumber, isObject, isSet } from '../core/value.js';
import { makeBuiltinRef, tryCommaIn } from '../parser/expr.js';

// One literal of a negated body, with a following `and` or `or` folded in: `not { a and b }`, `not (a or b)`.
// The logic words are this leaf's only inside a negation; elsewhere they are L037-logic-ops'.
function parseJoined(p) {
  const logic = p.logic;
  p.logic = new Set();
  try {
    let literal = p.parseLiteral();
    while (p.peek().type === 'ident' && (p.peek().value === 'and' || p.peek().value === 'or')) {
      const word = p.next();
      const right = p.parseLiteral();
      const kind = word.value === 'and' ? 'And' : 'Or';
      literal = { kind, text: p.text(word), left: [literal], right: [right], negated: false, with: [] };
    }
    return literal;
  } finally {
    p.logic = logic;
  }
}

// The body of `not { … }`, the parser at the `{`: literals joined by `and`/`or`, separated as any body's are.
function parseNotBody(p) {
  p.expect('{');
  const body = [];
  if (p.accept('}')) return body;
  for (;;) {
    body.push(parseJoined(p));
    if (p.at('}')) break;
    if (p.accept(';')) {
      if (p.at('}')) p.fail('unexpected trailing semicolon');
    } else if (!p.peek().nl) {
      p.fail('expected ";" or newline between expressions');
    }
  }
  p.expect('}');
  return body;
}

// The literal after `not`, the parser just past the word: an expression literal, negated.
function parseNegated(p, start) {
  if (p.at('{')) {
    const mark = p.mark();
    try {
      const body = parseNotBody(p);
      return { kind: 'And', text: p.text(start), left: body, right: [], negated: true, with: [] };
    } catch {
      p.reset(mark);
    }
  }
  if (p.at('(')) {
    const mark = p.mark();
    try {
      p.next();
      const inner = parseJoined(p);
      p.expect(')');
      return { ...inner, negated: true, text: p.text(start) };
    } catch {
      p.reset(mark);
    }
  }
  let term = tryCommaIn(p, p.parseTerm());
  if (p.at('=') || p.at(':=')) {
    const op = p.next();
    const args = [term, p.parseTerm()];
    term = { kind: 'Call', text: p.text(start), fn: makeBuiltinRef(op.value === ':=' ? ASSIGN : UNIFY), args, target: null, infix: op.value };
  }
  return { kind: 'Expr', text: p.text(start), term, negated: true, with: [] };
}

defineSyntax('literal', 'not', parseNegated);

// The envs under which the negated `literal` holds: the one env it was given, when the literal inside it holds
// under no env at all.
function* evalNot(literal, env) {
  const inner = { ...literal, negated: false };
  const it = evalLiteral(inner, env)[Symbol.iterator]();
  const holds = !it.next().done;
  it.return?.();
  if (!holds) yield env;
}

defineNode('Not', evalNot);
intercept('literal', 'Not', (literal, env) => evalNot(literal, env));

// An `or` inside a negation, as parseJoined builds it: either side holding is enough.
intercept('literal', 'Or', function* evalOr(literal, env) {
  yield* evalBody(literal.left, env);
  yield* evalBody(literal.right, env);
});

// ---- moving a negated literal behind what binds it ----

const LITERALS = new Set(['Expr', 'Some', 'SomeIn', 'Every', 'And', 'Or']);
const ROOTS = new Set(['data', 'input']);

// The variable names under `node`, a root document's name aside.
function namesIn(node, out = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) namesIn(item, out);
  } else if (node !== null && typeof node === 'object' && !isNumber(node) && !isObject(node) && !isSet(node)) {
    if (node.kind === 'Var' && !ROOTS.has(node.name)) out.add(node.name);
    for (const [field, value] of Object.entries(node)) {
      if (field !== 'target') namesIn(value, out);
    }
  }
  return out;
}

// The names a pattern binds: a variable, or one inside an array or an object's values.
function patternNames(term, out = new Set()) {
  if (term?.kind === 'Var') out.add(term.name);
  else if (term?.kind === 'ArrayTerm' || term?.kind === 'SetTerm') term.items.forEach((item) => patternNames(item, out));
  else if (term?.kind === 'ObjectTerm') term.entries.forEach(([, value]) => patternNames(value, out));
  return out;
}

// The names a positive literal binds for the literals after it: an assignment's or unification's patterns, a
// ref's variable segments, a call's output argument, a `some` declaration. A name bound only inside the literal
// (an `every` body, a comprehension) is not among them.
function producedBy(literal) {
  const out = new Set();
  if (literal.negated) return out;
  if (literal.kind === 'Some') literal.vars.forEach((v) => out.add(v.name));
  if (literal.kind !== 'Expr') return out;
  const term = literal.term;
  if (term.kind === 'Call' && term.target?.kind === 'builtin' && term.target.name === 'assign') {
    return patternNames(term.args[0]);
  }
  if (term.kind === 'Call' && term.target?.kind === 'builtin' && term.target.name === 'eq') {
    patternNames(term.args[0], out);
    patternNames(term.args[1], out);
  }
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object' && !isNumber(node)) {
      if (node.kind === 'Ref') node.path.forEach((seg) => { if (seg.kind === 'Var') out.add(seg.name); });
      if (node.kind === 'Call' && node.args.length > 0) patternNames(node.args[node.args.length - 1], out);
      for (const [field, value] of Object.entries(node)) if (field !== 'target') walk(value);
    }
  };
  walk(term);
  return out;
}

// The names a negated literal reads that a positive literal of its body must bind first. A name bound inside the
// negation itself (a `some … in` of a negated body) is not one of them.
function requiredBy(literal) {
  const required = namesIn(literal);
  const inner = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object' && !isNumber(node)) {
      if (node.kind === 'SomeIn' || node.kind === 'Every') {
        if (node.key) patternNames(node.key, inner);
        patternNames(node.value, inner);
      }
      if (node.kind === 'Some') node.vars.forEach((v) => inner.add(v.name));
      for (const [field, value] of Object.entries(node)) if (field !== 'target') walk(value);
    }
  };
  walk(literal);
  for (const name of inner) required.delete(name);
  return required;
}

// `body` with each negated literal moved behind every literal that binds a name it reads, the rest in source
// order. A name nothing in the body binds leaves its literal where it stands: the unsafe-variable check refuses
// it, as OPA does.
function reordered(body) {
  const produced = body.map(producedBy);
  const boundSomewhere = new Set(produced.flatMap((names) => [...names]));
  const out = [];
  const deferred = [];
  const bound = new Set();
  const ready = (literal) => [...requiredBy(literal)].every((name) => bound.has(name) || !boundSomewhere.has(name));
  body.forEach((literal, i) => {
    if (literal.negated && !ready(literal)) {
      deferred.push(literal);
      return;
    }
    out.push(literal);
    produced[i].forEach((name) => bound.add(name));
    for (let j = deferred.length - 1; j >= 0; j -= 1) {
      if (ready(deferred[j])) out.push(deferred.splice(j, 1)[0]);
    }
  });
  return [...out, ...deferred];
}

const isBody = (value) => Array.isArray(value) && value.length > 0
  && value.every((item) => item !== null && typeof item === 'object' && LITERALS.has(item.kind) && 'negated' in item);

// Every body under `value`, reordered in place, at any depth.
function reorderBodies(value) {
  if (value === null || typeof value !== 'object' || isNumber(value) || isObject(value) || isSet(value)) return;
  for (const [field, inner] of Object.entries(value)) {
    if (isBody(inner)) value[field] = reordered(inner);
    reorderBodies(value[field]);
  }
}

afterStages((program) => {
  reorderBodies(program.modules);
  program.query = reordered(program.query);
});
spelling((program) => {
  reorderBodies(program.modules);
  program.query = reordered(program.query);
});
