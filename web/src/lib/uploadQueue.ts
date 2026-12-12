// XHR-based attachment upload helper emitting real 0-100% progress percentages, paired with an
// offline-aware retry queue supporting exponential backoff and manual "Retry" triggers.

export type XhrProgressEvent = {
  lengthComputable: boolean;
  loaded: number;
  total: number;
};

export type XhrLike = {
  open(method: string, url: string, async?: boolean): void;
  setRequestHeader(name: string, value: string): void;
  send(body?: Blob | File | ArrayBuffer | FormData | string | null): void;
  abort(): void;
  status: number;
  statusText: string;
  responseText: string;
  withCredentials?: boolean;
  timeout?: number;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout: (() => void) | null;
  upload: {
    onprogress: ((event: XhrProgressEvent) => void) | null;
  };
};

export class UploadError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly aborted: boolean;

  constructor(
    message: string,
    {
      status = null,
      retryable = true,
      aborted = false,
    }: { status?: number | null; retryable?: boolean; aborted?: boolean } = {},
  ) {
    super(message);
    this.name = "UploadError";
    this.status = status;
    this.retryable = retryable;
    this.aborted = aborted;
  }
}

export type XhrUploadOptions = {
  url: string;
  file: Blob | File;
  method?: "POST" | "PUT";
  headers?: Record<string, string>;
  withCredentials?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
  /** Injectable XHR constructor for unit tests. Defaults to browser `XMLHttpRequest`. */
  createXhr?: () => XhrLike;
};

export type XhrUploadResponse = {
  status: number;
  responseText: string;
};

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function defaultCreateXhr(): XhrLike {
  if (typeof XMLHttpRequest !== "function") {
    throw new UploadError("XMLHttpRequest is not available in this environment.", { retryable: false });
  }
  return new XMLHttpRequest() as unknown as XhrLike;
}

/**
 * Upload a file over XHR while emitting integer progress percentages (`0` through `100`).
 * Supports cancellation via `AbortSignal` and distinguishes retryable network/5xx errors from
 * permanent 4xx errors.
 */
export function uploadFileWithProgress(options: XhrUploadOptions): Promise<XhrUploadResponse> {
  const {
    url,
    file,
    method = "POST",
    headers = {},
    withCredentials = false,
    timeoutMs,
    signal,
    onProgress,
    createXhr = defaultCreateXhr,
  } = options;

  if (signal?.aborted) {
    return Promise.reject(new UploadError("Upload canceled.", { retryable: false, aborted: true }));
  }

  return new Promise<XhrUploadResponse>((resolve, reject) => {
    let xhr: XhrLike;
    try {
      xhr = createXhr();
    } catch (error) {
      reject(error instanceof UploadError ? error : new UploadError("Couldn't start upload.", { retryable: false }));
      return;
    }

    let settled = false;
    let lastPercent = -1;
    const emitProgress = (percent: number) => {
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      if (clamped === lastPercent) return;
      lastPercent = clamped;
      onProgress?.(clamped);
    };

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", handleAbort);
    };

    const fail = (error: UploadError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const handleAbort = () => {
      try {
        xhr.abort();
      } catch {
        /* ignore abort errors */
      }
      fail(new UploadError("Upload canceled.", { retryable: false, aborted: true }));
    };

    if (signal) signal.addEventListener("abort", handleAbort, { once: true });

    xhr.open(method, url, true);
    if (withCredentials) xhr.withCredentials = true;
    if (typeof timeoutMs === "number" && timeoutMs > 0) xhr.timeout = timeoutMs;

    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
    if (!hasContentType) {
      xhr.setRequestHeader("content-type", file.type || "application/octet-stream");
    }
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }

    xhr.upload.onprogress = (event) => {
      if (settled || !event.lengthComputable || event.total <= 0) return;
      emitProgress((event.loaded / event.total) * 100);
    };

    xhr.onload = () => {
      if (settled) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        emitProgress(100);
        settled = true;
        cleanup();
        resolve({ status: xhr.status, responseText: xhr.responseText });
        return;
      }
      const status = xhr.status || 0;
      const retryable = status === 0 || isRetryableStatus(status);
      fail(new UploadError(`Upload failed (HTTP ${status || "network"}).`, { status: status || null, retryable }));
    };

    xhr.onerror = () => fail(new UploadError("Network error while uploading.", { status: null, retryable: true }));
    xhr.ontimeout = () => fail(new UploadError("Upload timed out.", { status: 408, retryable: true }));
    xhr.onabort = () => fail(new UploadError("Upload canceled.", { status: null, retryable: false, aborted: true }));

    emitProgress(0);
    try {
      xhr.send(file);
    } catch {
      fail(new UploadError("Couldn't send upload request.", { status: null, retryable: true }));
    }
  });
}

