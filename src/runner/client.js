// The runner's calls to TestNexa (TCO-54, `docs/runner.md` section 3.2):
// `runner/hello`, `heartbeat`, `claim`, `runs/<id>/start|progress|finish`
// and the results re-post. Outbound HTTPS only, the runner token as bearer.
// One attempt per call: the daemon decides how to retry (`backoff`).
import { reasonOf } from "../index.js";

export class ApiError extends Error {
  constructor(message, { status = 0, body = {}, retryAfter = 0 } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }

  /** The server is down / unreachable / overloaded: retry later. */
  get transient() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }

  /** The token is dead (revoked, unknown): stop. */
  get unauthorized() {
    return this.status === 401;
  }
}

/** Delay before retry number `attempt` (0-based): 1, 2, 4 ... 60 s, +/- 20 % jitter. */
export function backoff(attempt, random = Math.random) {
  const base = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
  return Math.round(base * (0.8 + 0.4 * random()));
}

export class RunnerClient {
  constructor({ url, token, fetchImpl = fetch, timeout = 30_000 }) {
    this.base = String(url).replace(/\/+$/, "");
    this.token = token;
    this.fetch = fetchImpl;
    this.timeout = timeout;
  }

  async call(path, body) {
    let response;
    try {
      response = await this.fetch(`${this.base}/api/v1/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (error) {
      throw new ApiError(`TestNexa unreachable at ${this.base}: ${error?.cause?.message ?? error?.message ?? error}`);
    }
    if (response.status === 204) return null;
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { detail: text.slice(0, 300) };
    }
    if (!response.ok) {
      const retryAfter = Number(response.headers?.get?.("Retry-After")) * 1000 || 0;
      throw new ApiError(`TestNexa answered ${response.status} on ${path}: ${reasonOf(data)}`, {
        status: response.status,
        body: data,
        retryAfter,
      });
    }
    return data;
  }

  hello(body) {
    return this.call("runner/hello", body);
  }
  heartbeat(running) {
    return this.call("runner/heartbeat", { running: running ?? null });
  }
  claim() {
    return this.call("runner/claim", {});
  }
  start(id, accepted, rejected) {
    return this.call(`runner/runs/${encodeURIComponent(id)}/start`, { accepted, rejected });
  }
  progress(id, tests, log) {
    return this.call(`runner/runs/${encodeURIComponent(id)}/progress`, { tests, log });
  }
  finish(id, status, exitCode, reason = "") {
    return this.call(`runner/runs/${encodeURIComponent(id)}/finish`, { status, exit_code: exitCode, reason });
  }
  results(cycle, payload) {
    return this.call(`cycles/${encodeURIComponent(cycle)}/results`, payload);
  }
}
