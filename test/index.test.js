import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createOpenCliHttpClient,
  openCliFetch,
  OpenCliHttpError,
} from '../src/index.js';

function createPage(cookiesByCall, calls) {
  let cookieCall = 0;
  return {
    async getCookies(options) {
      calls.push(['cookies', options]);
      const result = cookiesByCall[Math.min(cookieCall, cookiesByCall.length - 1)] ?? [];
      cookieCall += 1;
      return result;
    },
    async goto(url, options) {
      calls.push(['goto', { url, options }]);
    },
  };
}

test('adds Browser Bridge cookies to an arbitrary HTTP request', async () => {
  const calls = [];
  let receivedRequest;
  const client = createOpenCliHttpClient({
    pageFactory: async () => createPage([[{ name: 'sid', value: 'abc' }]], calls),
    fetchImpl: async (request) => {
      receivedRequest = request;
      return new Response('ok', { status: 200 });
    },
  });

  const response = await client.fetch('https://example.com/api/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test': 'yes' },
    body: JSON.stringify({ id: 1 }),
  });

  assert.equal(response.status, 200);
  assert.equal(receivedRequest.method, 'POST');
  assert.equal(receivedRequest.headers.get('cookie'), 'sid=abc');
  assert.equal(receivedRequest.headers.get('x-test'), 'yes');
  assert.deepEqual(calls, [['cookies', { url: 'https://example.com/api/items' }]]);
});

test('filters malformed cookies without exposing their values', async () => {
  let cookieHeader;
  const client = createOpenCliHttpClient({
    pageFactory: async () => createPage([[
      { name: 'valid', value: '1' },
      { name: 'bad;name', value: 'secret' },
      { name: 'newline', value: 'bad\nvalue' },
      null,
    ]], []),
    fetchImpl: async (request) => {
      cookieHeader = request.headers.get('cookie');
      return new Response(null, { status: 204 });
    },
  });

  await client.fetch('https://example.com/');
  assert.equal(cookieHeader, 'valid=1');
});

test('navigates and retries once when no cookies are initially available', async () => {
  const calls = [];
  const stages = [];
  const page = createPage([[], [{ name: 'session', value: 'ready' }]], calls);
  const client = createOpenCliHttpClient({
    session: 'integration-session',
    pageFactory: async (options) => {
      assert.deepEqual(options, { session: 'integration-session', windowMode: 'background' });
      return page;
    },
    fetchImpl: async () => new Response('ok'),
    onStage: ({ name }) => stages.push(name),
  });

  await client.fetch('https://api.example.com/data', {}, {
    cookieUrl: 'https://login.example.com/',
    navigateUrl: 'https://login.example.com/sign-in',
  });

  assert.deepEqual(calls, [
    ['cookies', { url: 'https://login.example.com/' }],
    ['goto', { url: 'https://login.example.com/sign-in', options: { waitUntil: 'none' } }],
    ['cookies', { url: 'https://login.example.com/' }],
  ]);
  assert.deepEqual(stages, ['loadOpenCli', 'readCookies', 'navigate', 'readCookiesRetry', 'request']);
});

test('throws a stable error without cookie contents when cookies are unavailable', async () => {
  const client = createOpenCliHttpClient({
    autoNavigate: false,
    pageFactory: async () => createPage([[]], []),
    fetchImpl: async () => assert.fail('fetch should not be called'),
  });

  await assert.rejects(
    client.fetch('https://example.com/private'),
    (error) => {
      assert.ok(error instanceof OpenCliHttpError);
      assert.equal(error.code, 'NO_COOKIES');
      assert.equal(error.message, 'no cookies found for https://example.com');
      return true;
    },
  );
});

test('rejects non-HTTP URLs before loading OpenCLI', async () => {
  let pageLoaded = false;
  const client = createOpenCliHttpClient({
    pageFactory: async () => {
      pageLoaded = true;
      return createPage([[]], []);
    },
    fetchImpl: async () => new Response(),
  });

  await assert.rejects(client.fetch('file:///tmp/private'), { code: 'INVALID_PROTOCOL' });
  assert.equal(pageLoaded, false);
});

test('supports the one-shot openCliFetch API', async () => {
  let called = false;
  const response = await openCliFetch('http://localhost:8080/health', undefined, {
    pageFactory: async () => createPage([[{ name: 'local', value: 'yes' }]], []),
    fetchImpl: async () => {
      called = true;
      return new Response('healthy');
    },
  });

  assert.equal(called, true);
  assert.equal(await response.text(), 'healthy');
});
