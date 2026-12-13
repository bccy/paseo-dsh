export const MAX_MCP_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_PAGES = 100;

export function serverReply({ id, method }) {
  return method === 'ping'
    ? { jsonrpc: '2.0', id, result: {} }
    : { jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported ${method}` } };
}

export function waitForShared(promise, signal, label) {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(new Error(`${label} canceled before the request was sent`));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error(`${label} canceled`));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function readPages(request, signal, label) {
  const tools = [];
  let cursor;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = await request(cursor === undefined ? {} : { cursor }, signal);
    if (!Array.isArray(result?.tools)) {
      throw new Error(`${label} returned no tool array; the catalog is unknown, not empty`);
    }
    for (const tool of result.tools) tools.push(tool);
    cursor = result.nextCursor;
    if (typeof cursor !== 'string' || cursor === '') return tools;
  }
  throw new Error(`${label} still paginating after ${MAX_TOOL_PAGES} pages; refusing to cache a partial catalog`);
}

export class ToolCatalog {
  #tools;
  #flight;

  invalidate() {
    this.#tools = undefined;
    this.#flight = undefined;
  }

  async read(request, { signal, refresh, cacheTools, label = 'mcp: tools/list' }) {
    if (signal?.aborted) throw new Error(`${label} canceled before the request was sent`);
    if (refresh) this.invalidate();
    if (cacheTools !== true) return readPages(request, signal, label);
    if (this.#tools !== undefined) return this.#tools;
    if (this.#flight === undefined) {
      const controller = new AbortController();
      const flight = { controller, waiters: 0 };
      this.#flight = flight;
      flight.promise = readPages(request, controller.signal, label).then(tools => {
        if (this.#flight === flight) this.#tools = tools;
        return tools;
      }).finally(() => {
        if (this.#flight === flight) this.#flight = undefined;
      });
    }
    const flight = this.#flight;
    flight.waiters++;
    try {
      return await waitForShared(flight.promise, signal, label);
    } finally {
      if (--flight.waiters === 0 && signal?.aborted) {
        if (this.#flight === flight) this.#flight = undefined;
        flight.controller.abort();
      }
    }
  }
}
