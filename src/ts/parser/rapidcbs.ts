import { get } from "svelte/store";
import { appVer } from "../appVersion";
import type { ChatExecutionTarget } from "../chatTarget";
import { getModelInfo } from "../model/modellist";
import { LLMFlags, LLMFormat } from "../model/types";
import { isNodeServer, isTauri } from "../platform";
import { getModules } from "../process/modules";
import type { character, groupChat } from "../storage/database/schema";
import { characterStore } from "../stores/domain/characterStore.svelte";
import { presetStore } from "../stores/domain/presetStore.svelte";
import { settingsStore } from "../stores/domain/settingsStore.svelte";
import type { SettingsState } from "../stores/domain/stateOwnership";
import { CurrentTriggerIdStore, selectedCharID } from "../stores.svelte";
import {
  getPersonaPrompt,
  getUserName,
  parseKeyValue,
} from "../util";
import { setChatVar } from "./chatVar.svelte";
import type { CbsConditions } from "./parser.svelte";

type RenderFn = (
  template: string,
  optionsJson: string,
  contextJson: string,
) => string;

export type ResolveCbsBuiltin = (
  name: "model" | "axmodel",
) => string | undefined;

type RapidCbsArg = {
  authorNoteContent?: string;
  chatID?: number;
  db?: SettingsState;
  chara?: string | character | groupChat;
  rmVar?: boolean;
  var?: { [key: string]: string };
  tokenizeAccurate?: boolean;
  consistantChar?: boolean;
  visualize?: boolean;
  role?: string;
  runVar?: boolean;
  functions?: Map<string, { data: string; arg: string[] }>;
  callStack?: number;
  cbsConditions?: CbsConditions;
  chatTarget?: ChatExecutionTarget;
  triggerId?: string;
};

type WasmRenderResult = {
  ok: boolean;
  output?: string;
  changed_locals?: [string, string][];
  error?: string;
};