// ---------- Exponential backoff & offline-aware retry queue ----------

export type RetryBackoffOptions = {
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  /** Optional random jitter ratio in [0, 0.5] (default 0 for deterministic backoff). */
  jitterRatio?: number;
  random?: () => number;
};

/** Compute exponential backoff delay in milliseconds for a 1-based retry attempt number. */
export function computeRetryDelayMs(attempt: number, options: RetryBackoffOptions = {}): number {
  const base = Math.max(10, options.baseDelayMs ?? 1_000);
  const max = Math.max(base, options.maxDelayMs ?? 30_000);
  const factor = Math.max(1.1, options.factor ?? 2);
  const exponent = Math.max(0, attempt - 1);
  const raw = Math.min(max, Math.round(base * Math.pow(factor, exponent)));
  const jitter = Math.max(0, Math.min(0.5, options.jitterRatio ?? 0));
  if (jitter === 0) return raw;
  const rnd = (options.random ?? Math.random)();
  const offset = (rnd * 2 - 1) * jitter * raw;
  return Math.max(10, Math.min(max, Math.round(raw + offset)));
}

export type UploadQueueStatus =
  | "queued"
  | "uploading"
  | "waiting-retry"
  | "offline"
  | "failed"
  | "completed"
  | "canceled";

export type UploadQueueItem<TResult = XhrUploadResponse> = {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly progress: number;
  readonly status: UploadQueueStatus;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
  readonly error: string | null;
  readonly result: TResult | null;
};

export type UploadQueueSnapshot<TResult = XhrUploadResponse> = {
  readonly items: readonly UploadQueueItem<TResult>[];
  readonly overallProgress: number;
  readonly isUploading: boolean;
  readonly hasFailed: boolean;
  readonly isOffline: boolean;
};

export type UploadTaskContext = {
  id: string;
  signal: AbortSignal;
  onProgress: (percent: number) => void;
};

export type UploadQueueOptions<TResult = XhrUploadResponse> = {
  upload: (file: File, ctx: UploadTaskContext) => Promise<TResult>;
  concurrency?: number;
  /** Total automatic attempts before settling into `"failed"` (manual Retry still works after). Default: 4. */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  jitterRatio?: number;
  random?: () => number;
  isOnline?: () => boolean;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  clearSchedule?: (handle: unknown) => void;
  /** Attach window `online` / `offline` listeners automatically (cleaned up by `dispose()`). */
  bindOnlineEvents?: boolean;
};

type InternalItem<TResult> = {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  sizeBytes: number;
  progress: number;
  status: UploadQueueStatus;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  error: string | null;
  result: TResult | null;
  controller: AbortController | null;
  retryTimer: unknown;
};

let fallbackCounter = 0;
function nextUploadId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  fallbackCounter += 1;
  return `upload-${Date.now()}-${fallbackCounter}`;
}

function defaultIsOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function isRetryableFailure(error: unknown): boolean {
  if (error instanceof UploadError) return !error.aborted && error.retryable;
  if (error instanceof Error && error.name === "AbortError") return false;
  return true;
}

/**
 * Offline-aware attachment upload queue with live 0–100% progress, automatic exponential retry
 * on transient failures, automatic resume when connectivity returns, and manual `retry(id)` /
 * `retryAll()` triggers.
 */
