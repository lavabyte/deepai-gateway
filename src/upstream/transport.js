import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

export function createTransport(options = {}) {
  const connections = options.connections ?? 16;
  let dispatcher;
  let proxy = null;
  if (typeof options.proxy === 'string' && options.proxy.trim() !== '') {
    const url = new URL(options.proxy.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('OUTBOUND_PROXY must be an http:// or https:// URL.');
    }
    proxy = url.toString();
    dispatcher = new ProxyAgent({ uri: proxy, connections });
  } else {
    dispatcher = new Agent({
      connections,
      pipelining: 1,
      keepAliveTimeout: 120_000,
      keepAliveMaxTimeout: 600_000,
      connectTimeout: 10_000,
    });
  }
  const fetchImpl = (url, init = {}) => undiciFetch(url, { ...init, dispatcher });
  return {
    fetch: fetchImpl,
    proxy,
    close: () => dispatcher.close(),
  };
}
