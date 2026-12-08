// A site's connection to the visitor's AI, through the AI Wallet extension that holds the visitor's
// accounts. The site asks the wallet to connect, and the wallet asks the visitor the first time;
// the site then chats through the wallet, which answers with the account the visitor picked for
// this site. The site never sees a credential. A site the visitor approved connects on its own on
// later visits, and its state follows the account the visitor picks for it in the wallet.
// On Android, Chrome and the other Chromium browsers reach the wallet through the TensorPass app on the phone,
// over the local connection the visitor starts with `handOverToApp` (localConnection/localConnection.ts).
// In a browser without the wallet, the visitor can sign in on the page to OpenRouter, or to TensorPass's
// plan when the site gave its site key (see webAccounts/webAccountSource.ts). The credential of such an
// account lives in the site's own storage, where the site's scripts can read it.
// `fetch` lets the AI SDK a site already uses answer through the same connection.

import type { ConnectionState } from './connectionState.ts';
import type { Dictation } from './dictation.ts';
import { failureCodeOf } from './failures.ts';
import type { ChatRequest, ChatResponse, ProviderSession, WalletLink } from './types.ts';
import { findWallet, presentWallet, walletHostOf, WalletRequestError } from './walletProvider.ts';
import type { ChatEvent, WalletChatParams, WalletHost, WalletProvider, WalletRefusal } from './walletProvider.ts';
import { visitorBrowser, walletInstallUrl } from './visitorBrowser.ts';
import type { VisitorBrowser } from './visitorBrowser.ts';
import { WebAccountSource } from './webAccounts/webAccountSource.ts';
import type { WebAccountOptions } from './webAccounts/webAccountSource.ts';
import type { PlanAccess } from './webAccounts/tensorPassPlan.ts';
import type { WebAccountId } from './webAccounts/webAccountStore.ts';
import { localConnection } from './localConnection/localConnection.ts';
import { visitorWalletRoute } from './walletRoute.ts';
import type { WalletRoute } from './walletRoute.ts';
import { createWalletFetch } from './wireProtocols/walletFetch.ts';
import type { WalletFetch } from './wireProtocols/walletFetch.ts';

export type { ConnectionState, WebSignInFailure } from './connectionState.ts';

// What a site sets on its client: its TensorPass site key, which offers the TensorPass plan's sign in to a
// visitor without the wallet, and the models the web accounts answer with.
export type AiConnectOptions = WebAccountOptions;

// The options an OpenAI or Anthropic SDK client takes to answer through the wallet. The SDKs
// require an API key; the wallet never reads it, and the browser guard they keep for real keys
// does not apply, since none reaches the page.
export interface SdkOptions {
  apiKey: string;
  fetch: WalletFetch;
  dangerouslyAllowBrowser: true;
}

type Listener = (state: ConnectionState) => void;

const SDK_API_KEY = 'aiwallet';

// The states a request waits through before it knows whether the site is connected.
const SETTLING = new Set<ConnectionState['status']>(['checking', 'connecting', 'signingIn']);

