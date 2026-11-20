import test from 'node:test';
import assert from 'node:assert/strict';
import { messageSignature, planNodes, syncChildren } from '../room-reconcile.js';

// Minimal fake DOM parent: tracks child order and counts insert/remove operations
function fakeParent(initial = []) {
  const p = { kids: [], ops: 0 };
  const link = () => { p.kids.forEach((k, i) => { k.nextSibling = p.kids[i + 1] || null; }); p.firstChild = p.kids[0] || null; };
  p.removeChild = (n) => { p.kids.splice(p.kids.indexOf(n), 1); p.ops++; link(); };
  p.insertBefore = (n, ref) => {
    const i = p.kids.indexOf(n); if (i >= 0) p.kids.splice(i, 1);
    const j = ref ? p.kids.indexOf(ref) : p.kids.length;
    p.kids.splice(j, 0, n); p.ops++; link();
  };
  initial.forEach(n => p.insertBefore(n, null)); p.ops = 0;
  return p;
}
const node = (name) => ({ name });

test('un nouveau message est ajouté sans toucher aux noeuds existants', () => {
  const [a, b, c] = [node('a'), node('b'), node('c')];
  const p = fakeParent([a, b]);
  syncChildren(p, [a, b, c]);
  assert.deepEqual(p.kids, [a, b, c]);
  assert.equal(p.ops, 1);
});

test('un message modifié ne remplace que son noeud', () => {
  const [a, b, b2, c] = [node('a'), node('b'), node('b2'), node('c')];
  const p = fakeParent([a, b, c]);
  syncChildren(p, [a, b2, c]);
  assert.deepEqual(p.kids, [a, b2, c]);
  assert.equal(p.ops, 2); // remove b, insert b2
});

test('rien à changer : zéro opération DOM', () => {
  const [a, b] = [node('a'), node('b')];
  const p = fakeParent([a, b]);
  syncChildren(p, [a, b]);
  assert.equal(p.ops, 0);
});

test('messages plus anciens insérés en tête, suppression en milieu', () => {
  const [o, a, b, c] = [node('o'), node('a'), node('b'), node('c')];
  const p = fakeParent([a, b, c]);
  syncChildren(p, [o, a, c]);
  assert.deepEqual(p.kids, [o, a, c]);
});

test('planNodes : réutilise si signature identique, reconstruit sinon', () => {
  const cache = new Map([['m:1', { sig: 'x', node: node('n1') }], ['m:2', { sig: 'y', node: node('n2') }]]);
  const plan = planNodes(cache, [{ key: 'm:1', sig: 'x' }, { key: 'm:2', sig: 'changed' }, { key: 'm:3', sig: 'z' }, { key: null, sig: 'q' }]);
  assert.equal(plan[0].reused, true);
  assert.equal(plan[1].node, undefined);
  assert.equal(plan[2].node, undefined);
  assert.equal(plan[3].node, undefined);
});

test('planNodes : un noeud avec sélection active est conservé (différé) même modifié', () => {
  const n2 = node('n2');
  const cache = new Map([['m:2', { sig: 'y', node: n2 }]]);
  const plan = planNodes(cache, [{ key: 'm:2', sig: 'changed' }], (n) => n === n2);
  assert.equal(plan[0].node, n2);
  assert.equal(plan[0].deferred, true);
});

test('messageSignature change avec réactions/contenu, pas avec un objet identique', () => {
  const m = { id: 1, content: 'hi', reactions: [] };
  assert.equal(messageSignature(m, 'me'), messageSignature({ ...m }, 'me'));
  assert.notEqual(messageSignature(m, 'me'), messageSignature({ ...m, reactions: [{ e: '👍' }] }, 'me'));
  const circ = {}; circ.self = circ;
  assert.equal(messageSignature(circ), null);
});
