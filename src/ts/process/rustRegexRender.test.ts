import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { get, writable } from "svelte/store";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { character, customscript } from "../storage/database/schema";
import { settingsStore } from "../stores/domain/settingsStore.svelte";
import { CharEmotion } from "../stores.svelte";
import {
  initRustRegexFromBytes,
  isRustRegexReady,
  isRustRegexRenderEnabled,
  type RustRegexBatchResponse,
} from "./rustRegexRender";
import {
  RustRegexWorkerPool,
  setRustRegexWorkerPoolForTest,
  type MinimalWorker,
} from "./rustRegexWorkerPool";
import type {
  RustRegexWorkerRequest,
  RustRegexWorkerResponse,
} from "./rustRegexWorker";
import { processScriptFull, resetScriptCache } from "./scripts";
import { prepareRegexScripts } from "./regexPipeline";
import {
  register_script_set as wasmRegisterScriptSet,
  run_registered_batch as wasmRunRegisteredBatch,
} from "../../../packages/rust-render-wasm/pkg/rust_render_wasm.js";

vi.mock("../authorNote", () => ({
  readNote: async (): Promise<string> => "",
}));

vi.mock("../globalApi.svelte", () => ({
  downloadFile: async (): Promise<boolean> => true,
  aiWatermarkingLawApplies: (): boolean => false,
  getFileSrc: (): Promise<string> => Promise.resolve(""),
}));

vi.mock("../alert", () => ({
  alertError: (): void => {},
  alertNormal: (): void => {},
}));

vi.mock("./modules", () => ({
  getModuleAssets: (): [string, string, string][] => [],
  getModuleRegexScripts: (): customscript[] => [],
  getModuleLorebooks: (): never[] => [],
  getModules: (): never[] => [],
}));

vi.mock("./scriptings", () => ({
  runLuaEditTrigger: async <T>(
    _char: unknown,
    _mode: unknown,
    data: T,
  ): Promise<T> => data,
}));

vi.mock("./triggers", () => ({
  runTrigger: async (): Promise<null> => null,
}));

vi.mock("../plugins/plugins.svelte", () => ({
  pluginV2: {
    editinput: new Set<(content: string) => string | Promise<string>>(),
    editoutput: new Set<(content: string) => string | Promise<string>>(),
    editprocess: new Set<(content: string) => string | Promise<string>>(),
    editdisplay: new Set<(content: string) => string | Promise<string>>(),
  },
}));

vi.mock("../stores/domain/presetStore.svelte", () => ({
  presetStore: {
    state: {
      regex: [] as customscript[],
      aiModel: "gpt-4o",
      subModel: "gpt-4o-mini",
      maxContext: 8192,
      mainPrompt: "",
      jailbreak: "",
      globalNote: "",
      templateDefaultVariables: "",
    },
  },
}));

vi.mock("../stores/domain/characterStore.svelte", () => ({
  characterStore: {
    selectedId: 0,
    currentCharacter: null,
    currentChat: null,
    characters: [
      {
        type: "character" as const,
        chaId: "char-test",
        name: "Alice",
        nickname: "",
        chatPage: 0,
        emotionImages: [["happy", "happy.png"]] as [string, string][],
        chats: [
          {
            id: "chat-test",
            note: "",
            fmIndex: -1,
            scriptstate: {} as Record<string, string>,
            message: [{ role: "char" as const, data: "hi" }],
          },
        ],
      },
    ],
  },
}));

vi.mock("../stores/domain/settingsStore.svelte", () => ({
  settingsStore: {
    state: {
      username: "Bob",
      language: "en",
      useExperimental: false,
      useRustRegexRender: false,
      dynamicAssets: false,
      globalChatVariables: {} as Record<string, string>,
      personas: [{ name: "Bob", personaPrompt: "" }],
      selectedPersona: 0,
    },
  },
}));

vi.mock("../stores.svelte", () => ({
  CharEmotion: writable<Record<string, [string, string, number][]>>({}),
  scriptCacheRevision: 0,
  selectedCharID: writable<number>(0),
  CurrentTriggerIdStore: writable<string | null>(null),
}));

type TestCharacter = Pick<
  character,
  | "type"
  | "chaId"
  | "name"
  | "nickname"
  | "chatPage"
  | "emotionImages"
  | "customscript"
  | "chats"
>;

function makeChar(customscript: customscript[]): character {
  const testChar: TestCharacter = {
    type: "character",
    chaId: "char-test",
    name: "Alice",
    nickname: "",
    chatPage: 0,
    emotionImages: [["happy", "happy.png"]],
    customscript,
    chats: [],
  };
  return testChar as character;
}

