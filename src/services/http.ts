import { logger } from "../utils/logger.js";

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const DEFAULT_TIMEOUT_MS = 15_000;

const SECRET_QUERY_KEYS = ["token", "apikey", "api_key", "crumb"];

/** Strip credentials before a URL is written to logs. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    for (const key of SECRET_QUERY_KEYS) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.set(key, "redacted");
      }
    }
    return parsed.toString();
  } catch {
    return url.split("?")[0] ?? "invalid-url";
  }
}

function logUpstream(details: {
  url: string;
  status?: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  timeout?: boolean;
}): void {
  const payload = { ...details, url: redactUrl(details.url) };
  if (details.ok) {
    logger.info("[upstream]", payload);
    return;
  }
  logger.warn("[upstream]", payload);
}

export class FetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly url?: string,
  ) {
    super(message);
    this.name = "FetchError";
  }
}

export async function fetchText(
  url: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/json,*/*",
        ...init?.headers,
      },
    });
    const durationMs = Date.now() - started;

    if (!response.ok) {
      logUpstream({
        url,
        status: response.status,
        durationMs,
        ok: false,
        error: `HTTP ${response.status}`,
      });
      throw new FetchError(
        `HTTP ${response.status} for ${redactUrl(url)}`,
        response.status,
        redactUrl(url),
      );
    }

    const text = await response.text();
    logUpstream({ url, status: response.status, durationMs: Date.now() - started, ok: true });
    return text;
  } catch (error) {
    if (error instanceof FetchError) {
      throw error;
    }
    const durationMs = Date.now() - started;
    const timedOut = error instanceof Error && error.name === "AbortError";
    logUpstream({
      url,
      durationMs,
      ok: false,
      timeout: timedOut,
      error: timedOut ? `timeout after ${timeoutMs}ms` : error instanceof Error ? error.message : "Unknown fetch error",
    });
    throw new FetchError(
      timedOut ? `timeout after ${timeoutMs}ms for ${redactUrl(url)}` : error instanceof Error ? error.message : "Unknown fetch error",
      undefined,
      redactUrl(url),
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const text = await fetchText(url, init, timeoutMs);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FetchError(`Invalid JSON response from ${url}`, undefined, url);
  }
}

export async function safeFetchText(url: string): Promise<string | null> {
  try {
    return await fetchText(url);
  } catch (error) {
    logger.warn("safeFetchText failed", { url: redactUrl(url), error: String(error) });
    return null;
  }
}

export async function safeFetchJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T | null> {
  try {
    return await fetchJson<T>(url, init, timeoutMs);
  } catch (error) {
    logger.warn("safeFetchJson failed", { url: redactUrl(url), error: String(error) });
    return null;
  }
}