const NOT_CONNECTED: Record<string, string> = {
  noWallet: 'AI Wallet is not installed in this browser, and no account is signed in on this site',
  disconnected: 'AI Wallet is not connected on this site',
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const REFUSALS = new Set<unknown>(['declined', 'closed', 'interrupted'] satisfies WalletRefusal[]);

// The error state of a connection that did not go through, with the reason and the code the wallet gave.
// The error comes from the wallet's own copy of `WalletRequestError`, so both are read as fields.
function connectError(error: unknown): ConnectionState {
  const reason = (error as { reason?: unknown } | null)?.reason;
  const code = failureCodeOf(error);
  return {
    status: 'error',
    message: errorMessage(error),
    ...(REFUSALS.has(reason) ? { reason: reason as WalletRefusal } : {}),
    ...(code ? { code } : {}),
  };
}

// Hands each event the wallet streams to the request's hook for it.
function chatListener(request: ChatRequest): (event: ChatEvent) => void {
  return (event) => {
    if (event.kind === 'start') {
      request.onStart?.({ providerName: event.providerName, model: event.model });
    } else {
      request.onText?.(event.delta);
    }
  };
}

function walletSession(wallet: WalletProvider, link: Extract<WalletLink, { connected: true }>): ProviderSession {
  return {
    providerId: 'aiwallet',
    model: link.model ?? '',
    chat: async (request) => {
      const params: WalletChatParams = { messages: request.messages, tools: request.tools, options: request.options };
      return (await wallet.request('chat', params, chatListener(request), request.signal)) as ChatResponse;
    },
  };
}

// The wallet's dictation for the account that answers, when the account has a transcription service.
function walletDictation(wallet: WalletProvider, link: Extract<WalletLink, { connected: true }>): Dictation | null {
  if (!wallet.dictate || !link.dictation || link.dictation === 'none') {
    return null;
  }
  return { mode: link.dictation, start: wallet.dictate.bind(wallet) };
}

export class AiConnect {
  // The visitor's browser, which names the install button.
  get browser(): VisitorBrowser {
    return visitorBrowser();
  }

  // Where a visitor without the wallet adds it to this browser, its store listing or the wallet's page, for
  // the connect window's link.
  get installUrl(): string {
    return walletInstallUrl(this.browser);
  }

  // Where a visitor without the wallet gets it on this device: the browser's install page, on an iPhone the AI
  // Wallet app, reached from Safari or by handing the page over from another browser, and on Android the
  // TensorPass app, which `handOverToApp` opens.
  get walletRoute(): WalletRoute {
    return visitorWalletRoute();
  }

  // Use TensorPass, on Android: opens the TensorPass app with a new session for this tab. Once the visitor is
  // back, the page connects to the app and the state follows the wallet the app answers with. Call it from
  // the visitor's click, since the browser opens an app only from one.
  async handOverToApp(): Promise<void> {
    const connection = localConnection();
    if (connection) {
      window.location.assign(await connection.handOver(window.location.href));
    }
  }

  // A `fetch` for the AI SDKs: it answers their requests through the wallet, in their own protocol.
  readonly fetch: WalletFetch = createWalletFetch(() => this.connectedSession());
  readonly sdkOptions: SdkOptions = { apiKey: SDK_API_KEY, fetch: this.fetch, dangerouslyAllowBrowser: true };
  private readonly listeners = new Set<Listener>();
  private current: ConnectionState = { status: 'checking' };
  private wallet: Promise<WalletProvider | null> | null = null;
  // The wallet once found, kept before the state it brings is set, so `walletHost` changes with that state.
  private foundWallet: WalletProvider | null = null;
  private readonly web: WebAccountSource;
  // Set once the page knows the wallet is missing: the web accounts then make the state.
  private walletMissing = false;

  constructor(options: AiConnectOptions = {}) {
    this.web = new WebAccountSource({ options, onChange: () => this.webChanged() });
    // A client built during a server render stays in the checking state, and so does a sign in's popup,
    // which hands its answer to the page that opened it and closes.
    if (typeof window !== 'undefined' && this.web.takeCallback() !== 'window') {
      localConnection()?.watch(window);
      window.addEventListener('aiwallet:announce', (event) => {
        this.walletArrived((event as CustomEvent<WalletProvider>).detail);
      });
      this.reconnect();
    }
  }

  // The accounts a visitor without the wallet can sign in to on this site: TensorPass with a site key,
  // then OpenRouter.
  get webAccounts(): WebAccountId[] {
    return this.web.ids;
  }

  // Signs the visitor in to a web account in a popup, or in the page where the browser blocks popups. Call
  // it from the visitor's click. The state goes through `signingIn` to `connected`, or back to `noWallet`
  // with the reason the sign in failed.
  signIn(account: WebAccountId): Promise<void> {
    return this.web.signIn(account);
  }

  cancelSignIn(): void {
    this.web.cancel();
  }

  // The TensorPass plan of the web account that answers, for the chat's offer to subscribe when the account
  // has no plan yet; null for any other account.
  planAccess(): PlanAccess | null {
    return this.web.planAccess();
  }

  // Removes the web account's credential from the site's storage, and ends a TensorPass sign in.
  signOut(): Promise<void> {
    return this.web.signOut();
  }

  get state(): ConnectionState {
    return this.current;
  }

  // Where the visitor's wallet runs: 'app' in the browser of the TensorPass app, 'local' in another browser of
  // the phone the app answers over the local connection, 'extension' in a browser extension, null while no
  // wallet is known. A wallet the page holds on load is known at once; one that
  // announces itself later is known when the state leaves `checking`, so a listener of the state reads it.
  get walletHost(): WalletHost | null {
    return walletHostOf(this.foundWallet ?? presentWallet());
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Asks the wallet to let this site use the visitor's AI. The wallet asks the visitor the first time.
  async connect(): Promise<void> {
    const wallet = await this.findWallet();
    if (!wallet) {
      this.walletGone();
      return;
    }
    this.setState({ status: 'connecting' });
    try {
      this.apply(wallet, (await wallet.request('connect')) as WalletLink);
    } catch (error) {
      this.setState(connectError(error));
    }
  }

  // Disconnects the wallet from this site, or signs the visitor out of the web account that answers.
  async disconnect(): Promise<void> {
    if (this.current.status === 'connected' && this.current.account) {
      await this.signOut();
      return;
    }
    const wallet = await this.findWallet();
    await wallet?.request('disconnect');
    if (wallet) {
      this.setState({ status: 'disconnected' });
    } else {
      this.walletGone();
    }
  }

  // The session of the connected site, once the status check or the visitor's approval is over.
  private async connectedSession(): Promise<ProviderSession> {
    if (typeof window === 'undefined') {
      throw new WalletRequestError('AI Wallet answers in the browser only', 401);
    }
    const state = await this.settled();
    if (state.status === 'connected') {
      return state.session;
    }
    if (state.status === 'error') {
      throw new WalletRequestError(state.message, 401, state.reason, state.code ?? 'site_not_connected');
    }
    throw new WalletRequestError(NOT_CONNECTED[state.status], 401, undefined, 'site_not_connected');
  }

  private settled(): Promise<ConnectionState> {
    if (!SETTLING.has(this.current.status)) {
      return Promise.resolve(this.current);
    }
    return new Promise((resolve) => {
      const unsubscribe = this.subscribe((state) => {
        if (!SETTLING.has(state.status)) {
          unsubscribe();
          resolve(state);
        }
      });
    });
  }

  // The wallet the page announces, or the one the TensorPass app answers with when this tab holds a session.
  private findWallet(): Promise<WalletProvider | null> {
    this.wallet ??= findWallet()
      .then(async (wallet) => wallet ?? await localConnection()?.connect() ?? null)
      .then((wallet) => wallet && this.adopt(wallet));
    return this.wallet;
  }

  private adopt(wallet: WalletProvider): WalletProvider {
    this.foundWallet = wallet;
    wallet.onLink((link) => this.apply(wallet, link));
    return wallet;
  }

  // A wallet that announces itself once the page settled without one, as the TensorPass app's does when the
  // visitor comes back to Chrome from it, becomes the page's wallet.
  private walletArrived(wallet: WalletProvider | null | undefined): void {
    if (!wallet?.isAIWallet || !this.walletMissing || this.current.status !== 'noWallet') {
      return;
    }
    this.walletMissing = false;
    this.wallet = Promise.resolve(this.adopt(wallet));
    void this.reconnect();
  }

  // A site the visitor already approved connects without asking anything.
  private async reconnect(): Promise<void> {
    const wallet = await this.findWallet();
    if (!wallet) {
      this.walletGone();
      return;
    }
    // A connect, a disconnect or a link notice during the check sets a newer state, which the check's answer
    // must not overwrite.
    const checked = this.current;
    const link = await wallet.request('status').catch((): WalletLink => ({ connected: false }));
    if (this.current === checked) {
      this.apply(wallet, link as WalletLink);
    }
  }

  private walletGone(): void {
    this.walletMissing = true;
    this.setState(this.web.state());
  }

  private webChanged(): void {
    if (this.walletMissing) {
      this.setState(this.web.state());
    }
  }

  private apply(wallet: WalletProvider, link: WalletLink): void {
    if (!link.connected) {
      this.setState({ status: 'disconnected' });
      return;
    }
    const dictation = walletDictation(wallet, link);
    this.setState({
      status: 'connected',
      providerName: link.providerName,
      model: link.model,
      session: walletSession(wallet, link),
      ...(link.reads ? { reads: link.reads } : {}),
      ...(dictation ? { dictation } : {}),
    });
  }

  private setState(state: ConnectionState): void {
    this.current = state;
    for (const listener of this.listeners) {
      listener(state);
    }
  }
}
