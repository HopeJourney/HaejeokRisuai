import type { RustRegexBatchResponse } from "./rustRegexRender";

export type RustRegexWorkerRequest =
  | {
      type: "run_chunk";
      id: number;
      chunkKey: string;
      scriptsJson?: string;
      startPos: number;
      input: string;
    }
  | {
      type: "clear_cache";
    };

export type RustRegexWorkerResponse =
  | {
      type: "result";
      id: number;
      response: RustRegexBatchResponse;
    }
  | {
      type: "need_scripts";
      id: number;
    }
  | {
      type: "error";
      id: number;
      message: string;
    };

interface WasmBindings {
  register_script_set: (setKey: string, scriptsJson: string) => number;
  run_registered_batch: (
    setId: number,
    startPos: number,
    input: string,
  ) => string;
  clear_regex_cache: () => void;
}

const MAX_WORKER_SET_CACHE = 32;
let wasmPromise: Promise<WasmBindings> | null = null;
const registeredSets = new Map<string, number>();

function loadWasm(): Promise<WasmBindings> {
  if (!wasmPromise) {
    wasmPromise = import(
      "../../../packages/rust-render-wasm/pkg/rust_render_wasm.js"
    ).then(async (mod) => {
      await mod.default();
      return {
        register_script_set: mod.register_script_set,
        run_registered_batch: mod.run_registered_batch,
        clear_regex_cache: mod.clear_regex_cache,
      };
    });
  }
  return wasmPromise;
}

function recordSetId(chunkKey: string, setId: number): void {
  registeredSets.delete(chunkKey);
  registeredSets.set(chunkKey, setId);
  while (registeredSets.size > MAX_WORKER_SET_CACHE) {
    const oldest = registeredSets.keys().next().value;
    if (oldest === undefined) break;
    registeredSets.delete(oldest);
  }
}

self.onmessage = async (event: MessageEvent<RustRegexWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === "clear_cache") {
    registeredSets.clear();
    if (wasmPromise) {
      try {
        const wasm = await wasmPromise;
        wasm.clear_regex_cache();
      } catch {
        // Ignore clear failures
      }
    }
    return;
  }

  try {
    const wasm = await loadWasm();
    let setId = registeredSets.get(msg.chunkKey);

    if (setId === undefined) {
      if (!msg.scriptsJson) {
        const reply: RustRegexWorkerResponse = {
          type: "need_scripts",
          id: msg.id,
        };
        self.postMessage(reply);
        return;
      }
      setId = wasm.register_script_set(msg.chunkKey, msg.scriptsJson);
      if (setId === 0) {
        const reply: RustRegexWorkerResponse = {
          type: "error",
          id: msg.id,
          message: "Failed to register script set in worker",
        };
        self.postMessage(reply);
        return;
      }
      recordSetId(msg.chunkKey, setId);
    }

    let raw = wasm.run_registered_batch(setId, msg.startPos, msg.input);
    let parsed = JSON.parse(raw) as RustRegexBatchResponse;

    if (parsed.status === "cache_miss") {
      registeredSets.delete(msg.chunkKey);
      if (!msg.scriptsJson) {
        const reply: RustRegexWorkerResponse = {
          type: "need_scripts",
          id: msg.id,
        };
        self.postMessage(reply);
        return;
      }
      setId = wasm.register_script_set(msg.chunkKey, msg.scriptsJson);
      if (setId === 0) {
        const reply: RustRegexWorkerResponse = {
          type: "error",
          id: msg.id,
          message: "Failed to re-register script set in worker",
        };
        self.postMessage(reply);
        return;
      }
      recordSetId(msg.chunkKey, setId);
      raw = wasm.run_registered_batch(setId, msg.startPos, msg.input);
      parsed = JSON.parse(raw) as RustRegexBatchResponse;
    }

    const reply: RustRegexWorkerResponse = {
      type: "result",
      id: msg.id,
      response: parsed,
    };
    self.postMessage(reply);
  } catch (err) {
    const reply: RustRegexWorkerResponse = {
      type: "error",
      id: msg.id,
      message: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(reply);
  }
};
