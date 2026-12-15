import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { writable } from "svelte/store";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { risuChatParser } from "../../parser.svelte";
import {
  initRapidCBSFromBytes,
  isRapidCBSReady,
} from "../../rapidcbs";
import { characterStore } from "../../../stores/domain/characterStore.svelte";
import { settingsStore } from "../../../stores/domain/settingsStore.svelte";

vi.mock(import("../../../globalApi.svelte"), () => ({
  aiWatermarkingLawApplies: () => false,
  getFileSrc: () => Promise.resolve(""),
}));

vi.mock(import("../../../stores/domain/characterStore.svelte"), () => {
  return {
    characterStore: {
      selectedId: 0,
      characters: [
        {
          type: "character",
          chaId: "char-1",
          name: "Alice",
          nickname: "",
          desc: "A helpful character for {{user}}",
          personality: "Kind and curious",
          scenario: "Testing RapidCBS",
          exampleMessage: "{{user}}: hi\n{{char}}: hello",
          firstMessage: "Welcome {{user}}!",
          alternateGreetings: ["Alt greeting for {{user}}"],
          chatPage: 0,
          defaultVariables: "hp=100\nmp=50",
          globalLore: [{ content: "Global lore entry" }],
          emotionImages: [["happy", "happy.png"]],
          additionalAssets: [["sword", "sword.png", "png"]],
          chats: [
            {
              id: "chat-1",
              note: "Stay in character",
              fmIndex: -1,
              localLore: [{ content: "Local lore entry" }],
              scriptstate: {
                $score: "10",
                $flag: "1",
              },
              message: [
                { role: "user", data: "Hi Alice!", time: 1700000000000 },
                { role: "char", data: "Hello Bob!", time: 1700000005000 },
              ],
            },
          ],
        },
      ],
    },
  } as any;
});

vi.mock(import("../../../stores/domain/settingsStore.svelte"), () => {
  return {
    settingsStore: {
      state: {
        username: "Bob",
        language: "en",
        jailbreakToggle: false,
        useRapidCBS: false,
        globalChatVariables: {
          toggle_dark: "1",
          gval: "global_ok",
        },
        userNote: "",
        personas: [{ name: "Bob", personaPrompt: "A brave tester" }],
        selectedPersona: 0,
      },
    },
  } as any;
});

vi.mock(import("../../../stores/domain/presetStore.svelte"), () => {
  return {
    presetStore: {
      state: {
        aiModel: "gpt-4o",
        subModel: "gpt-4o-mini",
        maxContext: 8192,
        mainPrompt: "Main prompt for {{char}}",
        jailbreak: "JB text",
        globalNote: "Global note",
        templateDefaultVariables: "tpl=default_tpl",
      },
    },
  } as any;
});

vi.mock(import("../../../stores.svelte"), () => {
  return {
    selectedCharID: writable(0),
    CurrentTriggerIdStore: writable(null),
  } as any;
});

vi.mock(import("../../../process/modules"), () => {
  return {
    getModules: () => [
      {
        namespace: "mod_alpha",
        lorebook: [{ content: "Mod lore" }],
        assets: [["badge", "badge.png", "png"]],
      },
    ],
    getModuleAssets: () => [],
    getModuleLorebooks: () => [{ content: "Mod lore" }],
  } as any;
});

function parseBoth(template: string, extraArg: Record<string, any> = {}) {
  const chat = characterStore.characters[0].chats[0];
  const initialState = { ...chat.scriptstate };

  settingsStore.state.useRapidCBS = false;
  chat.scriptstate = { ...initialState };
  const jsOut = risuChatParser(template, {
    db: settingsStore.state as any,
    ...extraArg,
  });
  const jsState = { ...chat.scriptstate };

  settingsStore.state.useRapidCBS = true;
  chat.scriptstate = { ...initialState };
  const wasmOut = risuChatParser(template, {
    db: settingsStore.state as any,
    ...extraArg,
  });
  const wasmState = { ...chat.scriptstate };

  return { jsOut, wasmOut, jsState, wasmState };
}

