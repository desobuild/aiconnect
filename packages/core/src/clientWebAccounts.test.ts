import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { AiConnect } from './client.ts';
import type { ConnectionState } from './connectionState.ts';
import type { WalletLink } from './types.ts';
import type { WalletProvider } from './walletProvider.ts';
import { markWindow, SIGN_IN_WAIT_MS } from './webAccounts/signInWindow.ts';
import { WEB_ACCOUNT_KEY } from './webAccounts/webAccountStore.ts';

const GLOBALS = ['window', 'location', 'localStorage'];

// A page of the site without the wallet: nothing answers the wallet's announce request.
function pageWithoutWallet(stored: Map<string, string>): void {
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const values = {
    window: Object.assign(new EventTarget(), { localStorage }),
    location: { href: 'https://shop.example/', origin: 'https://shop.example' },
    localStorage,
  };
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
}

afterEach(() => {
  for (const name of GLOBALS) {
    delete (globalThis as Record<string, unknown>)[name];
  }
});

function settled(client: AiConnect): Promise<ConnectionState> {
  return new Promise((resolve) => {
    const unsubscribe = client.subscribe((state) => {
      if (state.status !== 'checking') {
        unsubscribe();
        resolve(state);
      }
    });
  });
}

test('without the wallet, a web account signed in on an earlier visit connects the site', async () => {
  const stored = new Map([[WEB_ACCOUNT_KEY, JSON.stringify({ account: 'openrouter', key: 'sk-or-1' })]]);
  pageWithoutWallet(stored);
  const client = new AiConnect({ openRouterModel: 'vendor/model' });
  const state = await settled(client);
  assert.equal(state.status, 'connected');
  assert.equal(state.status === 'connected' && state.account, 'openrouter');
  assert.equal(state.status === 'connected' && state.model, 'vendor/model');
  assert.deepEqual(client.webAccounts, ['openrouter']);
  await client.disconnect();
  assert.equal(client.state.status, 'noWallet');
  assert.equal(stored.has(WEB_ACCOUNT_KEY), false);
});

test('with neither the wallet nor a web account, a site key offers TensorPass before OpenRouter', async () => {
  pageWithoutWallet(new Map());
  const client = new AiConnect({ siteKey: 'tpk_site' });
  assert.deepEqual(await settled(client), { status: 'noWallet' });
  assert.deepEqual(client.webAccounts, ['tensorpass', 'openrouter']);
});

test('an expired window mark does not trap AiConnect on an unrelated ?code= URL', async () => {
  const stored = new Map<string, string>();
  pageWithoutWallet(stored);
  location.href = 'https://shop.example/?code=PROMO20';
  markWindow({ state: 'stale-state', account: 'openrouter' }, Date.now() - SIGN_IN_WAIT_MS - 1);
  const client = new AiConnect({ siteKey: 'tpk_site' });
  assert.deepEqual(await settled(client), { status: 'noWallet' });
  assert.equal(stored.has('aiconnect:sign-in-window'), false);
});

// A wallet whose status check and approval each wait until the test answers them, as when the visitor clicks
// Connect while the page still checks the wallet's status.
function slowWallet() {
  const answers: Partial<Record<'status' | 'connect', (link: WalletLink) => void>> = {};
  const wallet: WalletProvider = {
    isAIWallet: true,
    host: 'extension',
    onLink: () => () => undefined,
    request: (method) => {
      if (method === 'status' || method === 'connect') {
        return new Promise<WalletLink>((resolve) => {
          answers[method] = resolve;
        });
      }
      return Promise.resolve({ connected: false });
    },
  };
  Object.defineProperty(globalThis, 'aiwallet', { value: wallet, configurable: true, writable: true });
  return answers;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const APPROVED: WalletLink = { connected: true, providerName: 'Claude', model: 'Auto' };

// The client asked to connect while its status check is still pending.
async function connectingDuringCheck() {
  pageWithoutWallet(new Map());
  const answers = slowWallet();
  const client = new AiConnect();
  await tick();
  const connecting = client.connect();
  await tick();
  assert.equal(client.state.status, 'connecting');
  return { client, answers, connecting };
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).aiwallet;
});

test('a status check that ends during the approval leaves the connect to finish', async () => {
  const { client, answers, connecting } = await connectingDuringCheck();
  answers.status?.({ connected: false });
  await tick();
  assert.equal(client.state.status, 'connecting');
  answers.connect?.(APPROVED);
  await connecting;
  assert.equal(client.state.status, 'connected');
});

test('a status check that ends after the approval keeps the site connected', async () => {
  const { client, answers, connecting } = await connectingDuringCheck();
  answers.connect?.(APPROVED);
  await connecting;
  answers.status?.({ connected: false });
  await tick();
  assert.equal(client.state.status, 'connected');
});

test('a disconnect during the approval, then the approval, ends connected as the wallet says', async () => {
  const { client, answers, connecting } = await connectingDuringCheck();
  await client.disconnect();
  assert.equal(client.state.status, 'disconnected');
  answers.connect?.(APPROVED);
  await connecting;
  assert.equal(client.state.status, 'connected');
});
