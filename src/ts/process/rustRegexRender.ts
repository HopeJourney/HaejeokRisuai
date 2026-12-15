import type {
  PreparedRegexScript,
  RustRegexScriptInput,
} from "./regexPipeline";
import {
  clearRustRegexWorkerPoolCache,
  getRustRegexWorkerPool,
} from "./rustRegexWorkerPool";

type RunBatchFn = (input: string, scriptsJson: string) => string;
type RegisterScriptSetFn = (setKey: string, scriptsJson: string) => number;
type RunRegisteredBatchFn = (
  setId: number,
  startPos: number,
  input: string,
) => string;
type ClearCacheFn = () => void;

export interface RustRegexBatchResponse {
  ok: boolean;
  status: "done" | "needs_cbs" | "fallback" | "cache_miss" | "error";
  data: string;
  next_index?: number;
  next_pos?: number;
  matched_count: number;
  fast_hits: number;
  fancy_hits: number;
  error?: string;
}

const MAX_TS_SET_CACHE_ENTRIES = 32;

let wasmRunBatch: RunBatchFn | null = null;
let wasmRegisterScriptSet: RegisterScriptSetFn | null = null;
let wasmRunRegisteredBatch: RunRegisteredBatchFn | null = null;
let wasmClearCache: ClearCacheFn | null = null;
let loadPromise: Promise<boolean> | null = null;
let loadFailed = false;

const registeredSetIds = new Map<string, number>();

export function isRustRegexRenderEnabled(
  db:
    | {
        useExperimental?: boolean;
        useRustRegexRender?: boolean;
      }
    | undefined,
): boolean {
  return Boolean(db?.useExperimental && db?.useRustRegexRender);
}

export function isRustRegexReady(): boolean {
  return wasmRunBatch !== null;
}

export function ensureRustRegexLoaded(): Promise<boolean> {
  if (wasmRunBatch !== null) {
    return Promise.resolve(true);
  }
  if (loadFailed) {
    return Promise.resolve(false);
  }
  if (!loadPromise) {
    loadPromise = import(
      "../../../packages/rust-render-wasm/pkg/rust_render_wasm.js"
    )
      .then(async (mod) => {
        await mod.default();
        wasmRunBatch = mod.run_regex_batch;
        wasmRegisterScriptSet = mod.register_script_set;
        wasmRunRegisteredBatch = mod.run_registered_batch;
        wasmClearCache = mod.clear_regex_cache;
        return true;
      })
      .catch((err) => {
        console.warn("[RustRegexRender] Failed to initialize WASM module:", err);
        loadFailed = true;
        loadPromise = null;
        return false;
      });
  }
  return loadPromise;
}

export async function initRustRegexFromBytes(
  wasmBytes: BufferSource | WebAssembly.Module,
): Promise<boolean> {
  const mod = await import(
    "../../../packages/rust-render-wasm/pkg/rust_render_wasm.js"
  );
  mod.initSync({ module: wasmBytes });
  wasmRunBatch = mod.run_regex_batch;
  wasmRegisterScriptSet = mod.register_script_set;
  wasmRunRegisteredBatch = mod.run_registered_batch;
  wasmClearCache = mod.clear_regex_cache;
  registeredSetIds.clear();
  loadFailed = false;
  return true;
}

export function clearRustRegexCache(): void {
  registeredSetIds.clear();
  clearRustRegexWorkerPoolCache();
  if (wasmClearCache) {
    try {
      wasmClearCache();
    } catch {
      // Ignore cache clear failures
    }
  }
}

export function resetRustRegexForTest(): void {
  clearRustRegexCache();
  wasmRunBatch = null;
  wasmRegisterScriptSet = null;
  wasmRunRegisteredBatch = null;
  wasmClearCache = null;
  loadPromise = null;
  loadFailed = false;
}

