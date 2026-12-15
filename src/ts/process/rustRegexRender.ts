import type {
  PreparedRegexScript,
  RustRegexScriptInput,
} from "./regexPipeline";

type RunBatchFn = (input: string, scriptsJson: string) => string;
type ClearCacheFn = () => void;

export interface RustRegexBatchResponse {
  ok: boolean;
  status: "done" | "needs_cbs" | "fallback" | "error";
  data: string;
  next_index?: number;
  matched_count: number;
  fast_hits: number;
  fancy_hits: number;
  error?: string;
}

let wasmRunBatch: RunBatchFn | null = null;
let wasmClearCache: ClearCacheFn | null = null;
let loadPromise: Promise<boolean> | null = null;
let loadFailed = false;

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
  wasmClearCache = mod.clear_regex_cache;
  loadFailed = false;
  return true;
}

export function clearRustRegexCache(): void {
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
  wasmClearCache = null;
  loadPromise = null;
  loadFailed = false;
}

/**
 * Executes a prepared list of regex scripts using the Rust WASM engine
 * in contiguous pure chunks, pausing for host CBS evaluation only when a
 * replacement actually produces CBS tokens, and gracefully falling back to
 * the JS executor for side effects or unsupported regex syntax.
 */
export function runRustRegexPipeline(
  initialData: string,
  prepared: readonly PreparedRegexScript[],
  runCbs: (text: string) => string,
  runSingleJsScript: (script: PreparedRegexScript, currentData: string) => string,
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
    const chunk: RustRegexScriptInput[] = [];
    let chunkEnd = cursor;
    while (chunkEnd < prepared.length) {
      const item = prepared[chunkEnd];
      if (!item.canRunInRust) {
        break;
      }
      if (chunkEnd > cursor && item.hasCbsIn) {
        break;
      }

      const pattern = item.hasCbsIn ? runCbs(item.rawIn) : item.rawIn;
      chunk.push({
        pattern,
        replacement: item.outTemplate,
        flags: item.flags,
        kind: item.kind as "replace" | "move_top" | "move_bottom",
        index: chunkEnd,
      });
      chunkEnd++;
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
      console.warn(
        "[RustRegexRender] Engine error; falling back to JS:",
        parsed.error,
      );
      for (let i = cursor; i < prepared.length; i++) {
        data = runSingleJsScript(prepared[i], data);
      }
      return data;
    }

    if (parsed.status === "done") {
      data = parsed.data;
      cursor = chunkEnd;
      continue;
    }

    if (parsed.status === "needs_cbs") {
      data = runCbs(parsed.data);
      cursor =
        typeof parsed.next_index === "number" && parsed.next_index > cursor
          ? parsed.next_index
          : chunkEnd;
      continue;
    }

    if (parsed.status === "fallback") {
      data = parsed.data;
      const failIndex =
        typeof parsed.next_index === "number" &&
        parsed.next_index >= cursor &&
        parsed.next_index < chunkEnd
          ? parsed.next_index
          : cursor;
      data = runSingleJsScript(prepared[failIndex], data);
      cursor = failIndex + 1;
      continue;
    }

    // Unexpected status: fall back cleanly for the remainder
    for (let i = cursor; i < prepared.length; i++) {
      data = runSingleJsScript(prepared[i], data);
    }
    return data;
  }

  return data;
}
