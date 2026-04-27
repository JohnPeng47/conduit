/**
 * Session Capture Engine — manages CDP Network capture with full
 * request/response details for session recording.
 *
 * Singleton that:
 *   1. Attaches CDP to a tab and enables Network domain
 *   2. Reloads the page to capture all initial requests
 *   3. Collects requests with headers, bodies, and response data
 *   4. Filters to XHR/Fetch by default (API calls only)
 *   5. Returns all captured data on stop
 */

import { cdpClient } from '../debugger/cdpClient';

export interface CapturedRequest {
  requestId: string;
  url: string;
  method: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  status?: number;
  statusText?: string;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
  responseSize?: number;
  error?: string;
  timestamp: number;
  completedAt?: number;
}

export interface SessionCaptureResult {
  sessionTabId: number;
  startedAt: number;
  stoppedAt: number;
  requests: CapturedRequest[];
}

const MAX_REQUESTS = 1000;

class SessionCaptureEngine {
  private active = false;
  private tabId: number | null = null;
  private startedAt = 0;
  private requestMap = new Map<string, CapturedRequest>();
  private reloadDone = false;
  private listener: ((
    source: chrome.debugger.Debuggee,
    method: string,
    params?: object,
  ) => void) | null = null;

  get isActive(): boolean {
    return this.active;
  }

  get activeTabId(): number | null {
    return this.tabId;
  }

  /**
   * Start capturing network requests on the given tab.
   * Attaches CDP, enables Network, reloads the page, and begins capture.
   */
  async start(tabId: number): Promise<void> {
    if (this.active) {
      throw new Error(
        `Session capture already active on tab ${this.tabId}. Stop it first.`,
      );
    }

    this.tabId = tabId;
    this.requestMap.clear();
    this.reloadDone = false;
    this.startedAt = Date.now();

    // Attach CDP and enable Network domain
    await cdpClient.attach(tabId);
    await cdpClient.sendCommand(tabId, 'Network.enable');

    // Install the event listener
    this.listener = (
      source: chrome.debugger.Debuggee,
      method: string,
      params?: object,
    ) => {
      if (source.tabId !== tabId) return;
      this.handleCdpEvent(method, params);
    };
    chrome.debugger.onEvent.addListener(this.listener);

    // Mark active BEFORE reload so stop() can always clean up
    this.active = true;

    // Reload the page to capture all initial load requests
    // First Document request marks the start of clean capture
    try {
      await cdpClient.sendCommand(tabId, 'Page.reload');
    } catch (err) {
      // Rollback on reload failure
      this.cleanup();
      throw err;
    }
  }

  /**
   * Stop capturing. Fetches response bodies for XHR/Fetch requests,
   * then returns all captured data.
   *
   * @param force  If true, skip the active check and do best-effort cleanup.
   *               Use this to recover from orphaned captures.
   */
  async stop(force = false): Promise<SessionCaptureResult> {
    if (!force && (!this.active || this.tabId === null)) {
      throw new Error('No active session capture to stop.');
    }

    const stoppedAt = Date.now();
    const tabId = this.tabId;
    const requests = Array.from(this.requestMap.values());

    // Fetch response bodies for API requests (XHR, Fetch)
    if (tabId !== null) {
      const apiRequests = requests.filter(
        (r) =>
          (r.resourceType === 'XHR' || r.resourceType === 'Fetch') &&
          r.completedAt != null,
      );

      for (const req of apiRequests) {
        try {
          const resp = await cdpClient.sendCommand(
            tabId,
            'Network.getResponseBody',
            { requestId: req.requestId },
          );
          if (resp?.body) {
            req.responseBody = resp.body;
          }
        } catch {
          // Response body may not be available (e.g. streaming, or evicted)
        }
      }
    }

    // Clean up listener and state.
    // Do NOT call Network.disable — readNetwork.ts shares the Network
    // domain on this tab and disabling it would silently break that tool.
    this.cleanup();

    return {
      sessionTabId: tabId ?? -1,
      startedAt: this.startedAt,
      stoppedAt,
      requests,
    };
  }