function buildChunkKey(
  prepared: readonly PreparedRegexScript[],
  start: number,
  end: number,
  resolvedFirstPattern: string,
): string {
  let key = `${start}:${end}`;
  for (let i = start; i < end; i++) {
    const item = prepared[i];
    const pat = i === start ? resolvedFirstPattern : item.rawIn;
    key += `\0${pat}\x01${item.outTemplate}\x01${item.flags}\x01${item.kind}`;
  }
  return key;
}

function getOrRegisterChunkSetId(
  chunkKey: string,
  prepared: readonly PreparedRegexScript[],
  start: number,
  end: number,
  resolvedFirstPattern: string,
): number {
  if (!wasmRegisterScriptSet) {
    return 0;
  }

  const cached = registeredSetIds.get(chunkKey);
  if (cached !== undefined) {
    registeredSetIds.delete(chunkKey);
    registeredSetIds.set(chunkKey, cached);
    return cached;
  }

  const chunk: RustRegexScriptInput[] = [];
  for (let i = start; i < end; i++) {
    const item = prepared[i];
    chunk.push({
      pattern: i === start ? resolvedFirstPattern : item.rawIn,
      replacement: item.outTemplate,
      flags: item.flags,
      kind: item.kind as "replace" | "move_top" | "move_bottom",
      index: i,
    });
  }

  const id = wasmRegisterScriptSet(chunkKey, JSON.stringify(chunk));
  if (id !== 0) {
    registeredSetIds.set(chunkKey, id);
    while (registeredSetIds.size > MAX_TS_SET_CACHE_ENTRIES) {
      const oldest = registeredSetIds.keys().next().value;
      if (oldest === undefined) break;
      registeredSetIds.delete(oldest);
    }
  }
  return id;
}

export function canUseRustRegexWorkerPool(): boolean {
  const pool = getRustRegexWorkerPool();
  return pool !== null && pool.isAvailable;
}

/**
 * Executes a prepared list of regex scripts asynchronously using the
 * multi-threaded Web Worker Pool when available (offloading regex work from
 * the main thread and parallelizing concurrent messages), falling back to
 * main-thread WASM or JS automatically when Workers are unavailable or fail.
 */
