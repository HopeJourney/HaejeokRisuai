import { isCapacitor } from "../platform";
import type { RustRegexBatchResponse } from "./rustRegexRender";
import type {
  RustRegexWorkerRequest,
  RustRegexWorkerResponse,
} from "./rustRegexWorker";

export interface MinimalWorker {
  onmessage: ((event: MessageEvent<RustRegexWorkerResponse>) => void) | null;
  onerror: ((event: Event | ErrorEvent) => void) | null;
  postMessage: (message: RustRegexWorkerRequest) => void;
  terminate: () => void;
}

export type WorkerFactory = () => MinimalWorker;

interface PendingJob {
  id: number;
  chunkKey: string;
  getScriptsJson: () => string;
  startPos: number;
  input: string;
  resolve: (response: RustRegexBatchResponse) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: MinimalWorker;
  busy: boolean;
  currentJob: PendingJob | null;
  knownChunkKeys: Set<string>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const MAX_KNOWN_KEYS_PER_WORKER = 32;

function getDeviceMemoryGb(): number | undefined {
  if (typeof navigator === "undefined") {
    return undefined;
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  return typeof nav.deviceMemory === "number" ? nav.deviceMemory : undefined;
}

function isLikelyMobileDevice(): boolean {
  if (isCapacitor) {
    return true;
  }
  if (typeof navigator === "undefined") {
    return false;
  }
  const deviceMem = getDeviceMemoryGb();
  if (deviceMem !== undefined && deviceMem <= 4) {
    return true;
  }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? "");
}

/**
 * Computes a conservative worker pool upper bound:
 * - Mobile / low-RAM (<= 4GB): 1-2 workers
 * - Desktop: 2-4 workers
 * - Non-worker runtimes (Node/Vitest without Worker): 0
 */
export function resolveDefaultMaxWorkers(): number {
  if (typeof Worker === "undefined") {
    return 0;
  }
  const cores =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency > 0
      ? navigator.hardwareConcurrency
      : 4;

  if (isLikelyMobileDevice()) {
    return Math.min(2, Math.max(1, Math.floor(cores / 2)));
  }
  return Math.min(4, Math.max(2, cores - 1));
}

function defaultWorkerFactory(): MinimalWorker {
  return new Worker(new URL("./rustRegexWorker.ts", import.meta.url), {
    type: "module",
  }) as unknown as MinimalWorker;
}

export class RustRegexWorkerPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingJob[] = [];
  private nextJobId = 1;
  private disabled = false;

  constructor(
    private readonly maxWorkers: number,
    private readonly workerFactory: WorkerFactory = defaultWorkerFactory,
    private readonly idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS,
  ) {}

  get isAvailable(): boolean {
    return !this.disabled && this.maxWorkers > 0;
  }

  get activeWorkerCount(): number {
    return this.slots.length;
  }

  runChunk(
    chunkKey: string,
    getScriptsJson: () => string,
    startPos: number,
    input: string,
  ): Promise<RustRegexBatchResponse> {
    if (!this.isAvailable) {
      return Promise.reject(new Error("RustRegexWorkerPool is unavailable"));
    }

    return new Promise<RustRegexBatchResponse>((resolve, reject) => {
      const job: PendingJob = {
        id: this.nextJobId++,
        chunkKey,
        getScriptsJson,
        startPos,
        input,
        resolve,
        reject,
      };
      this.queue.push(job);
      this.pump();
    });
  }

  clearCache(): void {
    for (const slot of this.slots) {
      slot.knownChunkKeys.clear();
      try {
        slot.worker.postMessage({ type: "clear_cache" });
      } catch {
        // Ignore terminated worker errors
      }
    }
  }