  // ── Internal cleanup ────────────────────────────────────────────

  private cleanup(): void {
    if (this.listener) {
      chrome.debugger.onEvent.removeListener(this.listener);
      this.listener = null;
    }
    this.active = false;
    this.tabId = null;
    this.requestMap.clear();
    this.reloadDone = false;
  }

  // ── CDP event handling ──────────────────────────────────────────

  private handleCdpEvent(method: string, params?: object): void {
    if (method === 'Network.requestWillBeSent') {
      this.onRequestWillBeSent(
        params as {
          requestId: string;
          request: {
            method: string;
            url: string;
            headers: Record<string, string>;
            postData?: string;
          };
          type: string;
          timestamp: number;
        },
      );
    } else if (method === 'Network.responseReceived') {
      this.onResponseReceived(
        params as {
          requestId: string;
          response: {
            status: number;
            statusText: string;
            headers: Record<string, string>;
          };
        },
      );
    } else if (method === 'Network.loadingFinished') {
      this.onLoadingFinished(
        params as {
          requestId: string;
          encodedDataLength: number;
          timestamp: number;
        },
      );
    } else if (method === 'Network.loadingFailed') {
      this.onLoadingFailed(
        params as {
          requestId: string;
          errorText: string;
          canceled: boolean;
          timestamp: number;
        },
      );
    }
  }

  private onRequestWillBeSent(params: {
    requestId: string;
    request: {
      method: string;
      url: string;
      headers: Record<string, string>;
      postData?: string;
    };
    type: string;
    timestamp: number;
  }): void {
    // First Document request after reload marks capture start
    if (!this.reloadDone) {
      if (params.type === 'Document') {
        this.reloadDone = true;
        // Clear any stale requests captured before reload completed
        this.requestMap.clear();
      } else {
        // Ignore pre-reload requests
        return;
      }
    }

    // If requestId already exists, this is a redirect — update in place
    // so response data attaches to the final destination URL.
    const existing = this.requestMap.get(params.requestId);
    if (existing) {
      existing.url = params.request.url;
      existing.method = params.request.method;
      existing.requestHeaders = params.request.headers;
      existing.requestBody = params.request.postData;
      existing.resourceType = params.type;
      existing.timestamp = params.timestamp;
      // Clear stale response data from the redirect hop
      existing.status = undefined;
      existing.statusText = undefined;
      existing.responseHeaders = undefined;
      existing.responseSize = undefined;
      existing.completedAt = undefined;
      existing.error = undefined;
      return;
    }

    // Cap total requests to prevent unbounded memory growth
    if (this.requestMap.size >= MAX_REQUESTS) {
      return;
    }

    this.requestMap.set(params.requestId, {
      requestId: params.requestId,
      url: params.request.url,
      method: params.request.method,
      resourceType: params.type,
      requestHeaders: params.request.headers,
      requestBody: params.request.postData,
      timestamp: params.timestamp,
    });
  }

  private onResponseReceived(params: {
    requestId: string;
    response: {
      status: number;
      statusText: string;
      headers: Record<string, string>;
    };
  }): void {
    const entry = this.requestMap.get(params.requestId);
    if (entry) {
      entry.status = params.response.status;
      entry.statusText = params.response.statusText;
      entry.responseHeaders = params.response.headers;
    }
  }

  private onLoadingFinished(params: {
    requestId: string;
    encodedDataLength: number;
    timestamp: number;
  }): void {
    const entry = this.requestMap.get(params.requestId);
    if (entry) {
      entry.responseSize = params.encodedDataLength;
      entry.completedAt = params.timestamp;
    }
  }

  private onLoadingFailed(params: {
    requestId: string;
    errorText: string;
    canceled: boolean;
    timestamp: number;
  }): void {
    const entry = this.requestMap.get(params.requestId);
    if (entry) {
      entry.error = params.canceled
        ? `Canceled: ${params.errorText}`
        : params.errorText;
      entry.completedAt = params.timestamp;
    }
  }
}

/** Shared singleton used by session tools. */
export const sessionCapture = new SessionCaptureEngine();
