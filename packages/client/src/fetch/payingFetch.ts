/**
 * payingFetch: an auto-paying fetch wrapper.
 *
 * One 402 handler covers two protocols. L402 was here first and is
 * unchanged; the Payment authentication scheme is dispatched to when the
 * server's WWW-Authenticate carries a Payment challenge, which is how a
 * seller that speaks both gets to offer both on the same response.
 *
 * Flow:
 * 1. Attach whatever credential is already paid for: an L402 token, a
 *    Payment credential, or a session bearer.
 * 2. Fetch.
 * 3. On a 402, dispatch on the scheme the server offered.
 * 4. Assert policy, pay once, store the credential, retry exactly once.
 *
 * The two disciplines that carry across both protocols are the ones worth
 * stating: at most one payment per call, and exactly one retry after it.
 * Whatever the retry returns is what the caller gets, 402 included. A
 * client that pays again when the paid request is refused has built a loop
 * with a wallet attached.
 */

import type { BuyerPolicy, InvoicePayer } from "@lightninglabs/aperture-core";
import { splitChallenges } from "@lightninglabs/aperture-core/mpp";
import { paymentHashFromPreimage } from "@lightninglabs/aperture-core/util";
import { parse402Response, type L402Challenge } from "../challenge/parse402.js";
import { requireBoundedAmount } from "../challenge/amountSafety.js";
import {
  TokenCache,
  type CachedToken,
  type TokenStore,
} from "../cache/tokenCache.js";
import { ReceiptCache, type ReceiptStore } from "../cache/receiptCache.js";
import {
  CredentialCache,
  type CredentialStore,
} from "../cache/credentialCache.js";
import type { SessionStore, SessionRecord } from "../cache/sessionStore.js";
import { paymentChallengesFromHeaders } from "../mpp/challenge.js";
import { runPaymentFlow } from "../mpp/flow.js";
import {
  SessionManager,
  type CloseOutcome,
  type ReturnInvoiceMinter,
  type SessionPresentation,
  type SessionRequestSender,
} from "../mpp/sessionManager.js";
import {
  attachAuthorization,
  attachL402Header,
  ensureIdempotencyKey,
} from "./retry.js";

/** Configuration for the Payment authentication scheme half of the loop. */
export interface MppConfig {
  /**
   * Which intents to take, most wanted first. A session amortizes the
   * wallet round trip across many requests, so it is preferred when the
   * server offers one and the wallet can mint the refund invoice a session
   * needs.
   */
  intents?: readonly string[];

  /**
   * Where open sessions live. Defaults to a process-local cache, which
   * loses every open deposit on restart; inject a durable store so the
   * refunds stay reachable.
   */
  sessionStore?: SessionStore;

  /**
   * Storage for paid Payment credentials. Defaults to a process-local
   * cache. Its job is to keep a retry that throws after the money moved
   * from turning into a second payment on the next attempt.
   */
  credentialCache?: CredentialStore;

  /** Wallet capability for minting the session's refund invoice. */
  returnInvoiceMinter?: ReturnInvoiceMinter;

  /**
   * Open sessions even when there is no way to mint a return invoice,
   * forfeiting the unspent deposit at close. Off by default; without a
   * minter, session offers are declined and a charge offer is taken
   * instead.
   */
  allowSessionWithoutRefund?: boolean;

  /** Reported when a receipt disagrees with what the client paid for. */
  onReceiptMismatch?: (mismatch: {
    receipt: { reference: string; challengeId?: string };
    reasons: string[];
  }) => void;
}

export interface PayingFetchConfig {
  payer: InvoicePayer;

  /**
   * Storage for paid L402 tokens. Defaults to a process-local in-memory
   * cache; inject a durable implementation so paid bundles survive process
   * restarts instead of being re-purchased.
   */
  tokenCache?: TokenStore;

  /**
   * Sink for payment receipts. Defaults to a process-local in-memory cache;
   * inject a durable ledger for a spend audit trail.
   */
  receiptCache?: ReceiptStore;

  buyerPolicy?: BuyerPolicy;

  /** Settings for the Payment authentication scheme. */
  mpp?: MppConfig;
}