describe("RapidCBS WASM integration", () => {
  beforeAll(async () => {
    const wasmPath = resolve(
      process.cwd(),
      "packages/rapidcbs-wasm/pkg/rapidcbs_wasm_bg.wasm",
    );
    const bytes = readFileSync(wasmPath);
    await initRapidCBSFromBytes(bytes);
    expect(isRapidCBSReady()).toBe(true);
  });

  beforeEach(() => {
    characterStore.characters[0].chats[0].scriptstate = {
      $score: "10",
      $flag: "1",
    };
  });

  test("basic placeholders, legacy aliases, and plain text fast-path", () => {
    const cases = [
      "Plain text without any CBS syntax at all.",
      "Hello {{user}}, I am {{char}}!",
      "Legacy: <user> meets <char> and <bot>",
      "Model={{model}}, Aux={{axmodel}}, Max={{maxcontext}}",
      "PrevChar={{previouscharchat}}, Last={{lastmessage}}, LastId={{lastmessageid}}",
    ];
    for (const tpl of cases) {
      const { jsOut, wasmOut } = parseBoth(tpl);
      expect(wasmOut).toBe(jsOut);
    }
  });

  test("conditionals (#if, #when, :else, operators)", () => {
    const cases = [
      "{{#if 1}}YES{{/if}}{{#if 0}}NO{{/if}}",
      "{{#when::{{getvar::flag}}::is::1}}ON{{:else}}OFF{{/when}}",
      "{{#when::score::vis::10}}TEN{{:else}}OTHER{{/when}}",
      "{{#when::dark::tis::1}}DARK{{:else}}LIGHT{{/when}}",
      "{{#when::10::>::5}}GT{{/when}}{{#when::3::<::2}}LT{{:else}}GE{{/when}}",
      "{{#when::1::and::1}}BOTH{{/when}}{{#when::0::or::1}}EITHER{{/when}}",
    ];
    for (const tpl of cases) {
      const { jsOut, wasmOut } = parseBoth(tpl);
      expect(wasmOut).toBe(jsOut);
    }
  });

  test("loops, functions, strings, math, and JSON operations", () => {
    const cases = [
      "{{#each {{makearray::a::b::c}} as item}}[{{slot::item}}]{{/each}}",
      "{{#func greet name}}Hi {{arg::1}}!{{/func}}{{call::greet::World}}",
      "{{upper::hello}} {{lower::WORLD}} {{capitalize::test}} {{reverse::abcd}}",
      "{{replace::foo bar foo::foo::baz}} | {{trim::  ok  }} | {{length::hello}}",
      "{{? 1 + 2 * 3}} | {{calc::(10 + 5) / 3}} | {{floor::3.9}} | {{ceil::3.1}}",
      "{{element::{{makedict::k1=v1::k2=v2}}::k2}} | {{arraylength::{{makearray::1::2::3}}}}",
      "{{#pure}}{{user}} untouched{{/pure}} | {{#puredisplay}}{{char}}{{/puredisplay}}",
      "Module={{moduleenabled::mod_alpha}}, Lore={{lorebook}}",
    ];
    for (const tpl of cases) {
      const { jsOut, wasmOut } = parseBoth(tpl);
      expect(wasmOut).toBe(jsOut);
    }
  });

  test("variables and runVar mutation sync-back", () => {
    const tpl =
      "{{setvar::score::42}}{{addvar::score::8}}{{setdefaultvar::hp::999}}{{setdefaultvar::newvar::hello}}score={{getvar::score}},hp={{getvar::hp}},new={{getvar::newvar}},g={{getglobalvar::gval}},tpl={{getvar::tpl}}";
    const { jsOut, wasmOut, jsState, wasmState } = parseBoth(tpl, {
      runVar: true,
    });
    expect(wasmOut).toBe(jsOut);
    expect(wasmState).toEqual(jsState);
  });

  test("tempvar and return", () => {
    const tpl =
      "{{settempvar::x::123}}val={{tempvar::x}}{{#if 1}}{{return::early}}{{/if}}unreachable";
    const { jsOut, wasmOut } = parseBoth(tpl);
    expect(wasmOut).toBe(jsOut);
  });

  test("does not read chat.note or greetings unless template references them", () => {
    const char = characterStore.characters[0] as any;
    const chat = char.chats[0] as any;
    const noteGetter = vi.fn(() => "Stay in character");
    const firstMsgGetter = vi.fn(() => "Welcome {{user}}!");
    const altGreetingsGetter = vi.fn(() => ["Alt greeting for {{user}}"]);

    const origNote = Object.getOwnPropertyDescriptor(chat, "note");
    const origFirstMsg = Object.getOwnPropertyDescriptor(char, "firstMessage");
    const origAltGreetings = Object.getOwnPropertyDescriptor(
      char,
      "alternateGreetings",
    );

    Object.defineProperty(chat, "note", {
      configurable: true,
      enumerable: true,
      get: noteGetter,
    });
    Object.defineProperty(char, "firstMessage", {
      configurable: true,
      enumerable: true,
      get: firstMsgGetter,
    });
    Object.defineProperty(char, "alternateGreetings", {
      configurable: true,
      enumerable: true,
      get: altGreetingsGetter,
    });

    try {
      settingsStore.state.useRapidCBS = true;
      expect(
        risuChatParser("Hello {{user}} from {{char}}, score={{getvar::score}}", {
          db: settingsStore.state as any,
        }),
      ).toBe("Hello User from Alice, score=10");
      expect(noteGetter).not.toHaveBeenCalled();
      expect(firstMsgGetter).not.toHaveBeenCalled();
      expect(altGreetingsGetter).not.toHaveBeenCalled();

      expect(
        risuChatParser("Desc: {{description}}", {
          db: settingsStore.state as any,
        }),
      ).toBe("Desc: A helpful character for User");
      expect(noteGetter).not.toHaveBeenCalled();

      expect(
        risuChatParser("Note: {{authornote}}", {
          db: settingsStore.state as any,
        }),
      ).toBe("Note: Stay in character");
      expect(noteGetter).toHaveBeenCalledTimes(1);

      noteGetter.mockClear();
      chat.globalAuthorNoteId = "shared-note-1";
      expect(
        risuChatParser("Note: {{authornote}}", {
          db: settingsStore.state as any,
        }),
      ).toBe("Note: ");
      expect(noteGetter).not.toHaveBeenCalled();
    } finally {
      delete chat.globalAuthorNoteId;
      if (origNote) Object.defineProperty(chat, "note", origNote);
      if (origFirstMsg) Object.defineProperty(char, "firstMessage", origFirstMsg);
      if (origAltGreetings) {
        Object.defineProperty(char, "alternateGreetings", origAltGreetings);
      }
    }
  });

  test("gracefully falls back to JS for unsupported CBS tags (history, declare)", () => {
    const { jsOut, wasmOut } = parseBoth("{{history}}");
    expect(wasmOut).toBe(jsOut);
  });

  test("benchmark: large template JS vs RapidCBS WASM", () => {
    const chunk =
      "{{#when::{{getvar::flag}}::is::1}}Hello {{user}} from {{char}} ({{? 2 + 3 * 4}}){{:else}}Nope{{/when}} ";
    const bigTemplate = chunk.repeat(400);

    // Warmup
    parseBoth(bigTemplate);

    settingsStore.state.useRapidCBS = false;
    const t0 = performance.now();
    let jsRes = "";
    for (let i = 0; i < 10; i++) {
      jsRes = risuChatParser(bigTemplate, { db: settingsStore.state as any });
    }
    const jsMs = performance.now() - t0;

    settingsStore.state.useRapidCBS = true;
    const t1 = performance.now();
    let wasmRes = "";
    for (let i = 0; i < 10; i++) {
      wasmRes = risuChatParser(bigTemplate, { db: settingsStore.state as any });
    }
    const wasmMs = performance.now() - t1;

    expect(wasmRes).toBe(jsRes);
    console.log(
      `[RapidCBS Benchmark] 400x #when+calc x10 runs: JS=${jsMs.toFixed(2)}ms, WASM=${wasmMs.toFixed(2)}ms (${(jsMs / wasmMs).toFixed(2)}x)`,
    );
  });
});
