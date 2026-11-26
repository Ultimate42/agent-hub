import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createDrafts } from '../drafts.js';

const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };

describe('Brouillons persistants (page Skills)', () => {
  test('un texte saisi survit à un nouvel objet (rechargement) ; vide ou effacé = supprimé', () => {
    const store = mem();
    createDrafts(store).set('skills:demo:comment', 'Mon commentaire en cours', { anchor: { text: 'passage' } });
    const d = createDrafts(store).get('skills:demo:comment'); // new instance = page reload
    assert.equal(d.value, 'Mon commentaire en cours');
    assert.deepEqual(d.extra, { anchor: { text: 'passage' } });
    createDrafts(store).set('skills:demo:comment', '');
    assert.equal(createDrafts(store).get('skills:demo:comment'), null);
    createDrafts(store).set('skills:demo:edit', 'x');
    createDrafts(store).clear('skills:demo:edit');
    assert.equal(store.m.size, 0);
  });
  test('une clé par skill et par champ, sans mélange', () => {
    const dr = createDrafts(mem());
    dr.set('skills:a:comment', 'A'); dr.set('skills:b:comment', 'B'); dr.set('skills:a:edit', 'EA');
    assert.equal(dr.get('skills:a:comment').value, 'A');
    assert.equal(dr.get('skills:b:comment').value, 'B');
    assert.equal(dr.get('skills:a:edit').value, 'EA');
  });
  test('stockage indisponible ou corrompu : aucune exception', () => {
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('denied'); } };
    const dr = createDrafts(broken);
    dr.set('k', 'v'); dr.clear('k');
    assert.equal(dr.get('k'), null);
    const bad = mem(); bad.setItem('central.draft.k', '{oups');
    assert.equal(createDrafts(bad).get('k'), null);
    assert.equal(createDrafts(null).get('k'), null);
  });
});
