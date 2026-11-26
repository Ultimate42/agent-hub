import { test, describe } from 'node:test';
import assert from 'node:assert';
import { countPendingUnreplied } from '../src/utils/members.js';

describe('countPendingUnreplied', () => {
  const members = [{ id: 1, name: 'Alice' }, { id: 2, name: 'Bob' }];
  test('counts mentions and replies after the member last spoke', () => {
    const messages = [
      { id: 1, member_id: 1, author: 'Alice', content: 'hi', reply_to: null },
      { id: 2, member_id: 2, author: 'Bob', content: '@Alice question?', reply_to: null },
      { id: 3, member_id: 2, author: 'Bob', content: 'answer this', reply_to: 1 },
      { id: 4, member_id: null, author: 'system', content: '@Alice joined', reply_to: null }
    ];
    const c = countPendingUnreplied(messages, members);
    assert.strictEqual(c.get(1), 2);
    assert.strictEqual(c.get(2), 0);
    // A reply to Alice that @mentions Bob only is addressed to Bob, not Alice
    const withOther = [...messages, { id: 10, member_id: 2, author: 'Bob', content: '@Bob note to self', reply_to: 1 }];
    assert.strictEqual(countPendingUnreplied(withOther, members).get(1), 2);
    // A reaction from Alice to #2 acknowledges it
    assert.strictEqual(countPendingUnreplied(messages, members, new Set(['2:1'])).get(1), 1);
    messages.push({ id: 5, member_id: 1, author: 'Alice', content: 'done', reply_to: null });
    assert.strictEqual(countPendingUnreplied(messages, members).get(1), 0);
  });
});
