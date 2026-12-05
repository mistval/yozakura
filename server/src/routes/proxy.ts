import express, { type Router } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent, fetch, type RequestInit, Headers } from 'undici';

const PROXY_REFERER_HEADER = 'x-proxy-referer';

const EXCLUDED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'referer',
  'x-target-url',
  'origin',
  PROXY_REFERER_HEADER,
]);

const EXCLUDED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

const undiciAgent = new Agent({
  headersTimeout: 2147483647,
  bodyTimeout: 2147483647,
});

export default function proxyRouter(): Router {
  const router = express.Router();

  router.all('/proxy/fetch', async (req, res) => {
    const upstreamAbortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        upstreamAbortController.abort();
      }
    });

    try {
      const targetUrl = req.headers['x-target-url'];
      if (!targetUrl || typeof targetUrl !== 'string') {
        res.status(400).json({ error: 'Missing X-Target-URL header' });
        return;
      }

      const requestHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (!EXCLUDED_REQUEST_HEADERS.has(name.toLowerCase()) && typeof value === 'string') {
          requestHeaders[name] = value;
        }
      }

      const proxyReferer = req.headers[PROXY_REFERER_HEADER];
      if (typeof proxyReferer === 'string' && proxyReferer.trim()) {
        requestHeaders['referer'] = proxyReferer.trim();
      }

      const method = req.method.toUpperCase();
      const canHaveBody = method !== 'GET' && method !== 'HEAD';

      const requestInit: RequestInit = {
        method,
        headers: new Headers(requestHeaders),
        signal: upstreamAbortController.signal,
        dispatcher: undiciAgent,
      };

      if (canHaveBody) {
        requestInit.body = Readable.toWeb(req) as ReadableStream;
        requestInit.duplex = 'half';
      }

      const response = await fetch(targetUrl, requestInit);

      res.status(response.status);
      for (const [name, value] of response.headers.entries()) {
        if (!EXCLUDED_RESPONSE_HEADERS.has(name.toLowerCase())) {
          res.setHeader(name, value);
        }
      }

      if (!response.body) {
        res.end();
        return;
      }

      await pipeline(Readable.fromWeb(response.body), res);
    } catch (error) {
      if (res.headersSent || res.writableEnded) {
        res.end();
        return;
      }

      res.status(502).json({ error: 'Upstream request failed', details: (error as Error).message });
    }
  });

  return router;
}
