const DEFAULT_SESSION = 'agent-open-cli-http-util';

export class OpenCliHttpError extends Error {
  constructor(message, { code = 'OPENCLI_HTTP_ERROR', cause } = {}) {
    super(message, { cause });
    this.name = 'OpenCliHttpError';
    this.code = code;
  }
}

function toHttpUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new OpenCliHttpError(`${label} must be a valid absolute URL`, {
      code: 'INVALID_URL',
      cause,
    });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OpenCliHttpError(`${label} must use http: or https:`, {
      code: 'INVALID_PROTOCOL',
    });
  }
  return url;
}

function requestUrl(input) {
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  return String(input);
}

function buildCookieHeader(cookies) {
  if (!Array.isArray(cookies)) return '';
  return cookies
    .filter((cookie) => cookie && typeof cookie.name === 'string' && typeof cookie.value === 'string')
    .filter((cookie) => cookie.name && !/[;\r\n]/.test(cookie.name) && !/[\r\n]/.test(cookie.value))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

async function emitStage(onStage, name, operation) {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    if (typeof onStage === 'function') {
      await onStage({ name, durationMs: Math.round((performance.now() - startedAt) * 10) / 10 });
    }
  }
}

async function defaultPageFactory({ session, windowMode }) {
  let Page;
  try {
    ({ Page } = await import('@jackwener/opencli/browser/page'));
  } catch (cause) {
    throw new OpenCliHttpError('cannot load @jackwener/opencli/browser/page', {
      code: 'OPENCLI_NOT_AVAILABLE',
      cause,
    });
  }
  if (typeof Page !== 'function') {
    throw new OpenCliHttpError('@jackwener/opencli/browser/page does not export Page', {
      code: 'OPENCLI_INVALID_EXPORT',
    });
  }
  return new Page(session, undefined, undefined, windowMode);
}

/**
 * Create a reusable HTTP client that authenticates requests with cookies from
 * the OpenCLI Browser Bridge.
 */
export function createOpenCliHttpClient({
  session = DEFAULT_SESSION,
  windowMode = 'background',
  autoNavigate = true,
  cookieUrl,
  navigateUrl,
  pageFactory = defaultPageFactory,
  fetchImpl = globalThis.fetch,
  onStage,
} = {}) {
  if (typeof session !== 'string' || !session.trim()) {
    throw new OpenCliHttpError('session must be a non-empty string', { code: 'INVALID_SESSION' });
  }
  if (typeof pageFactory !== 'function') {
    throw new OpenCliHttpError('pageFactory must be a function', { code: 'INVALID_PAGE_FACTORY' });
  }
  if (typeof fetchImpl !== 'function') {
    throw new OpenCliHttpError('fetch is not available; pass fetchImpl explicitly', {
      code: 'FETCH_NOT_AVAILABLE',
    });
  }

  let pagePromise;
  const getPage = () => {
    if (!pagePromise) {
      pagePromise = emitStage(onStage, 'loadOpenCli', () => pageFactory({ session, windowMode }));
    }
    return pagePromise;
  };

  async function authenticatedFetch(input, init = {}, requestOptions = {}) {
    const request = new Request(input, init);
    const targetUrl = toHttpUrl(requestUrl(request), 'request URL');
    const effectiveCookieUrl = toHttpUrl(
      requestOptions.cookieUrl ?? cookieUrl ?? targetUrl.href,
      'cookieUrl',
    );
    const effectiveNavigateUrl = toHttpUrl(
      requestOptions.navigateUrl ?? navigateUrl ?? effectiveCookieUrl.href,
      'navigateUrl',
    );
    const shouldNavigate = requestOptions.autoNavigate ?? autoNavigate;
    const effectiveOnStage = requestOptions.onStage ?? onStage;
    const page = await getPage();

    let cookieHeader = await emitStage(effectiveOnStage, 'readCookies', async () => (
      buildCookieHeader(await page.getCookies({ url: effectiveCookieUrl.href }))
    ));

    if (!cookieHeader && shouldNavigate) {
      await emitStage(effectiveOnStage, 'navigate', () => (
        page.goto(effectiveNavigateUrl.href, { waitUntil: 'none' })
      ));
      cookieHeader = await emitStage(effectiveOnStage, 'readCookiesRetry', async () => (
        buildCookieHeader(await page.getCookies({ url: effectiveCookieUrl.href }))
      ));
    }

    if (!cookieHeader) {
      throw new OpenCliHttpError(`no cookies found for ${effectiveCookieUrl.origin}`, {
        code: 'NO_COOKIES',
      });
    }

    const headers = new Headers(request.headers);
    headers.set('cookie', cookieHeader);
    const authenticatedRequest = new Request(request, { headers });
    return emitStage(effectiveOnStage, 'request', () => fetchImpl(authenticatedRequest));
  }

  return Object.freeze({
    fetch: authenticatedFetch,
  });
}

/** Perform one authenticated HTTP request without retaining a client. */
export function openCliFetch(input, init, options) {
  return createOpenCliHttpClient(options).fetch(input, init);
}
