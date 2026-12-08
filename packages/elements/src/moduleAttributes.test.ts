// The element attributes read into module props: the guards attribute keeps a policy of every GuardPolicy
// field and drops one whose field is unknown or of the wrong shape.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moduleProps } from './moduleAttributes.ts';

function fakeElement(attributes: Record<string, string>): HTMLElement {
  return {
    localName: 'aiconnect-chat',
    getAttribute: (name: string) => (name in attributes ? attributes[name] : null),
  } as unknown as HTMLElement;
}

const guardsOf = (policy: unknown) => moduleProps(fakeElement({ guards: JSON.stringify(policy) })).guards;

test('the guards attribute keeps a policy that sets every GuardPolicy field', () => {
  const policy = {
    maxInputLength: 1000,
    maxAttachmentText: 50000,
    scope: 'books',
    allowedLinkHosts: ['example.com'],
    allowedEmails: ['help@example.com'],
    denyPatterns: ['internal_\\w+'],
    withholdPatterns: ['\\{\\{\\w+\\}\\}'],
    visibleTools: ['search'],
    safeAnswer: 'Ask about our books.',
  };
  assert.deepEqual(guardsOf(policy), policy);
});

test('the guards attribute drops a policy with a field of the wrong shape and says so', (t) => {
  const error = t.mock.method(console, 'error', () => undefined);
  assert.equal(guardsOf({ maxAttachmentText: 0 }), undefined);
  assert.equal(guardsOf({ maxAttachmentText: 1.5 }), undefined);
  assert.equal(guardsOf({ maxInputLength: '1000' }), undefined);
  assert.equal(guardsOf({ denyPatterns: ['('] }), undefined);
  assert.equal(guardsOf({ scope: 'books', unknownField: true }), undefined);
  assert.equal(guardsOf({ toString: 'books' }), undefined);
  assert.equal(error.mock.callCount(), 6);
});
