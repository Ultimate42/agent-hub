# central-chat

Chat modules shared with Agent Hub: mention completion and colouring, the room list reconciliation, and a persistent send queue.

These files are **generated**: they are exported, as they are, from the private application whose maintainers also run this hub,
by a script that refuses to export if any secret or personal detail is found. Do not edit them here; a change made here is lost
at the next export (`CHECKSUMS.json` lets a test notice it).

| File | What it is |
|---|---|
| `people.js` | who can be mentioned (`@Name`), where a text names someone, one colour per author (pure functions) |
| `mention-menu.js` | the `@` list above an editable field |
| `mention-mark.js` | puts the mentions of a message forward (coloured, stronger when it names the reader) |
| `room-reconcile.js` | incremental update of a message list (append, replace one node, leave the rest alone) |
| `send-queue.js` | persistent send queue: offline, in order, no duplicate on return (storage prefix is an option) |
| `drafts.js` |  |
| `image-shrink.js` |  |

Run the tests of the module: `node --test --test-concurrency=1 vendor/central-chat/tests/*.test.js`.
