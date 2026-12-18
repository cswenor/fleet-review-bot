import { AsyncLocalStorage } from 'node:async_hooks';
import { createPrivateKey, createSign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { beginRequestAttempt, recordLogicalRequest, withRequestPhase } from './request-metrics.mjs';
import { informationalRead } from './informational-cache.mjs';
import { GitHubBudgetDeferred, githubPriority, withGitHubPriority } from './github-budget.mjs';

const ACCEPT = 'application/vnd.github+json';
const API_VERSION = '2026-03-10';

// Private provenance distinguishes local admission and nested auth from a target response.
const requestDispatch = new WeakMap();
export function githubRequestNotDispatched(error, method, path) {
  const request = error && typeof error === 'object' ? requestDispatch.get(error) : null;
  return Boolean(request && request.method === method && request.path === path && request.notDispatched === true);
}

/** @typedef {{kind:'dispatched', result:'ok'|'failed'} |
 * {kind:'local_refusal'} | {kind:'shared', result:'ok'|'blocked'}} GitHubOutcome */
const requestOutcomes = new AsyncLocalStorage();
const sharedOutcomes = new WeakMap();
const dispatchedOk = Object.freeze({ kind: 'dispatched', result: 'ok' });
const dispatchedFailed = Object.freeze({ kind: 'dispatched', result: 'failed' });
const localRefusal = Object.freeze({ kind: 'local_refusal' });
const sharedOk = Object.freeze({ kind: 'shared', result: 'ok' });
const sharedBlocked = Object.freeze({ kind: 'shared', result: 'blocked' });

/** @param {(outcome: GitHubOutcome) => void} observe */
export function withGitHubRequestOutcomes(observe, run) {
  return requestOutcomes.run(observe, run);
}

export function withoutGitHubRequestOutcomes(run) {
  return requestOutcomes.exit(run);
}

export function startSharedGitHubWork(run) {
  const owner = requestOutcomes.getStore();
  const outcome = { blocked: false };
  const work = requestOutcomes.run((event) => {
    if (event.kind === 'local_refusal' || event.result !== 'ok') outcome.blocked = true;
    owner?.(event);
  }, run);
  sharedOutcomes.set(work, outcome);
  return work;
}

export async function joinSharedGitHubWork(work) {
  const observer = requestOutcomes.getStore();
  if (!observer) return work;
  const outcome = sharedOutcomes.get(work);
  let value;
  try { value = await work; }
  catch (error) {
    // Application errors still propagate as such; they aren't request refusals.
    if (outcome.blocked) observer(sharedBlocked);
    throw error;
  }
  observer(outcome.blocked ? sharedBlocked : sharedOk);
  return value;
}

function reportLocalRefusal(error, observe = requestOutcomes.getStore()) {
  if (error?.code === 'github_rate_limited' || error?.code === 'github_budget_deferred') observe?.(localRefusal);
}

export function responseObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid GitHub object response');
  return value;
}

export function responseArray(value) {
  if (!Array.isArray(value)) throw new Error('Invalid GitHub list response');
  return value;
}

export function pullResponse(value) {
  if (value?.state !== 'closed' && (value?.state !== 'open' || typeof value.head?.sha !== 'string'
    || typeof value.base?.ref !== 'string')) throw new Error('Invalid GitHub pull request response');
  return value;
}

export function githubRequestRejected(error, method, path, status) {
  const request = requestDispatch.get(error);
  return request?.method === method && request.path === path && request.status === status;
}

function remoteFailure(request) {
  return request?.transportFailure === true || request?.status >= 400;
}

export function githubRequestRetryable(error, method, path) {
  const request = requestDispatch.get(error);
  // A token refresh may be shared across priorities. Neither its HTTP
  // response nor its quota deadline belongs to the target request.
  if (request?.method !== method || request.path !== path || request.authFailure
    || error.reason === 'github_budget_accounting_unavailable') return false;
  // A client-wide rate window can come from auth or any other request. It
  // already gates dispatch; don't copy it into a target's durable deadline.
  return remoteFailure(request) || (request.notDispatched && !request.localBackoff
    && error.code === 'github_budget_deferred' && Number.isSafeInteger(error.retryAt));
}