async function runBoth(input: string, scripts: customscript[]) {
  const char = makeChar(scripts);

  // Baseline JS path (experimental flag off)
  settingsStore.state.useExperimental = false;
  settingsStore.state.useRustRegexRender = false;
  CharEmotion.set({});
  resetScriptCache();
  const jsRes = await processScriptFull(char, input, "editdisplay", 0);
  const jsEmo = get(CharEmotion);

  // Experimental Rust WASM path (both flags on)
  settingsStore.state.useExperimental = true;
  settingsStore.state.useRustRegexRender = true;
  CharEmotion.set({});
  resetScriptCache();
  const rustRes = await processScriptFull(char, input, "editdisplay", 0);
  const rustEmo = get(CharEmotion);

  return { jsRes, rustRes, jsEmo, rustEmo };
}

describe("Rust Regex Render Engine (Phase 0 + Phase 1)", () => {
  beforeAll(async () => {
    const wasmPath = resolve(
      process.cwd(),
      "packages/rust-render-wasm/pkg/rust_render_wasm_bg.wasm",
    );
    const bytes = readFileSync(wasmPath);
    await initRustRegexFromBytes(bytes);
    expect(isRustRegexReady()).toBe(true);
  });

  beforeEach(() => {
    settingsStore.state.useExperimental = false;
    settingsStore.state.useRustRegexRender = false;
    CharEmotion.set({});
    resetScriptCache();
  });

  test("feature flag gate requires both useExperimental and useRustRegexRender", () => {
    expect(
      isRustRegexRenderEnabled({
        useExperimental: false,
        useRustRegexRender: false,
      }),
    ).toBe(false);
    expect(
      isRustRegexRenderEnabled({
        useExperimental: false,
        useRustRegexRender: true,
      }),
    ).toBe(false);
    expect(
      isRustRegexRenderEnabled({
        useExperimental: true,
        useRustRegexRender: false,
      }),
    ).toBe(false);
    expect(
      isRustRegexRenderEnabled({
        useExperimental: true,
        useRustRegexRender: true,
      }),
    ).toBe(true);
  });

  test("matches JS output for standard regex, ordering, HTML newlines, and lookaround", async () => {
    const scripts: customscript[] = [
      {
        comment: "lower order runs second",
        in: "HP: (\\d+)",
        out: '<span class="hp">$1</span>',
        type: "editdisplay",
        ableFlag: true,
        flag: "g<order 1><no_end_nl>",
      },
      {
        comment: "higher order runs first",
        in: "\\[STATUS\\]",
        out: "HP: 100",
        type: "editdisplay",
        ableFlag: true,
        flag: "g<order 10>",
      },
      {
        comment: "lookbehind + lookahead (fancy-regex compat path)",
        in: "(?<=\\*\\*)([^*]+)(?=\\*\\*)",
        out: "<em>$1</em>",
        type: "editdisplay",
        ableFlag: true,
        flag: "g<no_end_nl>",
      },
      {
        comment: "data placeholder + $n newline",
        in: "END",
        out: "{{data}}$n---",
        type: "editdisplay",
        ableFlag: false,
      },
    ];

    const { jsRes, rustRes } = await runBoth(
      "[STATUS] **Alert** END",
      scripts,
    );
    expect(rustRes.data).toBe(jsRes.data);
  });

  test("matches JS output when replacement introduces CBS and with <cbs> input pattern", async () => {
    const scripts: customscript[] = [
      {
        comment: "inject CBS token",
        in: "HERO",
        out: "{{user}}",
        type: "editdisplay",
        ableFlag: false,
      },
      {
        comment: "match dynamically evaluated <cbs> pattern",
        in: "{{user}}",
        out: "<strong>$&</strong>",
        type: "editdisplay",
        ableFlag: true,
        flag: "g<cbs><no_end_nl>",
      },
    ];

    const { jsRes, rustRes } = await runBoth("Hello HERO!", scripts);
    expect(rustRes.data).toBe(jsRes.data);
    expect(rustRes.data).toMatch(/^Hello <strong>.+<\/strong>!$/);
  });

  test("matches JS output for @@move_top, @@move_bottom, and @@emo side effects", async () => {
    const scripts: customscript[] = [
      {
        comment: "move status block to top",
        in: "<hud>(.*?)</hud>",
        out: "@@move_top <div class='hud'>$1</div>",
        type: "editdisplay",
        ableFlag: true,
        flag: "s<no_end_nl>",
      },
      {
        comment: "side effect emotion change",
        in: "smiles",
        out: "@@emo happy",
        type: "editdisplay",
        ableFlag: false,
      },
      {
        comment: "post-side-effect pure replacement",
        in: "world",
        out: "WORLD",
        type: "editdisplay",
        ableFlag: false,
      },
    ];

    const { jsRes, rustRes, jsEmo, rustEmo } = await runBoth(
      "Alice smiles at world <hud>Lv.5</hud>",
      scripts,
    );
    expect(rustRes.data).toBe(jsRes.data);
    expect(rustRes.emoChanged).toBe(jsRes.emoChanged);
    expect(rustEmo["char-test"]?.[0]?.[0]).toBe(jsEmo["char-test"]?.[0]?.[0]);
  });

  test("prepareRegexScripts classifies side effects and unsupported flags cleanly", () => {
    const prepared = prepareRegexScripts(
      [
        {
          comment: "sticky flag",
          in: "abc",
          out: "xyz",
          type: "editdisplay",
          ableFlag: true,
          flag: "y",
        },
        {
          comment: "normal",
          in: "abc",
          out: "xyz",
          type: "editdisplay",
          ableFlag: false,
        },
      ],
      "editdisplay",
    );
    expect(prepared[0].canRunInRust).toBe(false);
    expect(prepared[1].canRunInRust).toBe(true);
  });

  test("RustRegexWorkerPool distributes concurrent messages, reuses script sets, and terminates idle workers", async () => {
    let scriptsSentCount = 0;
    let terminatedCount = 0;
    const workerSetIds = new WeakMap<MinimalWorker, Map<string, number>>();

    const createMockWorker = (): MinimalWorker => {
      const sets = new Map<string, number>();
      const worker: MinimalWorker = {
        onmessage: null,
        onerror: null,
        postMessage(msg: RustRegexWorkerRequest) {
          if (msg.type === "clear_cache") {
            sets.clear();
            return;
          }
          if (msg.scriptsJson !== undefined) {
            scriptsSentCount++;
          }
          queueMicrotask(() => {
            let setId = sets.get(msg.chunkKey);
            if (setId === undefined) {
              if (!msg.scriptsJson) {
                const need: RustRegexWorkerResponse = {
                  type: "need_scripts",
                  id: msg.id,
                };
                worker.onmessage?.({ data: need } as MessageEvent<RustRegexWorkerResponse>);
                return;
              }
              setId = wasmRegisterScriptSet(msg.chunkKey, msg.scriptsJson);
              sets.set(msg.chunkKey, setId);
            }
            const raw = wasmRunRegisteredBatch(setId, msg.startPos, msg.input);
            const parsed = JSON.parse(raw) as RustRegexBatchResponse;
            const reply: RustRegexWorkerResponse = {
              type: "result",
              id: msg.id,
              response: parsed,
            };
            worker.onmessage?.({ data: reply } as MessageEvent<RustRegexWorkerResponse>);
          });
        },
        terminate() {
          terminatedCount++;
        },
      };
      workerSetIds.set(worker, sets);
      return worker;
    };

    const pool = new RustRegexWorkerPool(2, createMockWorker, 30);
    setRustRegexWorkerPoolForTest(pool);

    try {
      const scripts: customscript[] = [
        {
          comment: "wrap HP",
          in: "HP:(\\d+)",
          out: "<b>$1</b>",
          type: "editdisplay",
          ableFlag: true,
          flag: "g<no_end_nl>",
        },
      ];
      const char = makeChar(scripts);
      settingsStore.state.useExperimental = true;
      settingsStore.state.useRustRegexRender = true;

      // Fire 12 concurrent messages simultaneously (simulating chat room load)
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          processScriptFull(char, `Msg #${i} HP:${100 + i}`, "editdisplay", i),
        ),
      );

      for (let i = 0; i < 12; i++) {
        expect(results[i].data).toBe(`Msg #${i} <b>${100 + i}</b>`);
      }
      // At most 2 workers spawned, so scriptsJson was sent at most twice across 12 messages
      expect(pool.activeWorkerCount).toBeLessThanOrEqual(2);
      expect(scriptsSentCount).toBeLessThanOrEqual(2);

      // Wait for idle auto-termination (30ms timeout)
      await new Promise((r) => setTimeout(r, 80));
      expect(pool.activeWorkerCount).toBe(0);
      expect(terminatedCount).toBeGreaterThanOrEqual(1);
    } finally {
      setRustRegexWorkerPoolForTest(null);
    }
  });

  test("falls back cleanly to main-thread WASM/JS if a worker crashes", async () => {
    const createCrashingWorker = (): MinimalWorker => {
      const worker: MinimalWorker = {
        onmessage: null,
        onerror: null,
        postMessage() {
          queueMicrotask(() => {
            worker.onerror?.(new Event("error"));
          });
        },
        terminate() {},
      };
      return worker;
    };

    const pool = new RustRegexWorkerPool(1, createCrashingWorker, 0);
    setRustRegexWorkerPoolForTest(pool);

    try {
      const scripts: customscript[] = [
        {
          comment: "replace",
          in: "hello",
          out: "HELLO",
          type: "editdisplay",
          ableFlag: false,
        },
      ];
      const char = makeChar(scripts);
      settingsStore.state.useExperimental = true;
      settingsStore.state.useRustRegexRender = true;

      const res = await processScriptFull(char, "hello world", "editdisplay", 0);
      expect(res.data).toBe("HELLO world");
    } finally {
      setRustRegexWorkerPoolForTest(null);
    }
  });
});
