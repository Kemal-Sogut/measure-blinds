// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * API client module — a typed fetch wrapper for all Worker API calls.
 *
 * Asks the Supabase auth client for the current access token on every
 * request (supabase-js transparently refreshes expired tokens), so no
 * token is ever manually persisted by this module. Handles JSON
 * serialization, error parsing, and exposes one generic `apiFetch`
 * used by all TanStack Query hooks.
 *
 * Three failures are handled here so no screen has to:
 * - no answer within a time limit → `ApiError` with `code: 'timeout'`;
 * - no connection at all → `ApiError` with `code: 'network'`;
 * - a rejected session (401) or account (403) → signed out locally, which
 *   sends the user to the login page. Unsaved order edits stay on the
 *   device through that (`useAuth`).
 *
 * All data operations go through the Cloudflare Worker — the frontend
 * never calls Supabase directly for data access.
 */

import { supabase } from './supabaseClient';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8787';

/**
 * An API failure. `status` is the HTTP status; `code` is the optional
 * machine-readable reason the Worker adds to some errors (for example
 * `version_conflict`), so callers branch on a stable value instead of
 * matching the human message.
 */
export class ApiError extends Error {
  /** HTTP status code returned by the Worker. */
  readonly status: number;
  /** Optional machine-readable reason from the response body, e.g. `version_conflict`. */
  readonly code: string | undefined;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Returns the current access token, or null when signed out.
 * supabase-js refreshes the token automatically if it has expired.
 */
async function getAccessToken(): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

/** How long a GET may take before the client gives up. */
export const READ_TIMEOUT_MS = 30_000;

/**
 * How long a write may take. Longer than a read on purpose: a send
 * builds a PDF and waits for the email provider, and cutting a write off
 * early does not undo it on the server.
 */
export const WRITE_TIMEOUT_MS = 60_000;

/** `fetch` options plus an optional per-call timeout override. */
export type ApiRequestInit = RequestInit & { timeoutMs?: number };

/**
 * `fetch` that cannot hang forever and reports "no answer" as an
 * `ApiError` (status 0) instead of a bare `TypeError`.
 *
 * `code: 'timeout'` — nothing came back within the limit. For a write
 * the message warns that it may still have gone through, because the
 * server keeps working after the client stops waiting: the right next
 * step is to refresh and look, not to tap again.
 * `code: 'network'` — the request could not be made at all (offline).
 */
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const isWrite = (init.method ?? 'GET').toUpperCase() !== 'GET';
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    if (controller.signal.aborted) {
      throw new ApiError(
        isWrite
          ? 'The server took too long to answer. It may still have gone through — refresh and check before trying again.'
          : 'The server took too long to answer. Check your connection and try again.',
        0,
        'timeout'
      );
    }
    throw new ApiError('Could not reach the server. Check your connection and try again.', 0, 'network');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns a non-2xx response into an `ApiError`, signing the session out
 * first when the Worker says it is not valid (401) or not staff (403).
 *
 * `scope: 'local'` ends only this device's session, not the user's other
 * ones. It asks Supabase to revoke the session first; if Supabase cannot
 * be reached the session stays and the next rejected request tries again.
 * Once it is gone `useAuth` hears the change and `ProtectedRoute` sends the
 * user to the login page, instead of every screen showing "Invalid or
 * expired token" with no way forward.
 */
async function failure(response: Response, fallback: string): Promise<ApiError> {
  const body = (await response.json().catch(() => ({ error: fallback }))) as { error?: string; code?: string };
  if (response.status === 401 || response.status === 403) {
    await supabase.auth.signOut({ scope: 'local' });
  }
  return new ApiError(body.error || `API error: ${response.status}`, response.status, body.code);
}

/**
 * Calls the Worker API with the current session's bearer token.
 *
 * @param path    Path beginning with `/api/…`.
 * @param options `fetch` options; `timeoutMs` overrides the default
 *                ({@link READ_TIMEOUT_MS} for GET, {@link WRITE_TIMEOUT_MS} otherwise).
 * @returns The parsed JSON body.
 * @throws {ApiError} for a non-2xx answer (`status`, optional `code`),
 *         a timeout or a network failure (`status: 0`).
 */
export async function apiFetch<T>(path: string, options: ApiRequestInit = {}): Promise<T> {
  const { timeoutMs, ...init } = options;
  const token = await getAccessToken();
  const isFormData = init.body instanceof FormData;
  const isWrite = (init.method ?? 'GET').toUpperCase() !== 'GET';
  const response = await fetchWithTimeout(
    `${API_URL}${path}`,
    {
      ...init,
      headers: {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    },
    timeoutMs ?? (isWrite ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS)
  );
  if (!response.ok) throw await failure(response, 'Request failed');
  return response.json();
}

/**
 * Downloads a binary response (a PDF) with the session's bearer token.
 * Uses the write timeout: generating a PDF is the slowest read there is.
 *
 * @throws {ApiError} as {@link apiFetch} does.
 */
export async function apiDownload(path: string): Promise<Blob> {
  const token = await getAccessToken();
  const response = await fetchWithTimeout(
    `${API_URL}${path}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
    WRITE_TIMEOUT_MS
  );
  if (!response.ok) throw await failure(response, 'Download failed');
  return response.blob();
}