function transportFailure(error, method, path, signal, status) {
  const cause = signal.aborted ? new Error('github_timeout') : error;
  if (cause && typeof cause === 'object') requestDispatch.set(cause, { method, path, status, transportFailure: true });
  return cause;
}

function localAdmission(callback, method, path, attempted = false) {
  try { return callback(); }
  catch (error) {
    if (error && typeof error === 'object') requestDispatch.set(error, {
      method, path, notDispatched: !attempted, localBackoff: error.serverBackoff || error.code === 'github_rate_limited',
    });
    throw error;
  }
}

async function requestGuard(guard, phase, method, path) {
  try { await guard(phase); }
  catch (error) {
    // Even a nested request to the same endpoint is not this request's admission.
    if (githubRequestNotDispatched(error, method, path)) requestDispatch.delete(error);
    throw error;
  }
}

function graphqlData(response) {
  if (response?.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length)) {
    const clean = Array.isArray(response.errors)
      && response.errors.every((error) => typeof error?.message === 'string' && error.message.includes('Pull request is in clean status'));
    throw new Error(clean ? 'pull_request_clean_status' : 'github_graphql_failed');
  }
  if (!response?.data || typeof response.data !== 'object' || Array.isArray(response.data)) throw new Error('github_graphql_failed');
  return response.data;
}

function metricTime() {
  try { return performance.now(); } catch { return 0; }
}

function diagnosticText(value, token, limit) {
  return value.replaceAll(token, '[redacted]')
    .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+|Bearer\s+\S+/giu, '[redacted]').slice(0, limit);
}