export type PayingFetchInit = RequestInit & {
  /** Override the route ID for cache key computation. */
  routeId?: string;
};

/**
 * A paying fetch, plus the session handles a caller needs on the way out.
 *
 * Sessions are the one piece of this client that owns money after a request
 * finishes, so they are reachable rather than hidden: a process that exits
 * without closing its sessions leaves the unspent deposits with the seller
 * until the server's idle timeout decides what to do with them.
 */
export interface PayingFetch {
  (input: RequestInfo | URL, init?: PayingFetchInit): Promise<Response>;

  /** The session state machine, for callers that manage sessions directly. */
  sessions: SessionManager;

  /**
   * Close every open session and collect the refunds.
   *
   * The default sender issues a bodyless GET to the URL each session was
   * opened against, carrying the close credential. Which request a server
   * expects a close on is the least settled part of the session draft, so
   * `send` is here as the escape hatch: pass one if the seller wants
   * something else.
   */
  closeSessions(send?: SessionRequestSender): Promise<CloseOutcome[]>;
}

/**
 * Create a paying fetch that auto-handles L402 and Payment challenges.
 */
export function createPayingFetch(config: PayingFetchConfig): PayingFetch {
  const tokenCache = config.tokenCache ?? new TokenCache();
  const receiptCache = config.receiptCache ?? new ReceiptCache();
  const credentialCache = config.mpp?.credentialCache ?? new CredentialCache();
  const inFlightTokens: InFlightTokens = new Map();

  const sessions = new SessionManager({
    payer: config.payer,
    ...(config.mpp?.sessionStore === undefined
      ? {}
      : { store: config.mpp.sessionStore }),
    ...(config.mpp?.returnInvoiceMinter === undefined
      ? {}
      : { minter: config.mpp.returnInvoiceMinter }),
    receiptStore: receiptCache,
    ...(config.buyerPolicy === undefined
      ? {}
      : { buyerPolicy: config.buyerPolicy }),
    ...(config.mpp?.allowSessionWithoutRefund === undefined
      ? {}
      : { allowSessionWithoutRefund: config.mpp.allowSessionWithoutRefund }),
    ...(config.mpp?.onReceiptMismatch === undefined
      ? {}
      : { onReceiptMismatch: config.mpp.onReceiptMismatch }),
  });

  const payingFetch = async function payingFetch(
    input: RequestInfo | URL,
    init?: PayingFetchInit,
  ): Promise<Response> {
    const incoming = new Request(input, init);

    // Buffer the request body once up front. A Request body is a one-shot
    // stream: after the first fetch consumes it, the paid retry could not
    // re-send it. Every request below is rebuilt from these bytes so the
    // first attempt and the paid retry send identical payloads.
    const bodyBytes =
      incoming.body === null ? null : await incoming.arrayBuffer();

    // Carry the caller's request-shaping fields (notably the AbortSignal)
    // onto every rebuilt request. Without the signal a caller aborting
    // mid-stream would not cancel the fetch, and the wallet could pay for
    // an abandoned request.
    let request = new Request(incoming.url, {
      method: incoming.method,
      headers: incoming.headers,
      body: bodyBytes ?? undefined,
      redirect: incoming.redirect,
      signal: incoming.signal,
      credentials: incoming.credentials,
      mode: incoming.mode,
      cache: incoming.cache,
      integrity: incoming.integrity,
      keepalive: incoming.keepalive,
    });
    request = ensureIdempotencyKey(request, bodyBytes);

    // Key credentials by the full origin (scheme://host[:port]), not the
    // bare hostname: two proxies on different ports of the same host mint
    // unrelated credentials, and a plaintext origin must never share one
    // with a TLS origin.
    const url = new URL(request.url);
    const routeId = init?.routeId ?? url.pathname;
    const cacheKey = TokenCache.cacheKey(url.origin, routeId, request.method);

    const assertNotAborted = (): void => {
      if (request.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
    };

    // Step 1: Attach whatever this client has already paid for.
    const attached = await attachExistingCredential({
      request,
      bodyBytes,
      cacheKey,
      tokenCache,
      credentialCache,
      sessions,
      origin: url.origin,
    });

    // Step 2: First fetch. A session presentation's outcome goes back to
    // the session manager whatever it was: a served bearer draws the
    // balance estimate down, a served handshake retires itself, and a fetch
    // that threw reports null so the handshake stays owed rather than being
    // treated as answered.
    let firstResponse: Response;
    try {
      firstResponse = await fetch(attached.request);
    } catch (err) {
      if (attached.presentation !== null) {
        await sessions.reportPresentation(attached.presentation, null);
      }
      throw err;
    }
    if (attached.presentation !== null) {
      await sessions.reportPresentation(attached.presentation, firstResponse);
    }

    if (firstResponse.status !== 402) {
      return firstResponse;
    }

    // A cached credential the server just refused is spent, or bound to a
    // challenge that is gone. Dropping it costs nothing, and keeping it
    // would spend a wasted round trip on every later request to this route,
    // since a credential the server never gave an expiry for has nothing to
    // age it out.
    if (attached.fromCredentialCache) {
      await credentialCache.delete(cacheKey);
    }

    // Step 3: Dispatch on the scheme the server offered. This reads only
    // headers, because a 402 body can be read once and whoever handles the
    // challenge is the one who needs it.
    const paymentChallenges = paymentChallengesFromHeaders(firstResponse);
    if (paymentChallenges.length > 0) {
      const result = await runPaymentFlow(
        {
          payer: config.payer,
          sessions,
          credentialCache,
          receiptStore: receiptCache,
          ...(config.buyerPolicy === undefined
            ? {}
            : { buyerPolicy: config.buyerPolicy }),
          intents: config.mpp?.intents ?? ["session", "charge"],
          ...(config.mpp?.onReceiptMismatch === undefined
            ? {}
            : { onReceiptMismatch: config.mpp.onReceiptMismatch }),
        },
        {
          challenges: paymentChallenges,
          response: firstResponse,
          url: request.url,
          origin: url.origin,
          credentialKey: cacheKey,
          attemptedSession: attached.session,
          attemptedAction: attached.presentation?.action ?? null,
          retry: async (authorization: string) =>
            fetch(attachAuthorization(request, authorization, bodyBytes)),
          assertNotAborted,
        },
      );

      // The flow handing the original 402 straight back means it declined
      // every Payment offer without paying or retrying, which is what a
      // buyer pinned to L402 through an empty intents list looks like. A
      // merged header that also carries an L402 challenge still has that
      // door open, and a buyer configured away from the Payment scheme
      // should walk through it rather than surface a 402 it was equipped
      // to satisfy.
      if (result !== firstResponse || !carriesL402Challenge(firstResponse)) {
        return result;
      }
    }

    // A session credential that the server answered with something other
    // than a Payment challenge tells us nothing about the session, so the
    // response goes back as-is rather than being guessed at.
    return runL402Flow({
      config,
      request,
      url,
      bodyBytes,
      cacheKey,
      tokenCache,
      receiptCache,
      inFlightTokens,
      refusedToken: attached.token,
      response: firstResponse,
      assertNotAborted,
    });
  } as PayingFetch;

  payingFetch.sessions = sessions;
  payingFetch.closeSessions = async (
    send?: SessionRequestSender,
  ): Promise<CloseOutcome[]> =>
    sessions.closeAll(
      send ??
        (async ({ url: closeUrl, authorization }) =>
          fetch(
            new Request(closeUrl, {
              method: "GET",
              // An empty authorization is the unauthenticated probe a close
              // uses to draw a fresh challenge; it must go out with no
              // Authorization header at all.
              headers:
                authorization === "" ? {} : { Authorization: authorization },
            }),
          )),
    );

  return payingFetch;
}

/**
 * Whether a 402's WWW-Authenticate carries an L402 challenge the legacy
 * flow can act on. Both spellings of the scheme count, and the challenge
 * must actually carry the macaroon and invoice the flow needs, so a bare
 * scheme token does not send the request into a parser that will throw.
 */
function carriesL402Challenge(response: Response): boolean {
  const header = response.headers.get("WWW-Authenticate") ?? "";
  if (header === "") return false;

  return splitChallenges(header).some((challenge) => {
    const scheme = challenge.scheme.toLowerCase();
    return (
      (scheme === "l402" || scheme === "lsat") &&
      typeof challenge.params.macaroon === "string" &&
      typeof challenge.params.invoice === "string"
    );
  });
}

/** What `attachExistingCredential` decided to present, and on what. */
interface AttachedCredential {
  request: Request;

  /**
   * The session whose credential was attached, or null when something else
   * was. Only a request that actually carried a session credential can have
   * that credential refused, so the rest of the loop reads this rather than
   * merely whether a session exists.
   */
  session: SessionRecord | null;

  /**
   * The session presentation the request carries, when it carries one. Its
   * outcome must go back through `sessions.reportPresentation`, because
   * that is where a served handshake retires itself and a served bearer
   * draws the balance estimate down.
   */
  presentation: SessionPresentation | null;

  /** Whether the credential came out of the paid-credential cache. */
  fromCredentialCache: boolean;

  /** The L402 token the request carries, when it carries one. */
  token: CachedToken | null;
}

/**
 * Attach the credential this client already holds for a request, if any.
 *
 * Only one Authorization header can be sent, so the order is most specific
 * first: a credential paid for this exact origin, route, and method beats a
 * session bearer, which is scoped to the whole origin and was found by
 * guessing at the realm. Preferring the session would mean an origin that
 * serves both protocols could present a bearer credential on a route it has
 * a paid L402 token for, get refused, and buy the token a second time.
 */
async function attachExistingCredential(input: {
  request: Request;
  bodyBytes: ArrayBuffer | null;
  cacheKey: string;
  tokenCache: TokenStore;
  credentialCache: CredentialStore;
  sessions: SessionManager;
  origin: string;
}): Promise<AttachedCredential> {
  const paid = await input.credentialCache.get(input.cacheKey);
  if (paid !== null && paid !== undefined) {
    return {
      request: attachAuthorization(
        input.request,
        paid.authorization,
        input.bodyBytes,
      ),
      session: null,
      presentation: null,
      fromCredentialCache: true,
      token: null,
    };
  }

  const token = await input.tokenCache.get(input.cacheKey);
  if (token !== null && token !== undefined) {
    return {
      request: attachL402Header(
        input.request,
        token.macaroonB64,
        token.preimageHex,
        input.bodyBytes,
      ),
      session: null,
      presentation: null,
      fromCredentialCache: false,
      token,
    };
  }

  const session = await input.sessions.findForOrigin(input.origin);
  if (session !== null) {
    const presentation = await input.sessions.credentialForRequest(session);
    return {
      request: attachAuthorization(
        input.request,
        presentation.authorization,
        input.bodyBytes,
      ),
      session,
      presentation,
      fromCredentialCache: false,
      token: null,
    };
  }

  return {
    request: input.request,
    session: null,
    presentation: null,
    fromCredentialCache: false,
    token: null,
  };
}

/**
 * L402 purchases in flight, keyed by token cache key. A purchase resolves to
 * null when the request making it was aborted before any money moved.
 */
type InFlightTokens = Map<string, Promise<CachedToken | null>>;

interface L402FlowInput {
  config: PayingFetchConfig;
  request: Request;
  url: URL;
  bodyBytes: ArrayBuffer | null;
  cacheKey: string;
  tokenCache: TokenStore;
  receiptCache: ReceiptStore;
  inFlightTokens: InFlightTokens;

  /** The cached token the server just refused, when one was attached. */
  refusedToken: CachedToken | null;

  response: Response;
  assertNotAborted: () => void;
}

/**
 * The L402 buyer loop: get a token for the challenge and retry once with it.
 *
 * Requests that need a token for the same cache key at the same time share
 * one payment. Whatever the retry returns is what the caller gets, whether
 * or not this request was the one that paid.
 */
async function runL402Flow(input: L402FlowInput): Promise<Response> {
  const challenge = await parse402Response(input.response);

  let token: CachedToken | null = null;
  while (token === null) {
    const inFlight = input.inFlightTokens.get(input.cacheKey);
    if (inFlight !== undefined) {
      // An error from the shared purchase is this request's error too. The
      // payment may still settle, so paying another invoice is not safe. A
      // null means the paying request was aborted first, so go round again.
      token = await inFlight;
      continue;
    }

    const purchase = obtainToken(input, challenge).finally(() => {
      input.inFlightTokens.delete(input.cacheKey);
    });
    input.inFlightTokens.set(input.cacheKey, purchase);

    token = await purchase;
    if (token === null) input.assertNotAborted();
  }

  return fetch(
    attachL402Header(
      input.request,
      token.macaroonB64,
      token.preimageHex,
      input.bodyBytes,
    ),
  );
}

/**
 * Return a token bought since this request read the cache, or pay for one.
 *
 * The cache is read again because a purchase can start and finish while this
 * request's 402 is still on the way. The token the server just refused does
 * not count: that one has to be replaced.
 */
async function obtainToken(
  input: L402FlowInput,
  challenge: L402Challenge,
): Promise<CachedToken | null> {
  const cached = await input.tokenCache.get(input.cacheKey);
  if (
    cached !== null &&
    cached !== undefined &&
    (cached.macaroonB64 !== input.refusedToken?.macaroonB64 ||
      cached.preimageHex !== input.refusedToken.preimageHex)
  ) {
    return cached;
  }

  return payForToken(input, challenge);
}

/**
 * Pay the challenge's invoice, then record the receipt and cache the token.
 * Returns null, with nothing spent, when the caller has already aborted.
 */
async function payForToken(
  input: L402FlowInput,
  challenge: L402Challenge,
): Promise<CachedToken | null> {
  const { config, request, tokenCache, receiptCache } = input;

  // Refuse to pay any invoice whose outflow cannot be bounded, whether
  // because the amount would not decode or because the invoice carries no
  // amount at all. Either way the seller could name its price after the
  // fact, so neither is passed to the budget policy as a free payment.
  const amountSat = requireBoundedAmount(challenge.amountSat, "L402 challenge");

  if (config.buyerPolicy) {
    await config.buyerPolicy.assertAllowed({
      url: request.url,
      host: input.url.hostname,
      amountSat,
      routeId: challenge.routeId || undefined,
    });
  }

  // Re-check the abort signal: the caller may have aborted while the policy
  // was resolving, and the wallet must not spend on a request that has
  // already been abandoned. This is a null rather than a throw because the
  // abort belongs to this caller, not to the requests waiting on it.
  if (request.signal.aborted) return null;

  const payment = await config.payer.payInvoice({
    invoice: challenge.invoice,
    amountSat,
    challengeId: challenge.challengeId,
  });

  // Record the receipt and cache the token. Both happen before the retry:
  // money has already moved, so a retry that throws must not lose the
  // credential or the record of the spend. The payment hash is derived from
  // the preimage itself (sha256(preimage) == payment_hash), making every
  // receipt a self-contained proof of payment.
  //
  // The two writes are independent and neither may abort the request: the
  // credential is in hand, so serving the response the user paid for beats
  // failing on a durable-store error. A failed write degrades to at worst
  // re-purchasing one bundle (token) or a gap in the local ledger
  // (receipt), both bounded; failing here would waste the whole payment.
  const token: CachedToken = {
    macaroonB64: challenge.macaroon,
    preimageHex: payment.preimageHex,
    expiresAt: challenge.expiresAt,
  };

  // Derive the payment hash outside the receipt write, so a malformed
  // preimage from a buggy payer cannot take the whole receipt down with it:
  // a spend record with an empty hash still beats no record at all.
  let paymentHash = "";
  try {
    paymentHash = await paymentHashFromPreimage(payment.preimageHex);
  } catch (err) {
    console.warn("payingFetch: unhashable payment preimage:", err);
  }

  const writes = await Promise.allSettled([
    (async () =>
      receiptCache.store({
        paymentHash,
        amountSat,
        paidSat: payment.amountPaidSat,
        invoice: challenge.invoice,
        preimageHex: payment.preimageHex,
        url: request.url,
        timestamp: new Date().toISOString(),
      }))(),
    (async () => tokenCache.put(input.cacheKey, token))(),
  ]);
  for (const write of writes) {
    if (write.status === "rejected") {
      console.warn("payingFetch: post-payment store failed:", write.reason);
    }
  }

  return token;
}