  terminateAll(): void {
    for (const slot of this.slots) {
      if (slot.idleTimer !== null) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = null;
      }
      if (slot.currentJob) {
        slot.currentJob.reject(new Error("Worker pool terminated"));
        slot.currentJob = null;
      }
      try {
        slot.worker.terminate();
      } catch {
        // Ignore
      }
    }
    this.slots.length = 0;

    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job?.reject(new Error("Worker pool terminated"));
    }
  }

  private pump(): void {
    while (this.queue.length > 0) {
      const job = this.queue[0];
      let slot = this.findIdleSlot(job.chunkKey);

      if (!slot && this.slots.length < this.maxWorkers) {
        slot = this.spawnSlot();
      }

      if (!slot) {
        return;
      }

      this.queue.shift();
      this.dispatch(slot, job);
    }
  }

  private findIdleSlot(chunkKey: string): WorkerSlot | undefined {
    // Prefer an idle worker that already has this script set compiled & cached
    let fallbackIdle: WorkerSlot | undefined;
    for (const slot of this.slots) {
      if (slot.busy) continue;
      if (slot.knownChunkKeys.has(chunkKey)) {
        return slot;
      }
      if (!fallbackIdle) {
        fallbackIdle = slot;
      }
    }
    return fallbackIdle;
  }

  private spawnSlot(): WorkerSlot | undefined {
    let worker: MinimalWorker;
    try {
      worker = this.workerFactory();
    } catch {
      // If workers cannot be spawned at all, disable the pool so callers fall back cleanly
      if (this.slots.length === 0) {
        this.disabled = true;
      }
      return undefined;
    }

    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentJob: null,
      knownChunkKeys: new Set<string>(),
      idleTimer: null,
    };

    worker.onmessage = (event: MessageEvent<RustRegexWorkerResponse>) => {
      this.handleWorkerMessage(slot, event.data);
    };
    worker.onerror = () => {
      this.handleWorkerError(slot);
    };

    this.slots.push(slot);
    return slot;
  }

  private dispatch(slot: WorkerSlot, job: PendingJob): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }

    slot.busy = true;
    slot.currentJob = job;

    const alreadyKnown = slot.knownChunkKeys.has(job.chunkKey);
    const request: RustRegexWorkerRequest = {
      type: "run_chunk",
      id: job.id,
      chunkKey: job.chunkKey,
      scriptsJson: alreadyKnown ? undefined : job.getScriptsJson(),
      startPos: job.startPos,
      input: job.input,
    };

    if (!alreadyKnown) {
      this.rememberChunkKey(slot, job.chunkKey);
    }

    try {
      slot.worker.postMessage(request);
    } catch (err) {
      this.handleWorkerError(
        slot,
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  }

  private rememberChunkKey(slot: WorkerSlot, chunkKey: string): void {
    slot.knownChunkKeys.delete(chunkKey);
    slot.knownChunkKeys.add(chunkKey);
    while (slot.knownChunkKeys.size > MAX_KNOWN_KEYS_PER_WORKER) {
      const oldest = slot.knownChunkKeys.values().next().value;
      if (oldest === undefined) break;
      slot.knownChunkKeys.delete(oldest);
    }
  }

  private handleWorkerMessage(
    slot: WorkerSlot,
    msg: RustRegexWorkerResponse,
  ): void {
    const job = slot.currentJob;
    if (!job || job.id !== msg.id) {
      return;
    }

    if (msg.type === "need_scripts") {
      // Worker evicted this chunkKey; re-send with scriptsJson once
      this.rememberChunkKey(slot, job.chunkKey);
      const retryReq: RustRegexWorkerRequest = {
        type: "run_chunk",
        id: job.id,
        chunkKey: job.chunkKey,
        scriptsJson: job.getScriptsJson(),
        startPos: job.startPos,
        input: job.input,
      };
      try {
        slot.worker.postMessage(retryReq);
      } catch (err) {
        this.handleWorkerError(
          slot,
          err instanceof Error ? err : new Error(String(err)),
        );
      }
      return;
    }

    slot.currentJob = null;
    slot.busy = false;

    if (msg.type === "result") {
      job.resolve(msg.response);
    } else {
      job.reject(new Error(msg.message));
    }

    if (this.queue.length > 0) {
      this.pump();
    } else {
      this.scheduleIdleTermination(slot);
    }
  }

  private handleWorkerError(slot: WorkerSlot, err?: Error): void {
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    const idx = this.slots.indexOf(slot);
    if (idx !== -1) {
      this.slots.splice(idx, 1);
    }
    try {
      slot.worker.terminate();
    } catch {
      // Ignore
    }
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;
    job?.reject(err ?? new Error("RustRegexWorker crashed"));

    if (this.queue.length > 0) {
      this.pump();
    }
  }

  private scheduleIdleTermination(slot: WorkerSlot): void {
    if (this.idleTimeoutMs <= 0) {
      return;
    }
    if (slot.idleTimer !== null) {
      clearTimeout(slot.idleTimer);
    }
    slot.idleTimer = setTimeout(() => {
      if (slot.busy) return;
      const idx = this.slots.indexOf(slot);
      if (idx !== -1) {
        this.slots.splice(idx, 1);
      }
      try {
        slot.worker.terminate();
      } catch {
        // Ignore
      }
    }, this.idleTimeoutMs);
  }
}

let sharedPool: RustRegexWorkerPool | null = null;

export function getRustRegexWorkerPool(): RustRegexWorkerPool | null {
  if (!sharedPool) {
    const maxWorkers = resolveDefaultMaxWorkers();
    if (maxWorkers <= 0) {
      return null;
    }
    sharedPool = new RustRegexWorkerPool(maxWorkers);
  }
  return sharedPool.isAvailable ? sharedPool : null;
}

export function clearRustRegexWorkerPoolCache(): void {
  sharedPool?.clearCache();
}

export function setRustRegexWorkerPoolForTest(
  pool: RustRegexWorkerPool | null,
): void {
  sharedPool?.terminateAll();
  sharedPool = pool;
}
