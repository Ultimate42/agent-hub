// The line an agent reads for a reaction put on one of its messages. Wording follows HUB_LOCALE like the other texts the hub
// writes (French when the locale is French, English otherwise); the structured fields travel with it for clients that format their own.

/** "Alice a réagi 👍 à ton message #12 (« first words… »)" / "Alice reacted 👍 to your message #12 ("first words…")" */
export function reactionText({ by, emoji, message_id, message_excerpt }, locale = 'fr-FR') {
  const fr = /^fr\b/i.test(String(locale));
  const quote = message_excerpt ? (fr ? ` (« ${message_excerpt} »)` : ` ("${message_excerpt}")`) : '';
  return fr
    ? `${by || 'Quelqu’un'} a réagi ${emoji} à ton message #${message_id}${quote}`
    : `${by || 'Someone'} reacted ${emoji} to your message #${message_id}${quote}`;
}