export async function runRustRegexPipelineAsync(
  initialData: string,
  prepared: readonly PreparedRegexScript[],
  runCbs: (text: string) => string,
  runSingleJsScript: (
    script: PreparedRegexScript,
    currentData: string,
  ) => string,
): Promise<string | null> {
  const pool = getRustRegexWorkerPool();
  if (!pool || !pool.isAvailable) {
    return runRustRegexPipeline(initialData, prepared, runCbs, runSingleJsScript);
  }

  let data = initialData;
  let cursor = 0;

  while (cursor < prepared.length) {
    const current = prepared[cursor];
    if (!current.canRunInRust) {
      data = runSingleJsScript(current, data);
      cursor++;
      continue;
    }

    let chunkEnd = cursor + 1;
    while (chunkEnd < prepared.length) {
      const item = prepared[chunkEnd];
      if (!item.canRunInRust || item.hasCbsIn) {
        break;
      }
      chunkEnd++;
    }

    const firstPattern = current.hasCbsIn
      ? runCbs(current.rawIn)
      : current.rawIn;
    const chunkKey = buildChunkKey(prepared, cursor, chunkEnd, firstPattern);
    const getScriptsJson = (): string => {
      const chunk: RustRegexScriptInput[] = [];
      for (let i = cursor; i < chunkEnd; i++) {
        const item = prepared[i];
        chunk.push({
          pattern: i === cursor ? firstPattern : item.rawIn,
          replacement: item.outTemplate,
          flags: item.flags,
          kind: item.kind as "replace" | "move_top" | "move_bottom",
          index: i,
        });
      }
      return JSON.stringify(chunk);
    };

    let pos = 0;
    const chunkLen = chunkEnd - cursor;

    while (pos < chunkLen) {
      let parsed: RustRegexBatchResponse;
      try {
        parsed = await pool.runChunk(chunkKey, getScriptsJson, pos, data);
      } catch (err) {
        console.warn(
          "[RustRegexRender] Worker pool failed; falling back to main-thread executor:",
          err,
        );
        const remaining = prepared.slice(cursor + pos);
        const syncRes = runRustRegexPipeline(
          data,
          remaining,
          runCbs,
          runSingleJsScript,
        );
        if (syncRes !== null) {
          return syncRes;
        }
        for (let i = cursor + pos; i < prepared.length; i++) {
          data = runSingleJsScript(prepared[i], data);
        }
        return data;
      }

      if (!parsed.ok) {
        console.warn(
          "[RustRegexRender] Worker engine error; falling back to JS:",
          parsed.error,
        );
        for (let i = cursor + pos; i < prepared.length; i++) {
          data = runSingleJsScript(prepared[i], data);
        }
        return data;
      }

      if (parsed.status === "done") {
        data = parsed.data;
        pos = chunkLen;
        break;
      }

      if (parsed.status === "needs_cbs") {
        data = runCbs(parsed.data);
        pos =
          typeof parsed.next_pos === "number" && parsed.next_pos > pos
            ? parsed.next_pos
            : chunkLen;
        continue;
      }

      if (parsed.status === "fallback") {
        data = parsed.data;
        const failIndex =
          typeof parsed.next_index === "number" &&
          parsed.next_index >= cursor &&
          parsed.next_index < chunkEnd
            ? parsed.next_index
            : cursor + pos;
        data = runSingleJsScript(prepared[failIndex], data);
        pos =
          typeof parsed.next_pos === "number" && parsed.next_pos > pos
            ? parsed.next_pos
            : failIndex - cursor + 1;
        continue;
      }

      for (let i = cursor + pos; i < prepared.length; i++) {
        data = runSingleJsScript(prepared[i], data);
      }
      return data;
    }

    cursor = chunkEnd;
  }

  return data;
}
export function runRustRegexPipeline(
  initialData: string,
  prepared: readonly PreparedRegexScript[],
  runCbs: (text: string) => string,
  runSingleJsScript: (
    script: PreparedRegexScript,
    currentData: string,
  ) => string,
): string | null {
  if (!wasmRunBatch) {
    return null;
  }

  let data = initialData;
  let cursor = 0;

  while (cursor < prepared.length) {
    const current = prepared[cursor];
    if (!current.canRunInRust) {
      data = runSingleJsScript(current, data);
      cursor++;
      continue;
    }

    // Build a contiguous chunk of pure Rust-eligible scripts.
    // If a script after the first has `<cbs>` in its input pattern, stop before it
    // so any prior CBS variable mutations are reflected before evaluating its pattern.
    let chunkEnd = cursor + 1;
    while (chunkEnd < prepared.length) {
      const item = prepared[chunkEnd];
      if (!item.canRunInRust || item.hasCbsIn) {
        break;
      }
      chunkEnd++;
    }

    const firstPattern = current.hasCbsIn
      ? runCbs(current.rawIn)
      : current.rawIn;

    if (wasmRegisterScriptSet && wasmRunRegisteredBatch) {
      const chunkKey = buildChunkKey(prepared, cursor, chunkEnd, firstPattern);
      let setId = getOrRegisterChunkSetId(
        chunkKey,
        prepared,
        cursor,
        chunkEnd,
        firstPattern,
      );

      if (setId !== 0) {
        let pos = 0;
        const chunkLen = chunkEnd - cursor;

        while (pos < chunkLen) {
          let parsed: RustRegexBatchResponse;
          try {
            const raw = wasmRunRegisteredBatch(setId, pos, data);
            parsed = JSON.parse(raw) as RustRegexBatchResponse;
          } catch (err) {
            console.warn(
              "[RustRegexRender] WASM registered batch failed; falling back to JS:",
              err,
            );
            for (let i = cursor + pos; i < prepared.length; i++) {
              data = runSingleJsScript(prepared[i], data);
            }
            return data;
          }

          if (parsed.status === "cache_miss") {
            // Re-register once if evicted on the Rust side
            registeredSetIds.delete(chunkKey);
            setId = getOrRegisterChunkSetId(
              chunkKey,
              prepared,
              cursor,
              chunkEnd,
              firstPattern,
            );
            if (setId === 0) {
              for (let i = cursor + pos; i < prepared.length; i++) {
                data = runSingleJsScript(prepared[i], data);
              }
              return data;
            }
            continue;
          }

          if (!parsed.ok) {
            console.warn(
              "[RustRegexRender] Engine error; falling back to JS:",
              parsed.error,
            );
            for (let i = cursor + pos; i < prepared.length; i++) {
              data = runSingleJsScript(prepared[i], data);
            }
            return data;
          }

          if (parsed.status === "done") {
            data = parsed.data;
            pos = chunkLen;
            break;
          }

          if (parsed.status === "needs_cbs") {
            data = runCbs(parsed.data);
            pos =
              typeof parsed.next_pos === "number" && parsed.next_pos > pos
                ? parsed.next_pos
                : chunkLen;
            continue;
          }

          if (parsed.status === "fallback") {
            data = parsed.data;
            const failIndex =
              typeof parsed.next_index === "number" &&
              parsed.next_index >= cursor &&
              parsed.next_index < chunkEnd
                ? parsed.next_index
                : cursor + pos;
            data = runSingleJsScript(prepared[failIndex], data);
            pos =
              typeof parsed.next_pos === "number" && parsed.next_pos > pos
                ? parsed.next_pos
                : failIndex - cursor + 1;
            continue;
          }

          for (let i = cursor + pos; i < prepared.length; i++) {
            data = runSingleJsScript(prepared[i], data);
          }
          return data;
        }

        cursor = chunkEnd;
        continue;
      }
    }

    // Legacy single-shot path (fallback if registration fails)
    const chunk: RustRegexScriptInput[] = [];
    for (let i = cursor; i < chunkEnd; i++) {
      const item = prepared[i];
      chunk.push({
        pattern: i === cursor ? firstPattern : item.rawIn,
        replacement: item.outTemplate,
        flags: item.flags,
        kind: item.kind as "replace" | "move_top" | "move_bottom",
        index: i,
      });
    }

    let parsed: RustRegexBatchResponse;
    try {
      const raw = wasmRunBatch(data, JSON.stringify(chunk));
      parsed = JSON.parse(raw) as RustRegexBatchResponse;
    } catch (err) {
      console.warn(
        "[RustRegexRender] WASM batch failed; falling back to JS:",
        err,
      );
      for (let i = cursor; i < prepared.length; i++) {
        data = runSingleJsScript(prepared[i], data);
      }
      return data;
    }

    if (!parsed.ok) {
      for (let i = cursor; i < prepared.length; i++) {
        data = runSingleJsScript(prepared[i], data);
      }
      return data;
    }

    if (parsed.status === "done") {
      data = parsed.data;
      cursor = chunkEnd;
    } else if (parsed.status === "needs_cbs") {
      data = runCbs(parsed.data);
      cursor =
        typeof parsed.next_index === "number" && parsed.next_index > cursor
          ? parsed.next_index
          : chunkEnd;
    } else if (parsed.status === "fallback") {
      data = parsed.data;
      const failIndex =
        typeof parsed.next_index === "number" &&
        parsed.next_index >= cursor &&
        parsed.next_index < chunkEnd
          ? parsed.next_index
          : cursor;
      data = runSingleJsScript(prepared[failIndex], data);
      cursor = failIndex + 1;
    } else {
      for (let i = cursor; i < prepared.length; i++) {
        data = runSingleJsScript(prepared[i], data);
      }
      return data;
    }
  }

  return data;
}
