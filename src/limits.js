/**
 * The transport limit the HTTP server accepts.
 *
 * It is a body limit, not a prompt budget: the gateway does not refuse a conversation by
 * estimating its token count before sending it.
 *
 * @module deepai-gateway/limits
 */

/*
 * Fifty megabytes was the old figure, chosen for no reason beyond "very large". A
 * gateway meant to run in a gigabyte of RAM cannot afford a handful of unauthenticated
 * callers each holding a buffer that size, and no real conversation needs it: DeepAI's
 * context window at four bytes per token is still a few megabytes. The limit is
 * about transport, so it only refuses bodies no request could carry anyway.
 */
export const REQUEST_BODY_LIMIT = '16mb';

/*
 * The callback exchange accepts one pasted address and nothing else, so it gets a limit
 * of its own. Unlike the completions surface, this route is reachable without a session -
 * it is where the session comes from - and a small body is what keeps an anonymous caller
 * from parking sixteen megabytes on the way in.
 */
export const LOGIN_BODY_LIMIT = '64kb';

/*
 * How many JSON requests may be buffering a body at once, across every route and every
 * account. A per-request limit alone caps one caller, not the process: sixteen megabytes
 * times any number of concurrent uploads is how a gigabyte of RAM disappears before a
 * single completion runs. This is deliberately a small, process-wide gate - the per-key and
 * per-account caps in the authentication layer keep one tenant from consuming it all.
 */
export const MAX_INFLIGHT_JSON_REQUESTS = 16;

/*
 * How long one upstream completion may run, from the request to its last event.
 *
 * A client that disconnects aborts its request, but a client that simply stops reading - or
 * DeepAI accepting the request and then stalling on it - held a socket and a per-key in-flight
 * slot for as long as the process lived. Sixteen such requests are the whole connection pool,
 * and every later caller queues behind them. Ten minutes is longer than any answer the app
 * produces and short enough that a stalled upstream cannot own the gateway until a restart.
 */
export const UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;
