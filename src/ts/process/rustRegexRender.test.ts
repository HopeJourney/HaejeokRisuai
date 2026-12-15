import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writable } from "svelte/store";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { character, customscript } from "../storage/database/schema";
import { settingsStore } from "../stores/domain/settingsStore.svelte";
import { CharEmotion } from "../stores.svelte";
import { get } from "svelte/store";
import {
  initRustRegexFromBytes,
  isRustRegexReady,
  isRustRegexRenderEnabled,
} from "./rustRegexRender";
import { processScriptFull, resetScriptCache } from "./scripts";
import { prepareRegexScripts } from "./regexPipeline";

vi.mock(import("../authorNote"), () => ({
  readNote: async () => "",
}));

vi.mock(import("../globalApi.svelte"), () => ({
  downloadFile: async () => true,
  aiWatermarkingLawApplies: () => false,
  getFileSrc: () => Promise.resolve(""),
}));

vi.mock(import("../alert"), () => ({
  alertError: () => {},
  alertNormal: () => {},
}));

vi.mock(import("./modules"), () => ({
  getModuleAssets: () => [],
  getModuleRegexScripts: () => [],
  getModuleLorebooks: () => [],
  getModules: () => [],
}));

vi.mock(
  import("./scriptings"),
  () =>
    ({
      runLuaEditTrigger: async (_char: unknown, _mode: unknown, data: unknown) =>
        data,
    }) as any,
);

vi.mock(import("./triggers"), () => ({
  runTrigger: async () => null,
}));

vi.mock(
  import("../plugins/plugins.svelte"),
  () =>
    ({
      pluginV2: {
        editinput: new Set(),
        editoutput: new Set(),
        editprocess: new Set(),
        editdisplay: new Set(),
      },
    }) as any,
);

vi.mock(
  import("../stores/domain/presetStore.svelte"),
  () =>
    ({
      presetStore: {
        state: {
          regex: [],
          aiModel: "gpt-4o",
          subModel: "gpt-4o-mini",
          maxContext: 8192,
          mainPrompt: "",
          jailbreak: "",
          globalNote: "",
          templateDefaultVariables: "",
        },
      },
    }) as any,
);

vi.mock(
  import("../stores/domain/characterStore.svelte"),
  () =>
    ({
      characterStore: {
        selectedId: 0,
        currentCharacter: null,
        currentChat: null,
        characters: [
          {
            type: "character",
            chaId: "char-test",
            name: "Alice",
            nickname: "",
            chatPage: 0,
            emotionImages: [["happy", "happy.png"]],
            chats: [
              {
                id: "chat-test",
                note: "",
                fmIndex: -1,
                scriptstate: {},
                message: [{ role: "char", data: "hi" }],
              },
            ],
          },
        ],
      },
    }) as any,
);

vi.mock(
  import("../stores/domain/settingsStore.svelte"),
  () =>
    ({
      settingsStore: {
        state: {
          username: "Bob",
          language: "en",
          useExperimental: false,
          useRustRegexRender: false,
          dynamicAssets: false,
          globalChatVariables: {},
          personas: [{ name: "Bob", personaPrompt: "" }],
          selectedPersona: 0,
        },
      },
    }) as any,
);

vi.mock(
  import("../stores.svelte"),
  () =>
    ({
      CharEmotion: writable<Record<string, [string, string, number][]>>({}),
      scriptCacheRevision: 0,
      selectedCharID: writable(0),
      CurrentTriggerIdStore: writable(null),
    }) as any,
);

function makeChar(customscript: customscript[]): character {
  return {
    type: "character",
    chaId: "char-test",
    name: "Alice",
    nickname: "",
    chatPage: 0,
    emotionImages: [["happy", "happy.png"]],
    customscript,
    chats: [],
  } as unknown as character;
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
});