// https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app
export class GitHubApp {
  constructor({ appId, privateKey, repo, fetchImpl = fetch, now = Date.now, sleep = delay, timeoutMs = 30000, log = () => {}, budget = null }) {
    this.appId = Number(appId);
    this.key = createPrivateKey(privateKey);
    this.repo = repo;
    this.fetch = fetchImpl;
    this.now = now;
    this.sleep = sleep;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.budget = budget;
    this.budgetFailure = false;
    this.cachedToken = null;
    this.tokenPromise = null;
    this.retryAt = 0;
    this.rateFailures = 0;
    this.rateFailure = null;
  }
  jwt() {
    const seconds = Math.floor(this.now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: String(this.appId) })}`;
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    return `${unsigned}.${signer.sign(this.key).toString('base64url')}`;
  }
  available() {
    if (this.now() < this.retryAt) {
      const error = new Error(`GitHub request deferred until ${new Date(this.retryAt).toISOString()}`);
      Object.assign(error, { code: 'github_rate_limited', retryAt: this.retryAt, github: this.rateFailure });
      throw error;
    }
    if (this.budgetFailure) {
      throw Object.assign(new Error('GitHub budget accounting unavailable'), {
        code: 'github_budget_deferred', priority: githubPriority() ?? 'review',
        retryAt: this.now() + 3660000, reason: 'github_budget_accounting_unavailable',
      });
    }
  }
  failure(method, path, response, detail, token) {
    let message = null;
    try {
      const value = JSON.parse(detail).message;
      if (typeof value === 'string') message = diagnosticText(value, token, 512);
    } catch { /* Non-JSON bodies are not logged. */ }
    const headers = Object.fromEntries(['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset',
      'x-ratelimit-resource', 'retry-after', 'x-github-request-id']
      .map((key) => [key, response.headers.get(key) === null ? null : diagnosticText(response.headers.get(key), token, 128)]));
    const github = { status: response.status, headers, message };
    const error = Object.assign(new Error(`GitHub request failed: ${method} ${path} HTTP ${response.status}`), { github });
    requestDispatch.set(error, { method, path, status: response.status });
    const limited = response.status === 429 || (response.status === 403
      && (headers['retry-after'] !== null || headers['x-ratelimit-remaining'] === '0'
        || /(?:secondary|API) rate limit/iu.test(detail)));
    if (limited) {
      const after = headers['retry-after'];
      const seconds = after === null ? NaN : Number(after);
      const explicit = after === null ? NaN : Number.isFinite(seconds)
        ? this.now() + Math.max(0, seconds * 1000) : Date.parse(after);
      const reset = headers['x-ratelimit-remaining'] === '0'
        ? Number(headers['x-ratelimit-reset']) * 1000 + 1000 : NaN;
      const fallback = this.now() + Math.min(900000, 60000 * 2 ** Math.min(this.rateFailures++, 4));
      this.retryAt = Math.max(this.retryAt, this.now() + 1000,
        Number.isFinite(explicit) ? explicit : 0, Number.isFinite(reset) && reset > this.now() ? reset : 0,
        !Number.isFinite(explicit) && !(Number.isFinite(reset) && reset > this.now()) ? fallback : 0);
      this.rateFailure = github;
      Object.assign(error, { code: 'github_rate_limited', retryAt: this.retryAt });
    }
    this.log({ event: 'github_request_failed', method, path: diagnosticText(path, token, 1000), github,
      ...(error.retryAt ? { retryAt: error.retryAt } : {}) });
    return error;
  }
  settleBudget(receipt, response) {
    if (!this.budget) return;
    try { this.budget.settle(receipt, { status: response?.status, headers: response?.headers }); }
    catch {
      // Never discard a remote acceptance because its local accounting failed.
      // The durable provisional charge remains; this client cannot dispatch again.
      this.budgetFailure = true;
      this.log({ event: 'github_budget_accounting_failed', reason: 'settlement_failed' });
    }
  }
  async send(method, path, body, token, guard = async () => {}, {
    logicalRecorded = false, informational, onDispatch, receiptRevocation = false, retryServerErrors = true, validateResponse,
  } = {}) {
    const observe = requestOutcomes.getStore();
    if (!logicalRecorded) recordLogicalRequest({ appId: this.appId, method });
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('GitHub path must be relative');
    for (let attempt = 0; attempt < 3; attempt++) {
      // Authorization still wins over a local backoff; no API call is made in either case.
      const admit = (callback) => {
        try { return localAdmission(callback, method, path, attempt > 0); }
        catch (error) {
          // A refused re-admission makes the previous wire failure final.
          if (attempt > 0) observe?.(dispatchedFailed);
          reportLocalRefusal(error, observe);
          throw error;
        }
      };
      try { await requestGuard(guard, 'before_send', method, path); }
      catch (error) {
        if (attempt > 0) observe?.(dispatchedFailed);
        throw error;
      }
      admit(() => this.available());
      const signal = AbortSignal.timeout(this.timeoutMs);
      let response;
      const etag = informational?.etag();
      const options = { method,
        headers: { Accept: ACCEPT, 'X-GitHub-Api-Version': API_VERSION,
          ...(etag ? { 'If-None-Match': etag } : {}),
          Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal };
      const receipt = admit(() => this.budget?.reserve(githubPriority() ?? 'review', receiptRevocation));
      const finish = beginRequestAttempt({ appId: this.appId, method, retry: attempt > 0 });
      let started = metricTime();
      let latencyMs = 0;
      let dispatched = false;
      try {
        if (attempt === 0) onDispatch?.();
        dispatched = true;
        response = await this.fetch(`https://api.github.com${path}`, options);
      } catch (error) {
        if (error && typeof error === 'object') requestDispatch.delete(error);
        this.settleBudget(receipt);
        finish({ latencyMs: Math.max(0, metricTime() - started), outcome: signal.aborted ? 'timeout' : 'transport_error' });
        if (dispatched) {
          observe?.(dispatchedFailed);
          throw transportFailure(error, method, path, signal);
        }
        throw error;
      }
      latencyMs += Math.max(0, metricTime() - started);
      // Only a conditional read earns the 304 refund. Receipt PATCHes always
      // consume one charge and one wire attempt, including failed retries.
      this.settleBudget(receipt, receiptRevocation && response.status === 304 ? { headers: response.headers } : response);
      if (response.ok || (response.status === 304 && informational)) {
        // Settle the dispatched call before a post-response guard can make
        // another request or replace a missing/malformed receipt with its error.
        started = metricTime();
        let result;
        try {
          if (response.status === 304) {
            if (!etag) throw new Error('github_informational_304_without_representation');
            result = informational.representation();
          } else if (method !== 'HEAD' && response.status !== 204) {
            try { result = await response.json(); }
            catch (error) { throw transportFailure(error, method, path, signal); }
          } else result = null;
          if (validateResponse) result = validateResponse(result);
        } catch (error) {
          finish({ status: response.status, latencyMs: latencyMs + Math.max(0, metricTime() - started),
            outcome: signal.aborted ? 'timeout' : 'body_error' });
          observe?.(dispatchedFailed);
          await requestGuard(guard, undefined, method, path);
          throw error;
        }
        latencyMs += Math.max(0, metricTime() - started);
        observe?.(dispatchedOk);
        try { await requestGuard(guard, undefined, method, path); }
        catch (error) {
          finish({ status: response.status, latencyMs, outcome: 'guard_refused' });
          throw error;
        }
        finish({ status: response.status, latencyMs, outcome: 'success' });
        await requestGuard(guard, undefined, method, path);
        if (response.status === 304 && informational.etag() !== etag) {
          throw new Error('github_informational_304_without_representation');
        }
        if (this.now() >= this.retryAt) this.rateFailures = 0;
        if (response.status === 200) informational?.store(response.headers.get('etag'), result);
        return result;
      }
      let detail;
      started = metricTime();
      try { detail = await response.text(); }
      catch (error) {
        finish({ status: response.status, latencyMs: latencyMs + Math.max(0, metricTime() - started),
          outcome: signal.aborted ? 'timeout' : 'body_error' });
        if (!['GET', 'PATCH'].includes(method) && response.status >= 400 && response.status < 500) detail = '';
        else {
          // A received PATCH 422 is proven even without its diagnostic body.
          const status = method === 'PATCH' && response.status === 422 ? 422 : undefined;
          observe?.(dispatchedFailed);
          throw transportFailure(error, method, path, signal, status);
        }
      }
      latencyMs += Math.max(0, metricTime() - started);
      finish({ status: response.status, latencyMs, outcome: 'http_error' });
      const failure = this.failure(method, path, response, detail, token);
      const retries = retryServerErrors && !failure.retryAt && ['GET', 'PATCH'].includes(method)
        && response.status >= 500 && attempt < 2;
      if (!retries) {
        // Record the terminal wire outcome before a downstream guard can
        // reject with its own local error or start asynchronous fallback.
        observe?.(dispatchedFailed);
        if (['GET', 'PATCH'].includes(method) || response.status < 400 || response.status >= 500) {
          await requestGuard(guard, undefined, method, path);
        }
        throw failure;
      }
      try {
        await requestGuard(guard, undefined, method, path);
        await this.sleep(attempt === 0 ? 1000 : 3000);
        await requestGuard(guard, undefined, method, path);
      } catch (error) {
        // A guard aborted the internal retry, making the last wire failure final.
        observe?.(dispatchedFailed);
        throw error;
      }
    }
  }
  cachedInstallationToken() {
    const cached = this.cachedToken;
    return cached?.expiresAt > this.now() + 300000 ? cached.token : undefined;
  }
  async token() {
    const cached = this.cachedInstallationToken();
    if (cached) return cached;
    if (this.tokenPromise) return joinSharedGitHubWork(this.tokenPromise);
    this.tokenPromise = startSharedGitHubWork(() => withRequestPhase('auth', null, async () => {
      const installation = await this.send('GET', `/repos/${this.repo}/installation`, undefined, this.jwt(),
        undefined, { validateResponse: (value) => {
          if (!Number.isSafeInteger(value?.id) || value.id < 1) throw new Error('Invalid GitHub installation response');
          return value;
        } });
      const receipt = await this.send('POST', `/app/installations/${installation.id}/access_tokens`,
        { repositories: [this.repo.split('/')[1]] }, this.jwt(), undefined, { validateResponse: (value) => {
          if (typeof value?.token !== 'string' || !value.token || !Number.isFinite(Date.parse(value.expires_at))) {
            throw new Error('Invalid GitHub token response');
          }
          return value;
        } });
      this.cachedToken = { token: receipt.token, expiresAt: Date.parse(receipt.expires_at), installationId: installation.id };
      return receipt.token;
    }).finally(() => { this.tokenPromise = null; }));
    return this.tokenPromise;
  }
  async request(method, path, body, guard = async () => {}, options = {}) {
    const priority = githubPriority() ?? (options.informational === true ? 'presentation' : 'review');
    return withGitHubPriority(priority, async () => {
      recordLogicalRequest({ appId: this.appId, method });
      await requestGuard(guard, undefined, method, path);
      try { localAdmission(() => this.available(), method, path); }
      catch (error) {
        reportLocalRefusal(error);
        throw error;
      }
      let token;
      try {
        if (options.cachedTokenOnly) {
          token = this.cachedInstallationToken();
          if (!token) {
            requestOutcomes.getStore()?.(localRefusal);
            throw new Error('github_cached_token_unavailable');
          }
        } else token = await this.token();
      } catch (error) {
        // A terminal local refusal during an auth retry is independent of
        // whether an earlier auth call ran. The target has not reached send().
        const authRequest = requestDispatch.get(error);
        const localBackoff = authRequest?.localBackoff === true;
        const localRateLimit = options.onDispatch && localBackoff && error.code === 'github_rate_limited';
        if (error.code !== 'github_budget_deferred' && !localRateLimit) throw error;
        // The shared auth failure may be reused by several outer requests.
        // Mark this request as unsent without changing the auth error's provenance.
        const deferred = localRateLimit
          ? Object.assign(new Error(error.message), { code: error.code, retryAt: error.retryAt, github: error.github })
          : new GitHubBudgetDeferred(priority, error.retryAt, error.reason);
        deferred.cause = error;
        deferred.serverBackoff = localBackoff;
        if (error.serverBackoffUntil !== undefined) deferred.serverBackoffUntil = error.serverBackoffUntil;
        requestDispatch.set(deferred, { method, path, notDispatched: true, authFailure: true });
        throw deferred;
      }
      await requestGuard(guard, undefined, method, path);
      const informational = options.informational === true && method === 'GET' && body === undefined
        && this.cachedToken?.token === token
        ? informationalRead(this, { appId: this.appId, installationId: this.cachedToken.installationId,
          repo: this.repo, method, path, accept: ACCEPT, apiVersion: API_VERSION,
          headSha: options.headSha, pr: options.pr }) : null;
      try {
        return await this.send(method, path, body, token, guard, {
          ...options, logicalRecorded: true, informational, receiptRevocation: options.receiptRevocation === true && method === 'PATCH',
        });
      }
      finally { informational?.release(); }
    });
  }
  graphql(query, variables, guard = async () => {}, validateData) {
    return this.request('POST', '/graphql', { query, variables }, guard, {
      validateResponse: validateData ? (value) => validateData(graphqlData(value)) : graphqlData,
    });
  }
  async paginate(path, key = null, guard = async () => {}, options = {}) {
    const rows = [];
    const validated = { ...options, validateResponse: (value) => {
      if (!Array.isArray(key ? value?.[key] : value)) throw new Error('Invalid GitHub pagination response');
      return value;
    } };
    for (let page = 1; ; page++) {
      const receipt = await this.request('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, undefined, guard, validated);
      const batch = key ? receipt[key] : receipt;
      rows.push(...batch);
      if (batch.length < 100) return rows;
    }
  }
}