export function createUploadQueue<TResult = XhrUploadResponse>(options: UploadQueueOptions<TResult>) {
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearSchedule = options.clearSchedule ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const backoffOptions: RetryBackoffOptions = {
    baseDelayMs: options.baseDelayMs,
    maxDelayMs: options.maxDelayMs,
    factor: options.factor,
    jitterRatio: options.jitterRatio,
    random: options.random,
  };

  let online = (options.isOnline ?? defaultIsOnline)();
  let disposed = false;
  let activeCount = 0;

  const items: InternalItem<TResult>[] = [];
  const listeners = new Set<() => void>();
  const idleWaiters: Array<(snapshot: UploadQueueSnapshot<TResult>) => void> = [];

  const checkOnline = (): boolean => {
    if (options.isOnline) online = options.isOnline();
    return online;
  };

  const toPublicItem = (item: InternalItem<TResult>): UploadQueueItem<TResult> => ({
    id: item.id,
    file: item.file,
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    progress: item.progress,
    status: item.status,
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    nextRetryAt: item.nextRetryAt,
    error: item.error,
    result: item.result,
  });

  function buildSnapshot(): UploadQueueSnapshot<TResult> {
    const publicItems = items.map(toPublicItem);
    const activeItems = publicItems.filter((item) => item.status !== "canceled");
    let overallProgress = 0;
    if (activeItems.length > 0) {
      const totalBytes = activeItems.reduce((sum, item) => sum + Math.max(1, item.sizeBytes), 0);
      const weighted = activeItems.reduce(
        (sum, item) => sum + (item.status === "completed" ? 100 : item.progress) * Math.max(1, item.sizeBytes),
        0,
      );
      overallProgress = Math.max(0, Math.min(100, Math.round(weighted / totalBytes)));
    }
    return {
      items: publicItems,
      overallProgress,
      isUploading: publicItems.some((item) => item.status === "uploading" || item.status === "queued"),
      hasFailed: publicItems.some((item) => item.status === "failed"),
      isOffline: !online,
    };
  }

  let snapshot: UploadQueueSnapshot<TResult> = buildSnapshot();

  function isIdle(): boolean {
    return !items.some((item) => item.status === "queued" || item.status === "uploading" || item.status === "waiting-retry");
  }

  function emit() {
    snapshot = buildSnapshot();
    for (const listener of listeners) listener();
    if (idleWaiters.length > 0 && isIdle()) {
      const waiters = idleWaiters.splice(0);
      for (const resolve of waiters) resolve(snapshot);
    }
  }

  function clearItemTimer(item: InternalItem<TResult>) {
    if (item.retryTimer !== null && item.retryTimer !== undefined) {
      clearSchedule(item.retryTimer);
      item.retryTimer = null;
    }
    item.nextRetryAt = null;
  }

  function findItem(id: string): InternalItem<TResult> | undefined {
    return items.find((item) => item.id === id);
  }

  function startItem(item: InternalItem<TResult>) {
    if (disposed) return;
    clearItemTimer(item);
    const controller = new AbortController();
    item.controller = controller;
    item.status = "uploading";
    item.error = null;
    item.progress = 0;
    item.attempts += 1;
    activeCount += 1;
    emit();

    const onProgress = (percent: number) => {
      if (disposed || item.controller !== controller || item.status !== "uploading") return;
      const clamped = Math.max(0, Math.min(100, Math.round(percent)));
      if (clamped !== item.progress) {
        item.progress = clamped;
        emit();
      }
    };

    void options.upload(item.file, { id: item.id, signal: controller.signal, onProgress }).then(
      (result) => {
        activeCount = Math.max(0, activeCount - 1);
        if (disposed || item.controller !== controller) { pump(); return; }
        item.controller = null;
        item.status = "completed";
        item.progress = 100;
        item.error = null;
        item.result = result;
        emit();
        pump();
      },
      (cause: unknown) => {
        activeCount = Math.max(0, activeCount - 1);
        if (disposed || item.controller !== controller) {
          pump();
          return;
        }
        item.controller = null;
        const message = cause instanceof Error && cause.message ? cause.message : "Upload failed.";
        item.error = message;
        item.progress = 0;

        if (!checkOnline()) {
          // Do not burn the attempt while offline; wait until connectivity returns.
          item.attempts = Math.max(0, item.attempts - 1);
          item.status = "offline";
          emit();
          return;
        }

        if (isRetryableFailure(cause) && item.attempts < item.maxAttempts) {
          const delayMs = computeRetryDelayMs(item.attempts, backoffOptions);
          item.status = "waiting-retry";
          item.nextRetryAt = now() + delayMs;
          item.retryTimer = schedule(() => {
            item.retryTimer = null;
            item.nextRetryAt = null;
            if (disposed || item.status !== "waiting-retry") return;
            if (!checkOnline()) {
              item.status = "offline";
              emit();
              return;
            }
            item.status = "queued";
            emit();
            pump();
          }, delayMs);
          emit();
          pump();
          return;
        }

        item.status = "failed";
        emit();
        pump();
      },
    );
  }

  function pump() {
    if (disposed) return;
    if (!checkOnline()) {
      let changed = false;
      for (const item of items) {
        if (item.status === "queued") {
          item.status = "offline";
          changed = true;
        }
      }
      if (changed) emit();
      return;
    }

    while (activeCount < concurrency) {
      const next = items.find((item) => item.status === "queued");
      if (!next) break;
      startItem(next);
    }
  }

  function enqueue(input: File | readonly File[], idFactory?: (file: File) => string): UploadQueueItem<TResult>[] {
    if (disposed) return [];
    const list = Array.isArray(input) ? input : [input as File];
    const currentlyOnline = checkOnline();
    const added: InternalItem<TResult>[] = [];
    for (const file of list) {
      const item: InternalItem<TResult> = {
        id: idFactory ? idFactory(file) : nextUploadId(),
        file,
        name: file.name,
        mimeType: file.type || "application/octet-stream",
        sizeBytes: file.size,
        progress: 0,
        status: currentlyOnline ? "queued" : "offline",
        attempts: 0,
        maxAttempts,
        nextRetryAt: null,
        error: null,
        result: null,
        controller: null,
        retryTimer: null,
      };
      items.push(item);
      added.push(item);
    }
    emit();
    pump();
    return added.map(toPublicItem);
  }

  /**
   * Manual `"Retry"` trigger for a failed, waiting-retry, offline, or canceled item.
   * Resets its retry budget and starts uploading immediately when online.
   */
  function retry(id: string): boolean {
    if (disposed) return false;
    const item = findItem(id);
    if (!item || item.status === "uploading" || item.status === "completed") return false;
    clearItemTimer(item);
    item.attempts = 0;
    item.progress = 0;
    item.error = null;
    item.status = "queued";
    emit();
    if (checkOnline()) {
      pump();
    } else {
      // Allow an explicit manual tap while offline to attempt once when user asks, or reflect offline cleanly.
      startItem(item);
    }
    return true;
  }

  /** Manually retry every failed, waiting-retry, or offline item in the queue. */
  function retryAll(): number {
    if (disposed) return 0;
    let count = 0;
    for (const item of items) {
      if (item.status === "failed" || item.status === "waiting-retry" || item.status === "offline") {
        clearItemTimer(item);
        item.attempts = 0;
        item.progress = 0;
        item.error = null;
        item.status = "queued";
        count++;
      }
    }
    if (count > 0) {
      emit();
      pump();
    }
    return count;
  }

  function cancel(id: string): boolean {
    const item = findItem(id);
    if (!item || item.status === "completed" || item.status === "canceled") return false;
    clearItemTimer(item);
    item.status = "canceled";
    item.error = null;
    const controller = item.controller;
    item.controller = null;
    controller?.abort();
    emit();
    pump();
    return true;
  }

  function remove(id: string): boolean {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const [item] = items.splice(index, 1);
    if (item) {
      clearItemTimer(item);
      item.status = "canceled";
      item.controller?.abort();
      item.controller = null;
    }
    emit();
    pump();
    return true;
  }

  function clearCompleted(): number {
    const before = items.length;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.status === "completed" || items[i]!.status === "canceled") {
        items.splice(i, 1);
      }
    }
    const removed = before - items.length;
    if (removed > 0) emit();
    return removed;
  }

  /** Notify the queue of connectivity changes (resumes offline items automatically when back online). */
  function setOnline(nextOnline: boolean): void {
    if (disposed) return;
    online = nextOnline;
    let changed = false;
    if (nextOnline) {
      for (const item of items) {
        if (item.status === "offline") {
          item.status = "queued";
          changed = true;
        }
      }
    } else {
      for (const item of items) {
        if (item.status === "queued" || item.status === "waiting-retry") {
          clearItemTimer(item);
          item.status = "offline";
          changed = true;
        }
      }
    }
    if (changed || snapshot.isOffline !== !nextOnline) emit();
    if (nextOnline) pump();
  }

  const handleOnline = () => setOnline(true);
  const handleOffline = () => setOnline(false);
  const bindEvents = options.bindOnlineEvents ?? (typeof window !== "undefined" && typeof window.addEventListener === "function");
  if (bindEvents && typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): UploadQueueSnapshot<TResult> {
    return snapshot;
  }

  function waitForIdle(): Promise<UploadQueueSnapshot<TResult>> {
    if (isIdle()) return Promise.resolve(snapshot);
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
    });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (bindEvents && typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    }
    for (const item of items) {
      clearItemTimer(item);
      item.controller?.abort();
      item.controller = null;
    }
    const waiters = idleWaiters.splice(0);
    for (const resolve of waiters) resolve(snapshot);
    listeners.clear();
  }

  return {
    enqueue,
    retry,
    retryAll,
    cancel,
    remove,
    clearCompleted,
    setOnline,
    subscribe,
    getSnapshot,
    waitForIdle,
    dispose,
  };
}

export type UploadQueue<TResult = XhrUploadResponse> = ReturnType<typeof createUploadQueue<TResult>>;

/**
 * Convenience uploader factory combining an upload-URL resolver (such as T3's
 * `attachments.createUploadUrl`) with `uploadFileWithProgress`.
 */
export function createXhrAttachmentUploader<TMeta>({
  resolveTarget,
  createXhr,
  headers,
}: {
  resolveTarget: (file: File) => Promise<{ url: string; meta: TMeta }>;
  createXhr?: () => XhrLike;
  headers?: Record<string, string>;
}): (file: File, ctx: UploadTaskContext) => Promise<TMeta> {
  return async (file, { signal, onProgress }) => {
    const { url, meta } = await resolveTarget(file);
    await uploadFileWithProgress({
      url,
      file,
      headers,
      signal,
      onProgress,
      createXhr,
    });
    return meta;
  };
}