const HAS_LEGACY_ALIAS_RE = /<(user|char|bot)>/i;
const UNSUPPORTED_CBS_RE =
  /\{\{\s*(?:(?:user|char)?history|declare|__)(?:\s*[:}]|$)/i;
const NEEDS_PROMPT_EXPAND_RE =
  /\{\{\s*(?:description|chardesc|personality|charpersona|scenario|exampledialogue|examplemessage|persona|userpersona|mainprompt|systemprompt|jb|jailbreak|globalnote|systemnote|ujb|authornote|call\s*::)/i;
const NEEDS_AUTHOR_NOTE_RE = /\{\{\s*(?:authornote|call\s*::)/i;
const NEEDS_CHAT_MSGS_RE =
  /\{\{\s*(?:previouscharchat|lastcharmessage|previoususerchat|lastusermessage|lastmessage|lastmessageid|lastmessageindex|previouschatlog|role|messageunixtimearray|idleduration|messageidleduration|messagetime|messagedate)/i;
const NEEDS_LORE_OR_MODS_RE =
  /\{\{\s*(?:lorebook|worldinfo|moduleenabled|moduleassetlist)/i;
const NEEDS_ASSETS_RE =
  /\{\{\s*(?:emotionlist|assetlist|chardisplayasset)/i;
const NEEDS_VARS_RE =
  /\{\{\s*(?:getvar|getglobalvar|setvar|addvar|setdefaultvar|#when)/i;

let wasmRender: RenderFn | null = null;
let loadPromise: Promise<boolean> | null = null;
let loadFailed = false;

export function isRapidCBSReady(): boolean {
  return wasmRender !== null;
}

export function ensureRapidCBSLoaded(): Promise<boolean> {
  if (wasmRender !== null) {
    return Promise.resolve(true);
  }
  if (loadFailed) {
    return Promise.resolve(false);
  }
  if (!loadPromise) {
    loadPromise = import(
      "../../../packages/rapidcbs-wasm/pkg/rapidcbs_wasm.js"
    )
      .then(async (mod) => {
        await mod.default();
        wasmRender = mod.render_cbs;
        return true;
      })
      .catch((err) => {
        console.warn("[RapidCBS] Failed to initialize WASM module:", err);
        loadFailed = true;
        loadPromise = null;
        return false;
      });
  }
  return loadPromise;
}

export async function initRapidCBSFromBytes(
  wasmBytes: BufferSource | WebAssembly.Module,
): Promise<boolean> {
  const mod = await import(
    "../../../packages/rapidcbs-wasm/pkg/rapidcbs_wasm.js"
  );
  mod.initSync({ module: wasmBytes });
  wasmRender = mod.render_cbs;
  loadFailed = false;
  return true;
}

export function resetRapidCBSForTest(): void {
  wasmRender = null;
  loadPromise = null;
  loadFailed = false;
}

function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function hasAnyCbsSyntax(da: string): boolean {
  return (
    da.includes("{{") || da.includes("{#") || HAS_LEGACY_ALIAS_RE.test(da)
  );
}

function canUseRapidCBS(da: string, arg: RapidCbsArg): boolean {
  if (
    arg.tokenizeAccurate ||
    arg.consistantChar ||
    arg.functions ||
    (arg.callStack && arg.callStack > 0) ||
    arg.var
  ) {
    return false;
  }
  if (UNSUPPORTED_CBS_RE.test(da)) {
    return false;
  }
  return true;
}

function resolveRoom(arg: RapidCbsArg) {
  const characters = characterStore.characters;
  const characterIndex = arg.chatTarget
    ? characters.findIndex(
        (candidate) => candidate.chaId === arg.chatTarget?.characterId,
      )
    : get(selectedCharID);
  const room = characters[characterIndex];
  const chatIndex = arg.chatTarget
    ? (room?.chats?.findIndex(
        (candidate) => candidate.id === arg.chatTarget?.chatId,
      ) ?? -1)
    : (room?.chatPage ?? 0);
  const chat = room?.chats?.[chatIndex];
  return { room, chat };
}

function buildRapidCbsContext(
  da: string,
  arg: RapidCbsArg,
  resolvedChara: character | string | null,
  db: SettingsState,
  resolveBuiltin?: ResolveCbsBuiltin,
) {
  const preset = presetStore.state;
  const { room, chat } = resolveRoom(arg);
  const speaker =
    resolvedChara && typeof resolvedChara !== "string" ? resolvedChara : room;

  const needsPromptExpand = NEEDS_PROMPT_EXPAND_RE.test(da);
  const needsAuthorNote = NEEDS_AUTHOR_NOTE_RE.test(da);
  const needsChatMsgs = needsPromptExpand || NEEDS_CHAT_MSGS_RE.test(da);
  const needsLoreOrMods = needsPromptExpand || NEEDS_LORE_OR_MODS_RE.test(da);
  const needsAssets = needsPromptExpand || NEEDS_ASSETS_RE.test(da);
  const needsVars =
    needsPromptExpand || arg.runVar || NEEDS_VARS_RE.test(da);

  const charName =
    typeof resolvedChara === "string"
      ? resolvedChara
      : (speaker?.name ?? "botname");
  const charNickname =
    typeof resolvedChara === "string"
      ? ""
      : (speaker?.nickname ?? "");

  const isGroup = speaker?.type === "group";
  const greetings: string[] = [];
  if (needsChatMsgs || needsPromptExpand) {
    if (speaker && speaker.type !== "group") {
      greetings.push(speaker.firstMessage ?? "");
      if (Array.isArray(speaker.alternateGreetings)) {
        for (const alt of speaker.alternateGreetings) {
          greetings.push(alt ?? "");
        }
      }
    } else if (speaker?.type === "group") {
      greetings.push(speaker.firstMessage ?? "");
    }
  }

  let charLorebooks: string[] = [];
  let chatLorebooks: string[] = [];
  let mods: {
    lorebooks: string[];
    namespace: string | null;
    assets: string[] | null;
  }[] = [];

  if (needsLoreOrMods) {
    if (room && room.type !== "group" && Array.isArray(room.globalLore)) {
      charLorebooks = room.globalLore.map((l) => JSON.stringify(l));
    }
    if (chat && Array.isArray(chat.localLore)) {
      chatLorebooks = chat.localLore.map((l) => JSON.stringify(l));
    }
    const activeModules = getModules(room) ?? [];
    mods = activeModules.map((m) => ({
      lorebooks: Array.isArray(m.lorebook)
        ? m.lorebook.map((l) => JSON.stringify(l))
        : [],
      namespace: m.namespace ?? null,
      assets: Array.isArray(m.assets) ? m.assets.map((a) => a[0] ?? "") : null,
    }));
  }

  let emotions: string[] = [];
  let assets: string[] | null = null;
  let displays: string[] = [];
  if (needsAssets && speaker && speaker.type !== "group") {
    emotions = Array.isArray(speaker.emotionImages)
      ? speaker.emotionImages.map((e) => e[0] ?? "")
      : [];
    assets = Array.isArray(speaker.additionalAssets)
      ? speaker.additionalAssets.map((a) => a[0] ?? "")
      : null;
    if (speaker.prebuiltAssetCommand) {
      const excludes = speaker.prebuiltAssetExclude ?? [];
      displays = (speaker.additionalAssets ?? [])
        .filter((f) => !excludes.includes(f[1]))
        .map((f) => f[0] ?? "");
    }
  }

  const chatID = arg.chatID ?? -1;
  const currentIndex = chatID >= 0 ? chatID : null;
  const fmIndex = chat?.fmIndex ?? -1;
  const greetingIndex = fmIndex >= 0 ? fmIndex : null;

  let msgs: { time: number | null; role: string; data: string; json: string }[] =
    [];
  let timeFmt = "";
  let dateFmt = "";
  if (needsChatMsgs && chat && Array.isArray(chat.message)) {
    msgs = chat.message.map((m) => ({
      time: typeof m.time === "number" ? m.time : null,
      role: m.role ?? "",
      data: m.data ?? "",
      json: "",
    }));
    if (currentIndex !== null && chat.message[currentIndex]?.time) {
      const d = new Date(chat.message[currentIndex].time);
      timeFmt = d.toLocaleTimeString();
      dateFmt = d.toLocaleDateString();
    }
  }

  const locals: Record<string, string> = {};
  const globals: Record<string, string> = {};
  const defaults: Record<string, string> = {};
  if (needsVars) {
    const scriptstate = chat?.scriptstate;
    if (scriptstate) {
      for (const [k, v] of Object.entries(scriptstate)) {
        if (k.startsWith("$") && v !== undefined && v !== null) {
          locals[k.slice(1)] = String(v);
        }
      }
    }
    const defaultPairs = parseKeyValue(room?.defaultVariables ?? "").concat(
      parseKeyValue(preset?.templateDefaultVariables ?? ""),
    );
    for (const [k, v] of defaultPairs) {
      if (!(k in defaults)) {
        defaults[k] = v;
      }
    }
    if (db.globalChatVariables) {
      for (const [k, v] of Object.entries(db.globalChatVariables)) {
        if (v !== undefined && v !== null) {
          globals[k] = String(v);
        }
      }
    }
    if (chat?.GLGlobalVariables) {
      for (const [k, v] of Object.entries(chat.GLGlobalVariables)) {
        if (v !== undefined && v !== null) {
          globals[k] = String(v);
        }
      }
    }
    if (arg.chatTarget?.globalVariables) {
      for (const [k, v] of Object.entries(arg.chatTarget.globalVariables)) {
        if (v !== undefined && v !== null) {
          globals[k] = String(v);
        }
      }
    }
  }

  const aiModel = preset?.aiModel ?? "";
  const subModel = preset?.subModel ?? "";
  const modelInfo = getModelInfo(aiModel);
  const resolvedMainModel = resolveBuiltin?.("model") ?? aiModel;
  const resolvedAuxModel = resolveBuiltin?.("axmodel") ?? subModel;
  const canPrefill =
    modelInfo.format === LLMFormat.Anthropic ||
    modelInfo.format === LLMFormat.AnthropicLegacy
      ? Boolean(modelInfo.flags?.includes(LLMFlags.hasPrefill))
      : aiModel.startsWith("claude");

  const authorNote = needsAuthorNote
    ? (arg.authorNoteContent ??
      arg.chatTarget?.authorNoteContent ??
      (chat?.globalAuthorNoteId === undefined ? (chat?.note ?? "") : ""))
    : "";

  const triggerId = arg.triggerId ?? get(CurrentTriggerIdStore) ?? null;

  return {
    user: {
      name: getUserName(arg.chatTarget),
      persona: needsPromptExpand ? getPersonaPrompt(arg.chatTarget) : "",
    },
    char: {
      id: speaker?.chaId ?? "",
      name: charName,
      nickname: charNickname,
      scenario:
        needsPromptExpand && speaker && speaker.type !== "group"
          ? (speaker.scenario ?? "")
          : "",
      description:
        needsPromptExpand && speaker && speaker.type !== "group"
          ? (speaker.desc ?? "")
          : "",
      personality:
        needsPromptExpand && speaker && speaker.type !== "group"
          ? (speaker.personality ?? "")
          : "",
      example_msg:
        needsPromptExpand && speaker && speaker.type !== "group"
          ? (speaker.exampleMessage ?? "")
          : "",
      greetings: needsChatMsgs || needsPromptExpand ? greetings : [],
      lorebooks: charLorebooks,
      emotions,
      displays,
      assets,
      is_group: isGroup,
    },
    chat: {
      id: chat?.id ?? "",
      note: authorNote,
      msgs,
      lorebooks: chatLorebooks,
      is_greeting: Boolean(arg.cbsConditions?.firstmsg),
      greeting_index: greetingIndex,
      current_index: currentIndex,
      current_role: arg.cbsConditions?.chatRole || null,
      default_role: arg.role ?? null,
    },
    host: {
      version: appVer,
      platform: isTauri ? "local" : isNodeServer ? "node" : "web",
      host_language: db.language ?? "en",
      browser_language:
        typeof navigator !== "undefined" ? (navigator.language ?? "en") : "en",
      screen_width: typeof window !== "undefined" ? window.innerWidth : 0,
      screen_height: typeof window !== "undefined" ? window.innerHeight : 0,
      max_context: preset?.maxContext ?? 0,
      jailbreak_on: Boolean(db.jailbreakToggle),
    },
    llms: {
      full_name: modelInfo.name ?? modelInfo.id ?? "",
      short_name: modelInfo.shortName ?? modelInfo.name ?? modelInfo.id ?? "",
      internal_id: modelInfo.internalID ?? modelInfo.id ?? "",
      main_model: resolvedMainModel,
      aux_model: resolvedAuxModel,
      format: String(modelInfo.format ?? ""),
      provider: String(modelInfo.provider ?? ""),
      tokenizer: String(modelInfo.tokenizer ?? ""),
      can_prefill: canPrefill,
    },
    mods,
    vars: {
      locals,
      globals,
      defaults,
    },
    jailbreak: needsPromptExpand ? (preset?.jailbreak ?? "") : "",
    main_prompt: needsPromptExpand ? (preset?.mainPrompt ?? "") : "",
    global_note: needsPromptExpand ? (preset?.globalNote ?? "") : "",
    trigger_id: triggerId,
    rng_seed: Math.floor(Math.random() * 0x1_0000_0000),
    now_msec: Date.now(),
    timezone: getLocalTimezone(),
    time_fmt: timeFmt,
    date_fmt: dateFmt,
  };
}

/**
 * Attempts to render CBS using RapidCBS WASM when enabled and ready.
 * Returns `null` to fall back to the JS `risuChatParser`.
 */
export function tryRenderWithRapidCBS(
  da: string,
  arg: RapidCbsArg,
  resolvedChara: character | string | null,
  db: SettingsState,
  resolveBuiltin?: ResolveCbsBuiltin,
): string | null {
  if (!db?.useRapidCBS) {
    return null;
  }

  if (!da || !hasAnyCbsSyntax(da)) {
    return da;
  }

  if (!canUseRapidCBS(da, arg)) {
    return null;
  }

  if (!wasmRender) {
    void ensureRapidCBSLoaded();
    return null;
  }

  try {
    const optionsJson = JSON.stringify({
      compat_mode: "compat",
      visualize: Boolean(arg.visualize),
      run_var: Boolean(arg.runVar),
      rm_var: Boolean(arg.rmVar),
    });

    const contextJson = JSON.stringify(
      buildRapidCbsContext(da, arg, resolvedChara, db, resolveBuiltin),
    );

    const raw = wasmRender(da, optionsJson, contextJson);
    const parsed = JSON.parse(raw) as WasmRenderResult;
    if (!parsed.ok || parsed.output === undefined) {
      return null;
    }

    if (arg.runVar && parsed.changed_locals && parsed.changed_locals.length > 0) {
      for (const [k, v] of parsed.changed_locals) {
        setChatVar(k, v, arg.chatTarget);
      }
    }

    return parsed.output;
  } catch {
    return null;
  }
}
