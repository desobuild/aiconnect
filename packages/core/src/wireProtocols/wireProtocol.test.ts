// Unit tests of the helpers every wire protocol shares.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WalletRequestError } from '../walletProvider.ts';
import { parseToolArguments } from './wireProtocol.ts';

test('tool call arguments that parse as null, an array, a number or a boolean are refused with a 400', () => {
  for (const raw of ['null', '[1,2]', '42', 'true']) {
    assert.throws(() => parseToolArguments(raw), (error: unknown) => {
      assert.ok(error instanceof WalletRequestError, raw);
      assert.equal(error.status, 400, raw);
      assert.equal(error.message, `Tool call arguments are not a JSON object: ${raw}`);
      return true;
    });
  }
  assert.deepEqual(parseToolArguments('{"city":"Paris"}'), { city: 'Paris' });
});
