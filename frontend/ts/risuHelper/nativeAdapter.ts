/**
 * RisuHelper Native Integration — HaejeokRisuai Domain Store Adapter
 * Provides snapshot reading, dry-run proposal previews, transactional apply with Undo,
 * orphan lorebook recovery, and workspace auditing directly against native stores.
 *
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import { v4 as uuidv4 } from "uuid";
import { safeStructuredClone } from "../util/polyfill";
import { getFetchLogs } from "../core/globalApi/network/fetchLog";
import { changeColorScheme, updateTextThemeAndCSS } from "../gui/colorscheme";
import { activeSelection, selectChat } from "../storage/sql/activeSelection.svelte";
import { loadChatMessages } from "../storage/sql/messagePersistence";
import { getSqlStorage } from "../storage/sql/sqlStorageFactory";
import type { CharacterUpdate } from "@risuai/protocol/domain/character.ts";
import type { ChatFolder, ChatUpdate } from "@risuai/protocol/domain/chat.ts";
import type {
  Message,
  customscript,
  folder,
  loreBook,
  triggerscript,
} from "@risuai/protocol/domain/database.ts";
import type { GroupChatUpdate } from "@risuai/protocol/domain/groupChat.ts";
import type { ModuleFields, ModuleUpdate } from "@risuai/protocol/domain/module.ts";
import type { PersonaFields } from "@risuai/protocol/domain/persona.ts";
import type { SettingFields } from "@risuai/protocol/domain/setting.ts";
import {
  listHelperCharacters,
  listHelperModules,
  listHelperPersonas,
  loadActiveHelperCharacter,
  loadActiveHelperChat,
  loadHelperCharacterByIndex,
  loadHelperChatByIndex,
  syncChatMessages,
  updateHelperCharacterRecord,
  updateHelperGroupRecord,
  type HelperChatData,
  type LoadedHelperCharacter,
  type LoadedHelperChat,
} from "./sqlHelpers";
import {
  ALLOWED_CHAR_FIELDS,
  ALLOWED_CONFIG_KEYS,
  ALLOWED_MODULE_FIELDS,
  CHAR_FIELD_META,
  CONFIG_KEY_TYPES,
  DEFAULT_GHOSTWRITE_CHAT_CHARS,
  DEFAULT_GHOSTWRITE_MAX_MESSAGES,
  DEFAULT_MAX_CONTENT_CHARS,
  MODULE_FIELD_META,
  type ActiveChatContext,
  type AllowedConfigKey,
  type AuditFinding,
  type AuditResult,
  type HelperContext,
  type HelperPreview,
  type HelperProposal,
  type HelperSettings,
  type HelperSnapshot,
  type HelperTarget,
  type MetaChangeRow,
  type TextEdit,
  type UndoEntry,
} from "./types";
import {
  applyPatchEdits,
  buildDiffPreview,
  canonicalizeFolderKey,
  findOrphanedLorebooks,
  LORE_FOLDER_PREFIX,
  resolveFolderRef,
  validateRegexPattern,
} from "./textEdits";

const MAX_UNDO_HISTORY = 30;
const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function clone<T>(val: T): T {
  return safeStructuredClone(val);
}

export function extractLuaFromTriggers(triggers: triggerscript[] | undefined): {
  isLua: boolean;
  code: string;
  hasOtherTriggers: boolean;
  otherTriggerCount: number;
} {
  if (!Array.isArray(triggers) || triggers.length === 0) {
    return { isLua: false, code: "", hasOtherTriggers: false, otherTriggerCount: 0 };
  }
  const firstEffect = triggers[0]?.effect?.[0] as { type?: string; code?: string } | undefined;
  if (firstEffect && firstEffect.type === "triggerlua") {
    return { isLua: true, code: String(firstEffect.code ?? ""), hasOtherTriggers: false, otherTriggerCount: 0 };
  }
  return { isLua: false, code: "", hasOtherTriggers: true, otherTriggerCount: triggers.length };
}

export function buildLuaTriggers(code: string): triggerscript[] {
  return [
    {
      comment: "",
      type: "start",
      conditions: [],
      effect: [{ type: "triggerlua", code: String(code ?? "") }],
    } as triggerscript,
  ];
}

function getCharFieldValue(active: LoadedHelperCharacter, fieldKey: string): string {
  if (active.kind === "character") {
    const d = active.data;
    switch (fieldKey) {
      case "name": return String(d.name ?? "");
      case "desc": return String(d.desc ?? "");
      case "firstMessage": return String(d.firstMessage ?? "");
      case "personality": return String(d.personality ?? "");
      case "scenario": return String(d.scenario ?? "");
      case "exampleMessage": return String(d.exampleMessage ?? "");
      case "systemPrompt": return String(d.systemPrompt ?? "");
      case "postHistoryInstructions": return String(d.postHistoryInstructions ?? "");
      case "replaceGlobalNote": return String(d.replaceGlobalNote ?? "");
      case "additionalText": return String(d.additionalText ?? "");
      case "creatorNotes": return String(d.creatorNotes ?? "");
      case "notes": return String(d.notes ?? "");
      case "backgroundHTML": return String(d.backgroundHTML ?? "");
      case "backgroundCSS": return String(d.backgroundCSS ?? "");
      case "defaultVariables": return String(d.defaultVariables ?? "");
      case "customModuleToggle": return String(d.customModuleToggle ?? "");
      case "nickname": return String(d.nickname ?? "");
      case "translatorNote": return String(d.translatorNote ?? "");
      case "virtualscript": return String(d.virtualscript ?? "");
      case "depthPrompt": return String(d.depth_prompt?.prompt ?? "");
      default: return "";
    }
  }
  const g = active.data;
  switch (fieldKey) {
    case "name": return String(g.name ?? "");
    case "firstMessage": return String(g.firstMessage ?? "");
    case "creatorNotes": return String(g.creatorNotes ?? "");
    case "backgroundHTML": return String(g.backgroundHTML ?? "");
    case "backgroundCSS": return String(g.backgroundCSS ?? "");
    case "defaultVariables": return String(g.defaultVariables ?? "");
    case "nickname": return String(g.nickname ?? "");
    case "virtualscript": return String(g.virtualscript ?? "");
    default: return "";
  }
}

type CharFieldPatch =
  | { kind: "character"; patch: CharacterUpdate }
  | { kind: "group"; patch: GroupChatUpdate };

function buildCharFieldPatch(
  active: LoadedHelperCharacter,
  fieldKey: string,
  value: string,
): CharFieldPatch {
  if (active.kind === "group") {
    switch (fieldKey) {
      case "name": return { kind: "group", patch: { name: value } };
      case "firstMessage": return { kind: "group", patch: { firstMessage: value } };
      case "creatorNotes": return { kind: "group", patch: { creatorNotes: value } };
      case "backgroundHTML": return { kind: "group", patch: { backgroundHTML: value } };
      case "backgroundCSS": return { kind: "group", patch: { backgroundCSS: value } };
      case "defaultVariables": return { kind: "group", patch: { defaultVariables: value } };
      case "nickname": return { kind: "group", patch: { nickname: value } };
      case "virtualscript": return { kind: "group", patch: { virtualscript: value } };
      default: throw new Error(`그룹 채팅에서는 편집할 수 없는 필드입니다: ${fieldKey}`);
    }
  }
  switch (fieldKey) {
    case "name": return { kind: "character", patch: { name: value } };
    case "desc": return { kind: "character", patch: { desc: value } };
    case "firstMessage": return { kind: "character", patch: { firstMessage: value } };
    case "personality": return { kind: "character", patch: { personality: value } };
    case "scenario": return { kind: "character", patch: { scenario: value } };
    case "exampleMessage": return { kind: "character", patch: { exampleMessage: value } };
    case "systemPrompt": return { kind: "character", patch: { systemPrompt: value } };
    case "postHistoryInstructions": return { kind: "character", patch: { postHistoryInstructions: value } };
    case "replaceGlobalNote": return { kind: "character", patch: { replaceGlobalNote: value } };
    case "additionalText": return { kind: "character", patch: { additionalText: value } };
    case "creatorNotes": return { kind: "character", patch: { creatorNotes: value } };
    case "notes": return { kind: "character", patch: { notes: value } };
    case "backgroundHTML": return { kind: "character", patch: { backgroundHTML: value } };
    case "backgroundCSS": return { kind: "character", patch: { backgroundCSS: value } };
    case "defaultVariables": return { kind: "character", patch: { defaultVariables: value } };
    case "customModuleToggle": return { kind: "character", patch: { customModuleToggle: value } };
    case "nickname": return { kind: "character", patch: { nickname: value } };
    case "translatorNote": return { kind: "character", patch: { translatorNote: value } };
    case "virtualscript": return { kind: "character", patch: { virtualscript: value } };
    case "depthPrompt":
      return {
        kind: "character",
        patch: {
          depth_prompt: {
            depth: active.data.depth_prompt?.depth ?? 0,
            prompt: value,
          },
        },
      };
    default:
      throw new Error(`허용되지 않는 캐릭터 필드입니다: ${fieldKey}`);
  }
}

function getModuleFieldValue(
  mod: Pick<ModuleFields, "name" | "description" | "namespace" | "backgroundEmbedding" | "customModuleToggle">,
  fieldKey: string,
): string {
  switch (fieldKey) {
    case "name": return String(mod.name ?? "");
    case "description": return String(mod.description ?? "");
    case "namespace": return String(mod.namespace ?? "");
    case "backgroundEmbedding": return String(mod.backgroundEmbedding ?? "");
    case "customModuleToggle": return String(mod.customModuleToggle ?? "");
    default: return "";
  }
}

function buildModuleFieldPatch(fieldKey: string, value: string): ModuleUpdate {
  switch (fieldKey) {
    case "name": return { name: value };
    case "description": return { description: value };
    case "namespace": return { namespace: value };
    case "backgroundEmbedding": return { backgroundEmbedding: value };
    case "customModuleToggle": return { customModuleToggle: value };
    default: throw new Error(`허용되지 않는 모듈 필드: ${fieldKey}`);
  }
}

function getPersonaFieldValue(
  persona: Pick<PersonaFields, "name" | "personaPrompt" | "note">,
  fieldKey: string,
): string {
  switch (fieldKey) {
    case "name": return String(persona.name ?? "");
    case "personaPrompt": return String(persona.personaPrompt ?? "");
    case "note": return String(persona.note ?? "");
    default: return "";
  }
}

function getLoreFieldValue(entry: loreBook, fieldKey: string): string {
  switch (fieldKey) {
    case "content": return String(entry.content ?? "");
    case "comment": return String(entry.comment ?? "");
    case "key": return String(entry.key ?? "");
    case "secondkey": return String(entry.secondkey ?? "");
    case "insertorder": return String(entry.insertorder ?? "");
    case "alwaysActive": return String(entry.alwaysActive ?? "");
    default: return "";
  }
}

function isAllowedConfigKey(key: string): AllowedConfigKey | null {
  for (const allowed of ALLOWED_CONFIG_KEYS) {
    if (allowed === key) return allowed;
  }
  return null;
}

async function setAllowedSettingValue(key: AllowedConfigKey, value: unknown): Promise<void> {
  const sql = await getSqlStorage();
  const expected = CONFIG_KEY_TYPES[key];
  if (expected === "number" && typeof value !== "number") {
    throw new Error(`${key}는 숫자여야 합니다.`);
  }
  if (expected === "boolean" && typeof value !== "boolean") {
    throw new Error(`${key}는 불리언이어야 합니다.`);
  }
  if (expected === "string" && typeof value !== "string") {
    throw new Error(`${key}는 문자열이어야 합니다.`);
  }
  switch (key) {
    case "temperature": await sql.setting.set("temperature", Number(value)); return;
    case "maxContext": await sql.setting.set("maxContext", Number(value)); return;
    case "maxResponse": await sql.setting.set("maxResponse", Number(value)); return;
    case "frequencyPenalty": await sql.setting.set("frequencyPenalty", Number(value)); return;
    case "PresensePenalty": await sql.setting.set("PresensePenalty", Number(value)); return;
    case "theme": await sql.setting.set("theme", String(value)); return;
    case "textTheme": await sql.setting.set("textTheme", String(value)); return;
    case "lineHeight": await sql.setting.set("lineHeight", Number(value)); return;
    case "seperateModelsForAxModels": await sql.setting.set("seperateModelsForAxModels", Boolean(value)); return;
    case "seperateModels": {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const cur = await sql.setting.get("seperateModels");
        if (cur && typeof cur === "object") {
          const next = { ...cur };
          for (const [k, v] of Object.entries(value)) {
            if (k === "memory" || k === "emotion" || k === "translate" || k === "otherAx") {
              next[k] = String(v);
            }
          }
          await sql.setting.set("seperateModels", next);
        }
      }
      return;
    }
    case "customCSS": await sql.setting.set("customCSS", String(value)); return;
    case "guiHTML": await sql.setting.set("guiHTML", String(value)); return;
    case "colorSchemeName": await sql.setting.set("colorSchemeName", String(value)); return;
    case "enabledModules": {
      if (!Array.isArray(value)) throw new Error("enabledModules는 문자열 배열이어야 합니다.");
      await sql.setting.set("enabledModules", value.map((item) => String(item)));
      return;
    }
    case "moduleIntergration": await sql.setting.set("moduleIntergration", String(value)); return;
    case "selectedPersona": {
      const personas = await listHelperPersonas();
      const idx = Number(value);
      const target = personas.list[idx];
      if (target) {
        await sql.persona.active.set(target.id);
      }
      return;
    }
    default: {
      const _exhaustive: never = key;
      void _exhaustive;
    }
  }
}

function normalizeLoreEntry(raw: Partial<loreBook>): loreBook {
  return {
    key: String(raw.key ?? ""),
    secondkey: String(raw.secondkey ?? ""),
    insertorder: Number.isFinite(Number(raw.insertorder)) ? Number(raw.insertorder) : 100,
    comment: String(raw.comment ?? ""),
    content: String(raw.content ?? ""),
    mode: (raw.mode as loreBook["mode"]) || "normal",
    alwaysActive: Boolean(raw.alwaysActive),
    selective: Boolean(raw.selective),
    activationPercent:
      raw.activationPercent !== undefined && Number.isFinite(Number(raw.activationPercent))
        ? Math.max(0, Math.min(100, Number(raw.activationPercent)))
        : undefined,
    useRegex: Boolean(raw.useRegex),
    folder: typeof raw.folder === "string" && raw.folder ? raw.folder : undefined,
    id: raw.id || uuidv4(),
  };
}

function normalizeRegexEntry(raw: Partial<customscript>): customscript {
  const validTypes = new Set(["editinput", "editoutput", "editprocess", "editdisplay"]);
  const type = typeof raw.type === "string" && validTypes.has(raw.type) ? raw.type : "editdisplay";
  return {
    comment: String(raw.comment ?? ""),
    in: String(raw.in ?? ""),
    out: String(raw.out ?? ""),
    type,
    flag: typeof raw.flag === "string" ? raw.flag : "g",
    ableFlag: raw.ableFlag !== undefined ? Boolean(raw.ableFlag) : true,
  };
}

function formatStateValue(val: unknown, maxLen = 200): string {
  let s = "";
  try {
    s = typeof val === "string" ? val : JSON.stringify(val);
  } catch {
    s = String(val ?? "");
  }
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
}

export class NativeHelperAdapter {
  undoStack: UndoEntry[] = [];
  onChatInputFill?: (text: string) => void;

  private pushUndo(entry: Omit<UndoEntry, "id" | "timestamp">): string {
    const id = uuidv4();
    this.undoStack.unshift({
      ...entry,
      id,
      timestamp: Date.now(),
    });
    if (this.undoStack.length > MAX_UNDO_HISTORY) {
      this.undoStack.length = MAX_UNDO_HISTORY;
    }
    return id;
  }

  async undoById(undoId: string): Promise<{ ok: boolean; label?: string; error?: string }> {
    const idx = this.undoStack.findIndex((u) => u.id === undoId);
    if (idx === -1) return { ok: false, error: "되돌리기 기록을 찾을 수 없습니다." };
    const [entry] = this.undoStack.splice(idx, 1);
    await entry.restore();
    return { ok: true, label: entry.label };
  }

  async undoGroup(groupId: string): Promise<{ ok: boolean; count: number; error?: string }> {
    const matching = this.undoStack.filter((u) => u.groupId === groupId);
    if (matching.length === 0) return { ok: false, count: 0, error: "묶음 되돌리기 기록이 없습니다." };
    this.undoStack = this.undoStack.filter((u) => u.groupId !== groupId);
    // Undo in reverse application order (newest first, already ordered in undoStack)
    for (const entry of matching) {
      await entry.restore();
    }
    return { ok: true, count: matching.length };
  }

  commitUndoGroup(groupId: string): void {
    this.undoStack = this.undoStack.filter((u) => u.groupId !== groupId);
  }

  private async getCurrentChar(): Promise<LoadedHelperCharacter | null> {
    return await loadActiveHelperCharacter();
  }

  private async getCurrentChat(): Promise<LoadedHelperChat | null> {
    return await loadActiveHelperChat();
  }

  private async commitCharacter(
    active: LoadedHelperCharacter,
    patch: CharacterUpdate,
  ): Promise<void> {
    await updateHelperCharacterRecord(active.chaId, patch);
  }

  private async commitGroup(
    active: LoadedHelperCharacter,
    patch: GroupChatUpdate,
  ): Promise<void> {
    await updateHelperGroupRecord(active.chaId, patch);
  }

  private async commitCharFieldPatch(
    active: LoadedHelperCharacter,
    typedPatch: CharFieldPatch,
  ): Promise<void> {
    if (typedPatch.kind === "group") {
      await updateHelperGroupRecord(active.chaId, typedPatch.patch);
    } else {
      await updateHelperCharacterRecord(active.chaId, typedPatch.patch);
    }
  }

  private async commitChat(chatId: string, patch: ChatUpdate): Promise<void> {
    const sql = await getSqlStorage();
    await sql.chat.update(chatId, patch);
  }

  private buildActiveChatContext(
    active: LoadedHelperCharacter,
    chat: HelperChatData,
    chatIndex: number,
    messages: Message[],
  ): ActiveChatContext {
    const transcript: ActiveChatContext["transcript"] = [];
    let used = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (transcript.length >= DEFAULT_GHOSTWRITE_MAX_MESSAGES) break;
      const text = String(messages[i]?.data ?? "");
      const role = messages[i]?.role === "user" ? "유저" : "캐릭터";
      if (used + text.length > DEFAULT_GHOSTWRITE_CHAT_CHARS) {
        if (transcript.length === 0) {
          transcript.unshift({ n: i + 1, role, text: text.slice(-DEFAULT_GHOSTWRITE_CHAT_CHARS), truncated: true });
        }
        break;
      }
      transcript.unshift({ n: i + 1, role, text });
      used += text.length;
    }

    const state = chat.scriptstate && typeof chat.scriptstate === "object" ? chat.scriptstate : {};
    const keys = Object.keys(state).filter((k) => !BAD_KEYS.has(k) && state[k] !== undefined);
    const variables = keys.slice(0, 40).map((k) => ({
      name: k.startsWith("$") ? k.slice(1) : k,
      value: formatStateValue(state[k], 160),
    }));

    const fmIdx = typeof chat.fmIndex === "number" && Number.isInteger(chat.fmIndex) ? chat.fmIndex : -1;
    let activeGreeting = "";
    if (active.kind === "character") {
      const c = active.data;
      activeGreeting =
        fmIdx >= 0 && Array.isArray(c.alternateGreetings) && c.alternateGreetings[fmIdx] !== undefined
          ? String(c.alternateGreetings[fmIdx])
          : String(c.firstMessage ?? "");
    }

    const memorySummaries: string[] = [];
    if (chat.hypaV3Data?.summaries?.length) {
      for (const s of chat.hypaV3Data.summaries.slice(-6)) {
        if (s?.text) memorySummaries.push(String(s.text));
      }
    } else if (typeof chat.supaMemoryData === "string" && chat.supaMemoryData.trim()) {
      memorySummaries.push(chat.supaMemoryData.slice(0, 2000));
    }

    return {
      chatName: chat.name || `채팅 #${chatIndex + 1}`,
      messageCount: messages.length,
      activeGreeting: activeGreeting.slice(0, 1500),
      authorNote: String(chat.note ?? "").slice(0, 1500),
      variables,
      variablesOmitted: Math.max(0, keys.length - variables.length),
      memorySummaries,
      memoryTruncated: false,
      transcript,
      omittedMessages: Math.max(0, messages.length - transcript.length),
    };
  }

  async readSnapshot(target: HelperTarget): Promise<HelperSnapshot> {
    const active = await this.getCurrentChar();

    let orphanedLoreCount = 0;
    let orphanedLoreScopeLabel = "";
    let orphanedLoreTarget: HelperTarget | undefined;

    if (active && active.kind === "character") {
      const charOrphans = findOrphanedLorebooks(active.data.globalLore);
      if (charOrphans.length > 0) {
        orphanedLoreCount = charOrphans.length;
        orphanedLoreScopeLabel = "캐릭터 로어북";
        orphanedLoreTarget = { targetKind: "char_lorebook", loreScope: "character" };
      }
    }

    switch (target.targetKind) {
      case "general":
        return {
          ok: true,
          label: active ? `${active.data.name} · 자유대화` : "자유대화",
          content: "",
          target,
          orphanedLoreCount,
          orphanedLoreScopeLabel,
          orphanedLoreTarget,
          charId: active?.chaId ?? null,
        };

      case "char_field": {
        if (!active) return { ok: false, reason: "선택된 캐릭터가 없습니다.", label: "캐릭터 필드", content: "", target };
        const fk = target.fieldKey || "desc";
        if (!ALLOWED_CHAR_FIELDS.includes(fk)) {
          return { ok: false, reason: `지원하지 않는 캐릭터 필드입니다: ${fk}`, label: fk, content: "", target };
        }
        return {
          ok: true,
          label: `${active.data.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          content: getCharFieldValue(active, fk),
          target: { ...target, fieldKey: fk },
          orphanedLoreCount,
          orphanedLoreScopeLabel,
          orphanedLoreTarget,
          charId: active.chaId,
        };
      }

      case "char_alt_greeting": {
        if (!active || active.kind === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "추가 첫 메시지", content: "", target };
        }
        const idx = target.greetingIndex ?? 0;
        const list = active.data.alternateGreetings ?? [];
        if (idx < 0 || idx >= list.length) {
          return { ok: false, reason: `추가 첫 메시지 #${idx + 1}을 찾을 수 없습니다.`, label: "추가 첫 메시지", content: "", target };
        }
        return {
          ok: true,
          label: `${active.data.name} · 추가 첫 메시지 #${idx + 1}`,
          content: String(list[idx] ?? ""),
          target: { ...target, greetingIndex: idx },
          charId: active.chaId,
        };
      }

      case "char_lorebook":
      case "chat_lorebook":
      case "module_lorebook": {
        const list = await this.getLoreListForTarget(target);
        if (!list) return { ok: false, reason: "대상 로어북 목록을 찾을 수 없습니다.", label: "로어북", content: "", target };
        const orphans = findOrphanedLorebooks(list);
        const idx = target.loreIndex;
        if (typeof idx === "number" && list[idx]) {
          const entry = list[idx];
          const fk = target.fieldKey || "content";
          return {
            ok: true,
            label: `로어북 #${idx + 1} "${entry.comment || entry.key || "무제"}" (${fk})`,
            content: getLoreFieldValue(entry, fk),
            target: { ...target, fieldKey: fk },
            orphanedLoreCount: orphans.length,
            orphanedLoreScopeLabel: "현재 로어북",
            orphanedLoreTarget: target,
          };
        }
        return {
          ok: true,
          label: "로어북 목록",
          content: "",
          target,
          orphanedLoreCount: orphans.length,
          orphanedLoreScopeLabel: "현재 로어북",
          orphanedLoreTarget: target,
        };
      }

      case "char_lua": {
        if (!active || active.kind === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "Lua 스크립트", content: "", target };
        }
        const lua = extractLuaFromTriggers(active.data.triggerscript);
        return {
          ok: true,
          label: `${active.data.name} · Lua 트리거`,
          content: lua.code,
          target,
          charId: active.chaId,
        };
      }

      case "module_lua": {
        const modules = await listHelperModules();
        const mod = typeof target.moduleIndex === "number" ? modules.list[target.moduleIndex] : undefined;
        if (!mod) return { ok: false, reason: "모듈을 선택해 주세요.", label: "모듈 Lua", content: "", target };
        const lua = extractLuaFromTriggers(mod.trigger);
        return {
          ok: true,
          label: `모듈 "${mod.name}" · Lua 트리거`,
          content: lua.code,
          target: { ...target, moduleId: mod.id },
        };
      }

      case "char_regex": {
        if (!active || active.kind === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "정규식", content: "", target };
        }
        const list = active.data.customscript ?? [];
        const idx = target.regexIndex ?? 0;
        const item = list[idx];
        return {
          ok: true,
          label: item ? `${active.data.name} · 정규식 #${idx + 1} (${item.comment || item.type})` : `${active.data.name} · 정규식`,
          content: item ? JSON.stringify(item, null, 2) : "",
          target,
          charId: active.chaId,
        };
      }

      case "module_regex": {
        const modules = await listHelperModules();
        const mod = typeof target.moduleIndex === "number" ? modules.list[target.moduleIndex] : undefined;
        if (!mod) return { ok: false, reason: "모듈을 선택해 주세요.", label: "모듈 정규식", content: "", target };
        const list = mod.regex ?? [];
        const idx = target.regexIndex ?? 0;
        const item = list[idx];
        return {
          ok: true,
          label: item ? `모듈 "${mod.name}" · 정규식 #${idx + 1}` : `모듈 "${mod.name}" · 정규식`,
          content: item ? JSON.stringify(item, null, 2) : "",
          target: { ...target, moduleId: mod.id },
        };
      }

      case "module_field": {
        const modules = await listHelperModules();
        const mod = typeof target.moduleIndex === "number" ? modules.list[target.moduleIndex] : undefined;
        if (!mod) return { ok: false, reason: "모듈을 선택해 주세요.", label: "모듈 필드", content: "", target };
        const fk = target.fieldKey || "backgroundEmbedding";
        return {
          ok: true,
          label: `모듈 "${mod.name}" · ${MODULE_FIELD_META[fk]?.label || fk}`,
          content: getModuleFieldValue(mod, fk),
          target: { ...target, fieldKey: fk, moduleId: mod.id },
        };
      }

      case "persona": {
        const personas = await listHelperPersonas();
        const idx = target.personaIndex ?? personas.activeIndex;
        const p = personas.list[idx];
        if (!p) return { ok: false, reason: "페르소나를 찾을 수 없습니다.", label: "페르소나", content: "", target };
        const fk = target.fieldKey || "personaPrompt";
        return {
          ok: true,
          label: `페르소나 "${p.name || `#${idx + 1}`}" · ${fk}`,
          content: getPersonaFieldValue(p, fk),
          target: { ...target, personaIndex: idx, fieldKey: fk },
        };
      }

      case "chat_note": {
        const cur = await this.getCurrentChat();
        if (!cur) return { ok: false, reason: "열려 있는 채팅이 없습니다.", label: "작가의 노트", content: "", target };
        return {
          ok: true,
          label: `${cur.char.data.name} · 작가의 노트`,
          content: String(cur.chat.note ?? ""),
          target,
          charId: cur.char.chaId,
          chatId: cur.chatId,
        };
      }

      case "chat_input": {
        const cur = await this.getCurrentChat();
        if (!cur) return { ok: false, reason: "열려 있는 채팅이 없습니다.", label: "채팅 입력창", content: "", target };
        const messages = await loadChatMessages(await getSqlStorage(), cur.chatId);
        return {
          ok: true,
          label: `채팅 입력창 · ${cur.char.data.name} (유저 대필)`,
          content: "",
          target,
          chatContext: this.buildActiveChatContext(cur.char, cur.chat, cur.chatIndex, messages),
          charId: cur.char.chaId,
          chatId: cur.chatId,
        };
      }

      case "config": {
        const fk = target.fieldKey ? isAllowedConfigKey(target.fieldKey) : null;
        if (fk) {
          let content = "";
          try {
            const val = await (await getSqlStorage()).setting.get(fk);
            content = typeof val === "string" ? val : JSON.stringify(val ?? "", null, 2);
          } catch {
            content = "";
          }
          return {
            ok: true,
            label: `설정 · ${fk}`,
            content,
            target,
          };
        }
        return {
          ok: true,
          label: "설정 / 컨피그",
          content: "",
          target,
        };
      }

      default:
        return { ok: true, label: "일반", content: "", target };
    }
  }

  private async getLoreListForTarget(target: HelperTarget): Promise<loreBook[] | null> {
    if (target.targetKind === "chat_lorebook" || target.loreScope === "chat") {
      const cur = await this.getCurrentChat();
      if (!cur) return null;
      return cur.chat.localLore ?? [];
    }
    if (target.targetKind === "module_lorebook" || target.loreScope === "module") {
      const modules = await listHelperModules();
      const mod = typeof target.moduleIndex === "number" ? modules.list[target.moduleIndex] : undefined;
      if (!mod) return null;
      return mod.lorebook ?? [];
    }
    const active = await this.getCurrentChar();
    if (!active || active.kind === "group") return null;
    return active.data.globalLore ?? [];
  }

  async buildExtraContext(
    _context: HelperContext,
    settings: HelperSettings,
    options: { referenceChatIndex?: number | null; attachedFetchLog?: Record<string, unknown> | null } = {},
  ): Promise<Record<string, unknown>> {
    const extra: Record<string, unknown> = {};
    const sql = await getSqlStorage();
    const active = await this.getCurrentChar();

    if (active) {
      const [chats, chatFolders] = await Promise.all([
        sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
        sql.chat.folder.list(active.chaId),
      ]);

      if (settings.includeCharSummary) {
        extra.charSummary = {
          charIndex: active.charIndex,
          name: active.data.name,
          type: active.kind,
          descLength: active.kind === "group" ? 0 : String(active.data.desc ?? "").length,
          firstMessageLength: String(active.data.firstMessage ?? "").length,
          altGreetingsCount: active.kind === "group" ? 0 : (active.data.alternateGreetings?.length ?? 0),
          loreCount: active.kind === "group" ? 0 : (active.data.globalLore?.length ?? 0),
          regexCount: active.kind === "group" ? 0 : (active.data.customscript?.length ?? 0),
          hasLua: active.kind === "group" ? false : extractLuaFromTriggers(active.data.triggerscript).isLua,
          chatCount: chats.length,
        };
      }

      if (settings.includeLoreSummary && active.kind === "character") {
        const lore = active.data.globalLore ?? [];
        if (lore.length > 0) {
          extra.loreSummary = lore.slice(0, 80).map((e, i) => ({
            loreIndex: i,
            mode: e.mode,
            comment: e.comment,
            key: e.key,
            alwaysActive: e.alwaysActive,
            insertorder: e.insertorder,
            folder: e.folder || "",
            chars: String(e.content ?? "").length,
          }));
        }
        const regex = active.data.customscript ?? [];
        if (regex.length > 0) {
          extra.charRegexSummary = regex.slice(0, 60).map((r, i) => ({
            regexIndex: i,
            comment: r.comment,
            type: r.type,
            in: r.in.slice(0, 80),
          }));
        }
      }

      if (chatFolders.length > 0) {
        extra.chatFolders = chatFolders.map((f, idx) => ({
          folderIndex: idx,
          id: f.id,
          name: f.name || "이름 없는 폴더",
          color: f.color || "",
          folded: Boolean(f.folded),
        }));
      }

      if (chats.length > 0) {
        const activeChatId = activeSelection.chatId;
        const curPage = activeChatId ? Math.max(0, chats.findIndex((c) => c.id === activeChatId)) : 0;
        extra.chatList = chats.slice(0, 40).map((ch, idx) => ({
          chatIndex: idx,
          name: ch.name || `채팅 #${idx + 1}`,
          current: idx === curPage,
          folderId: ch.folderId || null,
        }));

        const curChatItem = chats[curPage];
        if (curChatItem) {
          const curChatData = await sql.chat.read(curChatItem.id, "scriptstate");
          const st = curChatData.scriptstate && typeof curChatData.scriptstate === "object" ? curChatData.scriptstate : {};
          const keys = Object.keys(st).filter((k) => !BAD_KEYS.has(k) && st[k] !== undefined);
          if (keys.length > 0) {
            extra.chatVariables = keys.slice(0, 40).map((k) => ({
              name: k.startsWith("$") ? k.slice(1) : k,
              value: formatStateValue(st[k], 160),
            }));
          }
        }

        if (
          typeof options.referenceChatIndex === "number" &&
          options.referenceChatIndex >= 0 &&
          chats[options.referenceChatIndex]
        ) {
          const refLoaded = await loadHelperChatByIndex(active.chaId, options.referenceChatIndex);
          if (refLoaded) {
            const refMsgs = await loadChatMessages(sql, refLoaded.chatId);
            extra.referenceChat = {
              index: options.referenceChatIndex,
              ...this.buildActiveChatContext(active, refLoaded.chat, options.referenceChatIndex, refMsgs),
            };
          }
        }
      }
    }

    const personas = await listHelperPersonas();
    if (personas.list.length > 0) {
      extra.personasSummary = personas.list.slice(0, 30).map((p, i) => ({
        personaIndex: i,
        name: p.name,
        selected: i === personas.activeIndex,
        promptChars: String(p.personaPrompt ?? "").length,
      }));
    }

    const modules = await listHelperModules();
    if (modules.list.length > 0) {
      const enabledSet = new Set(modules.enabledModules);
      extra.modulesSummary = modules.list.slice(0, 40).map((m, i) => ({
        moduleIndex: i,
        id: m.id,
        name: m.name,
        enabledGlobally: enabledSet.has(m.id),
        loreCount: m.lorebook?.length ?? 0,
        regexCount: m.regex?.length ?? 0,
        hasLua: extractLuaFromTriggers(m.trigger).isLua,
      }));
    }

    if (settings.includeConfigSummary) {
      const cfg: Record<string, unknown> = {};
      const settingKeys: Array<keyof SettingFields> = [...ALLOWED_CONFIG_KEYS];
      const st = await sql.setting.getMany(settingKeys);
      for (const k of ALLOWED_CONFIG_KEYS) {
        try {
          const v = st[k];
          if (k === "customCSS" || k === "guiHTML") {
            cfg[k] = `(${String(v ?? "").length}자)`;
          } else {
            cfg[k] = typeof v === "object" && v !== null ? JSON.parse(JSON.stringify(v)) : v;
          }
        } catch {
          cfg[k] = "[Unreadable]";
        }
      }
      extra.configSummary = cfg;
    }

    if (options.attachedFetchLog) {
      extra.attachedFetchLog = options.attachedFetchLog;
    }

    return extra;
  }

  /**
   * Dry-run preview of a proposal without mutating any store.
   */
  async previewProposal(
    proposal: HelperProposal,
    target: HelperTarget,
    snapshot: HelperSnapshot | null,
    maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
  ): Promise<HelperPreview> {
    try {
      const action = proposal.action;

      if (action === "patch_text" || action === "replace_text") {
        const snap = snapshot?.ok ? snapshot : await this.readSnapshot(target);
        if (!snap.ok) return { ok: false, error: snap.reason || "대상을 읽을 수 없습니다." };
        const before = snap.content;
        let after = before;

        if (action === "patch_text") {
          const res = applyPatchEdits(before, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result!;
        } else {
          if (before.length > maxContentChars) {
            return {
              ok: false,
              error: `원문(${before.length.toLocaleString()}자)이 전송 한도(${maxContentChars.toLocaleString()}자)를 초과해 전체 덮어쓰기가 차단되었습니다. patch_text를 사용하세요.`,
            };
          }
          after = String(proposal.content ?? "");
        }

        const diff = buildDiffPreview(before, after);
        return {
          ok: true,
          targetLabel: snap.label,
          beforeText: before,
          afterText: after,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: before === after && target.targetKind !== "chat_input",
          target: snap.target,
        };
      }

      if (action === "update_field") {
        const active = await this.getCurrentChar();
        if (!active) return { ok: false, error: "선택된 캐릭터가 없습니다." };
        const fk = String(proposal.field ?? "");
        if (!ALLOWED_CHAR_FIELDS.includes(fk)) return { ok: false, error: `허용되지 않는 필드: ${fk}` };
        const before = getCharFieldValue(active, fk);
        let after = before;
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          const res = applyPatchEdits(before, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result ?? before;
        } else if (typeof proposal.content === "string") {
          if (before.length > maxContentChars) {
            return { ok: false, error: "원문이 전송 한도를 초과해 전체 덮어쓰기가 차단되었습니다." };
          }
          after = proposal.content;
        } else {
          return { ok: false, error: "content 또는 edits가 필요합니다." };
        }
        const diff = buildDiffPreview(before, after);
        return {
          ok: true,
          targetLabel: `${active.data.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          beforeText: before,
          afterText: after,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: before === after,
        };
      }

      if (action === "update_greeting" || action === "create_greeting" || action === "delete_greeting") {
        const active = await this.getCurrentChar();
        if (!active || active.kind === "group") return { ok: false, error: "단일 캐릭터를 선택해야 합니다." };
        const c = active.data;
        const alts = c.alternateGreetings ?? [];
        if (action === "create_greeting") {
          const after = String(proposal.content ?? "");
          const diff = buildDiffPreview("", after);
          return {
            ok: true,
            targetLabel: `${c.name} · 새 추가 첫 메시지 #${alts.length + 1}`,
            beforeText: "",
            afterText: after,
            diffLines: diff.lines,
            addedLines: diff.added,
            removedLines: diff.removed,
          };
        }
        const gIdx = Number(proposal.greetingIndex ?? -1);
        if (action === "delete_greeting") {
          if (!Number.isInteger(gIdx) || gIdx < 0 || gIdx >= alts.length) {
            return { ok: false, error: `삭제할 추가 첫 메시지 #${gIdx + 1}을 찾을 수 없습니다.` };
          }
          const diff = buildDiffPreview(alts[gIdx], "");
          return {
            ok: true,
            destructive: true,
            targetLabel: `${c.name} · 추가 첫 메시지 #${gIdx + 1} 삭제`,
            beforeText: alts[gIdx],
            afterText: "",
            diffLines: diff.lines,
            addedLines: diff.added,
            removedLines: diff.removed,
          };
        }
        const before = gIdx === -1 ? String(c.firstMessage ?? "") : String(alts[gIdx] ?? "");
        if (gIdx !== -1 && (gIdx < 0 || gIdx >= alts.length)) {
          return { ok: false, error: `추가 첫 메시지 #${gIdx + 1}을 찾을 수 없습니다.` };
        }
        let after = before;
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          const res = applyPatchEdits(before, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result ?? before;
        } else {
          after = String(proposal.content ?? "");
        }
        const diff = buildDiffPreview(before, after);
        return {
          ok: true,
          targetLabel: `${c.name} · ${gIdx === -1 ? "기본 첫 메시지" : `추가 첫 메시지 #${gIdx + 1}`}`,
          beforeText: before,
          afterText: after,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: before === after,
        };
      }

      if (action === "create_lorebook" || action === "update_lorebook" || action === "delete_lorebook" || action === "organize_lorebook") {
        const scope = await this.resolveScope(proposal, target);
        const list = await this.getLoreListByScope(scope, proposal, target);
        if (!list) return { ok: false, error: "대상 로어북 스코프를 찾을 수 없습니다." };

        if (action === "create_lorebook") {
          const after = String(proposal.content ?? "");
          const diff = buildDiffPreview("", after);
          return {
            ok: true,
            targetLabel: `${scope.label} · 새 로어북 "${String(proposal.comment || proposal.key || "무제")}"`,
            metaChanges: [
              { label: "이름", before: "(신규)", after: String(proposal.comment || "(없음)") },
              { label: "키워드", before: "(신규)", after: String(proposal.key || "(상시/없음)") },
              { label: "상시 활성", before: "-", after: proposal.alwaysActive ? "예" : "아니오" },
            ],
            diffLines: diff.lines,
            addedLines: diff.added,
            removedLines: diff.removed,
          };
        }

        if (action === "organize_lorebook") {
          const indices = Array.isArray(proposal.loreIndices) ? (proposal.loreIndices as number[]) : [];
          return {
            ok: true,
            targetLabel: `${scope.label} · 로어북 폴더 정리`,
            metaChanges: [
              { label: "폴더", before: "-", after: String(proposal.folderName || "(최상위)") },
              { label: "이동 항목 수", before: "-", after: `${indices.length}개` },
            ],
          };
        }

        const idx = Number(proposal.loreIndex ?? target.loreIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          return { ok: false, error: `로어북 #${idx + 1}을 찾을 수 없습니다.` };
        }
        const cur = list[idx];
        if (action === "delete_lorebook") {
          const diff = buildDiffPreview(cur.content || "", "");
          return {
            ok: true,
            destructive: true,
            targetLabel: `${scope.label} · 로어북 #${idx + 1} "${cur.comment || cur.key || "무제"}" 삭제`,
            diffLines: diff.lines,
            addedLines: diff.added,
            removedLines: diff.removed,
          };
        }

        const before = String(cur.content ?? "");
        let after = before;
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          const res = applyPatchEdits(before, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result!;
        } else if (typeof proposal.content === "string") {
          after = proposal.content;
        }
        const metaChanges: MetaChangeRow[] = [];
        for (const [k, label] of [
          ["comment", "이름"],
          ["key", "키워드"],
          ["secondkey", "보조 키"],
          ["insertorder", "삽입 순서"],
          ["alwaysActive", "상시 활성"],
        ] as const) {
          if (proposal[k] !== undefined && String(proposal[k]) !== String((cur as unknown as Record<string, unknown>)[k] ?? "")) {
            metaChanges.push({
              label,
              before: String((cur as unknown as Record<string, unknown>)[k] ?? ""),
              after: String(proposal[k]),
            });
          }
        }
        const diff = buildDiffPreview(before, after);
        return {
          ok: true,
          targetLabel: `${scope.label} · 로어북 #${idx + 1} "${cur.comment || cur.key || "무제"}"`,
          metaChanges,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: before === after && metaChanges.length === 0,
        };
      }

      if (action === "update_lua") {
        const scope = await this.resolveScope(proposal, target);
        const triggers = await this.getTriggersByScope(scope, proposal, target);
        if (!triggers) return { ok: false, error: "대상 Lua 스코프를 찾을 수 없습니다." };
        const lua = extractLuaFromTriggers(triggers);
        let after = lua.code;
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          const res = applyPatchEdits(lua.code, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result!;
        } else if (typeof proposal.code === "string") {
          after = proposal.code;
        } else if (typeof proposal.content === "string") {
          after = proposal.content;
        } else {
          return { ok: false, error: "code 또는 edits가 필요합니다." };
        }
        const diff = buildDiffPreview(lua.code, after);
        const warnings = lua.hasOtherTriggers
          ? [`기존 V1/V2 트리거(${lua.otherTriggerCount}개)가 Lua 스크립트로 통째로 대체됩니다.`]
          : [];
        return {
          ok: true,
          destructive: lua.hasOtherTriggers,
          warnings,
          targetLabel: `${scope.label} · Lua 트리거`,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: lua.code === after && !lua.hasOtherTriggers,
        };
      }

      if (action === "upsert_regex" || action === "delete_regex") {
        const scope = await this.resolveScope(proposal, target);
        const list = await this.getRegexListByScope(scope, proposal, target);
        if (!list) return { ok: false, error: "대상 정규식 스코프를 찾을 수 없습니다." };
        const idx = proposal.regexIndex !== undefined ? Number(proposal.regexIndex) : null;

        if (action === "delete_regex") {
          if (idx === null || !Number.isInteger(idx) || idx < 0 || idx >= list.length) {
            return { ok: false, error: `삭제할 정규식 #${(idx ?? 0) + 1}을 찾을 수 없습니다.` };
          }
          const cur = list[idx];
          return {
            ok: true,
            destructive: true,
            targetLabel: `${scope.label} · 정규식 #${idx + 1} "${cur.comment || cur.type}" 삭제`,
            metaChanges: [
              { label: "패턴", before: cur.in, after: "(삭제)" },
              { label: "치환", before: cur.out, after: "(삭제)" },
            ],
          };
        }

        const pattern = String(proposal.in ?? (idx !== null && list[idx] ? list[idx].in : ""));
        const flags = String(proposal.flag ?? (idx !== null && list[idx] ? list[idx].flag ?? "g" : "g"));
        const check = validateRegexPattern(pattern, flags);
        if (!check.ok) return { ok: false, error: `정규식 문법 오류: ${check.error}` };

        const existing = idx !== null && list[idx] ? list[idx] : null;
        const next = normalizeRegexEntry({
          ...(existing || {}),
          ...(proposal as Partial<customscript>),
        });
        const diff = buildDiffPreview(existing?.out ?? "", next.out);
        return {
          ok: true,
          targetLabel: existing
            ? `${scope.label} · 정규식 #${idx! + 1} "${next.comment || next.type}" 수정`
            : `${scope.label} · 새 정규식 "${next.comment || next.type}"`,
          metaChanges: [
            { label: "유형", before: existing?.type ?? "(신규)", after: next.type },
            { label: "패턴(in)", before: existing?.in ?? "(신규)", after: next.in },
            { label: "플래그", before: existing?.flag ?? "-", after: next.flag || "g" },
          ],
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
        };
      }

      if (action === "create_persona" || action === "update_persona" || action === "delete_persona") {
        const personas = await listHelperPersonas();
        const list = personas.list;
        if (action === "create_persona") {
          const diff = buildDiffPreview("", String(proposal.personaPrompt ?? ""));
          return {
            ok: true,
            targetLabel: `새 페르소나 "${String(proposal.name || "이름 없음")}"`,
            diffLines: diff.lines,
            addedLines: diff.added,
            removedLines: diff.removed,
          };
        }
        const idx = Number(proposal.personaIndex ?? target.personaIndex ?? personas.activeIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          return { ok: false, error: `페르소나 #${idx + 1}을 찾을 수 없습니다.` };
        }
        const cur = list[idx];
        if (action === "delete_persona") {
          if (list.length <= 1) return { ok: false, error: "마지막 남은 페르소나는 삭제할 수 없습니다." };
          return {
            ok: true,
            destructive: true,
            targetLabel: `페르소나 "${cur.name || `#${idx + 1}`}" 삭제`,
          };
        }
        const before = String(cur.personaPrompt ?? "");
        const after = typeof proposal.personaPrompt === "string" ? proposal.personaPrompt : before;
        const diff = buildDiffPreview(before, after);
        return {
          ok: true,
          targetLabel: `페르소나 "${cur.name || `#${idx + 1}`}" 수정`,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
        };
      }

      if (action === "update_config" || action === "update_theme") {
        const changes =
          action === "update_config"
            ? ((proposal.changes as Record<string, unknown>) || {})
            : {
                ...(proposal.colorSchemeName !== undefined ? { colorSchemeName: proposal.colorSchemeName } : {}),
                ...(proposal.textTheme !== undefined ? { textTheme: proposal.textTheme } : {}),
                ...(proposal.theme !== undefined ? { theme: proposal.theme } : {}),
                ...(proposal.customCSS !== undefined ? { customCSS: proposal.customCSS } : {}),
              };
        const sql = await getSqlStorage();
        const metaChanges: MetaChangeRow[] = [];
        for (const [k, v] of Object.entries(changes)) {
          const allowedKey = isAllowedConfigKey(k);
          if (!allowedKey) {
            return { ok: false, error: `허용되지 않는 설정 키입니다: ${k}` };
          }
          const curVal = await sql.setting.get(allowedKey);
          metaChanges.push({
            key: k,
            label: k,
            before: formatStateValue(curVal, 120),
            after: formatStateValue(v, 120),
          });
        }
        return {
          ok: true,
          targetLabel: action === "update_theme" ? "테마 · 스타일 변경" : "설정 변경",
          metaChanges,
          noOp: metaChanges.length === 0,
        };
      }

      if (action === "update_chat_vars") {
        const cur = await this.getCurrentChat();
        if (!cur) return { ok: false, error: "열려 있는 채팅이 없습니다." };
        const st = cur.chat.scriptstate ?? {};
        const metaChanges: MetaChangeRow[] = [];
        const setObj = (proposal.set as Record<string, unknown>) || {};
        for (const [rawKey, val] of Object.entries(setObj)) {
          const key = rawKey.startsWith("$") ? rawKey : `$${rawKey}`;
          metaChanges.push({
            label: `변수 ${rawKey}`,
            before: st[key] !== undefined ? formatStateValue(st[key], 100) : "(없음)",
            after: formatStateValue(val, 100),
          });
        }
        const remList = Array.isArray(proposal.remove) ? (proposal.remove as string[]) : [];
        for (const rawKey of remList) {
          const key = rawKey.startsWith("$") ? rawKey : `$${rawKey}`;
          metaChanges.push({
            label: `변수 ${rawKey}`,
            before: st[key] !== undefined ? formatStateValue(st[key], 100) : "(없음)",
            after: "(삭제)",
          });
        }
        return {
          ok: true,
          targetLabel: `${cur.char.data.name} · 채팅 변수 편집`,
          metaChanges,
          noOp: metaChanges.length === 0,
        };
      }

      if (action === "repair_workspace") {
        const audit = await this.auditWorkspace();
        return {
          ok: true,
          targetLabel: "워크스페이스 자동 수리",
          metaChanges: [
            { label: "감지된 문제", before: `오류 ${audit.errorCount} · 경고 ${audit.warnCount}`, after: "자동 수리 시도" },
          ],
        };
      }

      if (action === "organize_chat_folders") {
        const active = await this.getCurrentChar();
        if (!active) return { ok: false, error: "선택된 캐릭터가 없습니다." };
        const sql = await getSqlStorage();
        const op = String(proposal.operation ?? "");
        const [folders, chats] = await Promise.all([
          sql.chat.folder.list(active.chaId),
          sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
        ]);
        const chatIndices = Array.isArray(proposal.chatIndices)
          ? (proposal.chatIndices as number[]).filter((i) => Number.isInteger(i) && i >= 0 && i < chats.length)
          : [];
        const metaChanges: MetaChangeRow[] = [{ label: "작업", before: "-", after: op || "(미지정)" }];
        if (proposal.name || proposal.folderName) {
          metaChanges.push({ label: "폴더명", before: "-", after: String(proposal.name || proposal.folderName) });
        }
        if (proposal.color) {
          metaChanges.push({ label: "색상", before: "-", after: String(proposal.color) });
        }
        if (chatIndices.length > 0) {
          metaChanges.push({
            label: "대상 채팅",
            before: "-",
            after: chatIndices.map((i) => `#${i + 1} ${chats[i]?.name || "무제"}`).join(", "),
          });
        }
        if (op === "rename_folder" || op === "delete_folder") {
          const matched = this.findChatFolder(folders, proposal);
          if (!matched) return { ok: false, error: "대상 채팅 폴더를 찾을 수 없습니다." };
          metaChanges.unshift({ label: "기존 폴더", before: matched.folder.name || "(무제)", after: op === "delete_folder" ? "(삭제)" : String(proposal.name || matched.folder.name || "") });
        }
        return {
          ok: true,
          destructive: op === "delete_folder",
          targetLabel: `${active.data.name} · 채팅 폴더 정리`,
          metaChanges,
        };
      }

      if (action === "organize_character_folders") {
        const op = String(proposal.operation ?? "");
        const [rawOrder, chars] = await Promise.all([
          (await getSqlStorage()).setting.get("characterOrder"),
          listHelperCharacters(500),
        ]);
        const order = Array.isArray(rawOrder) ? rawOrder : [];
        const charIndices = Array.isArray(proposal.charIndices)
          ? (proposal.charIndices as number[]).filter((i) => Number.isInteger(i) && i >= 0 && i < chars.length)
          : [];
        const metaChanges: MetaChangeRow[] = [{ label: "작업", before: "-", after: op || "(미지정)" }];
        if (proposal.name || proposal.folderName) {
          metaChanges.push({ label: "폴더명", before: "-", after: String(proposal.name || proposal.folderName) });
        }
        if (charIndices.length > 0) {
          metaChanges.push({
            label: "대상 캐릭터",
            before: "-",
            after: charIndices.map((i) => chars[i]?.name || `#${i + 1}`).join(", "),
          });
        }
        if (op === "rename_folder" || op === "delete_folder") {
          const matched = this.findCharacterFolder(order, proposal);
          if (!matched) return { ok: false, error: "대상 캐릭터 폴더를 찾을 수 없습니다." };
          metaChanges.unshift({
            label: "기존 폴더",
            before: matched.folder.name || "(무제)",
            after: op === "delete_folder" ? "(삭제 · 캐릭터는 최상위 유지)" : String(proposal.name || matched.folder.name || ""),
          });
        }
        return {
          ok: true,
          destructive: op === "delete_folder",
          targetLabel: "캐릭터 폴더 정리",
          metaChanges,
        };
      }

      // General structured actions preview
      return {
        ok: true,
        destructive: action === "manage_chat_messages" && proposal.operation === "delete",
        targetLabel: String(proposal.title || action),
        metaChanges: Object.entries(proposal)
          .filter(([k]) => k !== "action" && k !== "title" && k !== "summary")
          .slice(0, 8)
          .map(([k, v]) => ({ label: k, before: "-", after: formatStateValue(v, 140) })),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Applies a validated proposal directly to HaejeokRisuai's domain stores and records an Undo entry.
   */
  async applyProposal(
    proposal: HelperProposal,
    target: HelperTarget,
    options: { groupId?: string; maxContentChars?: number } = {},
  ): Promise<{ ok: boolean; undoId?: string; summary: string; error?: string }> {
    const groupId = options.groupId;
    const action = proposal.action;

    try {
      if (action === "patch_text" || action === "replace_text") {
        return await this.applyTextAction(proposal, target, groupId, options.maxContentChars);
      }

      if (action === "update_field") {
        const active = await this.getCurrentChar();
        if (!active) throw new Error("선택된 캐릭터가 없습니다.");
        const fk = String(proposal.field ?? "");
        const before = getCharFieldValue(active, fk);
        const after =
          Array.isArray(proposal.edits) && proposal.edits.length > 0
            ? this.mustPatch(before, proposal.edits as TextEdit[])
            : String(proposal.content ?? "");
        const prevPatch = buildCharFieldPatch(active, fk, before);
        const nextPatch = buildCharFieldPatch(active, fk, after);
        await this.commitCharFieldPatch(active, nextPatch);
        const undoId = this.pushUndo({
          groupId,
          label: `${active.data.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          restore: async () => {
            await this.commitCharFieldPatch(active, prevPatch);
          },
        });
        return { ok: true, undoId, summary: `${active.data.name}의 ${CHAR_FIELD_META[fk]?.label || fk}을(를) 저장했습니다.` };
      }

      if (action === "update_greeting" || action === "create_greeting" || action === "delete_greeting") {
        const active = await this.getCurrentChar();
        if (!active || active.kind === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
        const prevFirst = active.data.firstMessage;
        const prevAlts = clone(active.data.alternateGreetings ?? []);
        let nextFirst = prevFirst;
        const nextAlts = clone(prevAlts);
        const sql = await getSqlStorage();
        const chatFmChanges: Array<{ chatId: string; prevFmIndex: number | undefined; nextFmIndex: number }> = [];

        if (action === "create_greeting") {
          nextAlts.push(String(proposal.content ?? ""));
        } else if (action === "delete_greeting") {
          const idx = Number(proposal.greetingIndex);
          nextAlts.splice(idx, 1);
          const chats = await sql.chat.list(active.chaId, { offset: 0, limit: 200 });
          if (chats.length > 0) {
            const chatRows = await sql.chat.readMany(chats.map((c) => c.id), ["fmIndex"]);
            for (const ch of chatRows) {
              if (ch.fmIndex === idx) {
                chatFmChanges.push({ chatId: ch.id, prevFmIndex: ch.fmIndex, nextFmIndex: -1 });
              } else if (typeof ch.fmIndex === "number" && ch.fmIndex > idx) {
                chatFmChanges.push({ chatId: ch.id, prevFmIndex: ch.fmIndex, nextFmIndex: ch.fmIndex - 1 });
              }
            }
          }
        } else {
          const idx = Number(proposal.greetingIndex ?? -1);
          const before = idx === -1 ? String(prevFirst ?? "") : String(nextAlts[idx] ?? "");
          const after =
            Array.isArray(proposal.edits) && proposal.edits.length > 0
              ? this.mustPatch(before, proposal.edits as TextEdit[])
              : String(proposal.content ?? "");
          if (idx === -1) nextFirst = after;
          else nextAlts[idx] = after;
        }
        await this.commitCharacter(active, { firstMessage: nextFirst, alternateGreetings: nextAlts });
        for (const ch of chatFmChanges) {
          await sql.chat.update(ch.chatId, { fmIndex: ch.nextFmIndex });
        }
        const undoId = this.pushUndo({
          groupId,
          label: `${active.data.name} 첫 메시지 변경`,
          restore: async () => {
            await this.commitCharacter(active, { firstMessage: prevFirst, alternateGreetings: prevAlts });
            for (const ch of chatFmChanges) {
              await sql.chat.update(ch.chatId, { fmIndex: ch.prevFmIndex });
            }
          },
        });
        return { ok: true, undoId, summary: `${active.data.name}의 첫 메시지를 반영했습니다.` };
      }

      if (action === "create_lorebook" || action === "update_lorebook" || action === "delete_lorebook" || action === "organize_lorebook") {
        return await this.applyLoreAction(proposal, target, groupId);
      }

      if (action === "update_lua") {
        return await this.applyLuaAction(proposal, target, groupId);
      }

      if (action === "upsert_regex" || action === "delete_regex") {
        return await this.applyRegexAction(proposal, target, groupId);
      }

      if (action === "create_persona" || action === "update_persona" || action === "delete_persona") {
        return await this.applyPersonaAction(proposal, target, groupId);
      }

      if (action === "update_config" || action === "update_theme") {
        const changes =
          action === "update_config"
            ? ((proposal.changes as Record<string, unknown>) || {})
            : {
                ...(proposal.colorSchemeName !== undefined ? { colorSchemeName: proposal.colorSchemeName } : {}),
                ...(proposal.textTheme !== undefined ? { textTheme: proposal.textTheme } : {}),
                ...(proposal.theme !== undefined ? { theme: proposal.theme } : {}),
                ...(proposal.customCSS !== undefined ? { customCSS: proposal.customCSS } : {}),
              };
        const sql = await getSqlStorage();
        const prevEntries: Array<{ key: AllowedConfigKey; prev: unknown }> = [];
        for (const [k, v] of Object.entries(changes)) {
          const allowedKey = isAllowedConfigKey(k);
          if (!allowedKey) {
            throw new Error(`허용되지 않는 설정 키: ${k}`);
          }
          const prevVal = await sql.setting.get(allowedKey);
          prevEntries.push({ key: allowedKey, prev: clone(prevVal) });
          await setAllowedSettingValue(allowedKey, v);
        }
        if (typeof changes.colorSchemeName === "string") {
          await changeColorScheme(changes.colorSchemeName);
        }
        if (changes.textTheme !== undefined || changes.customCSS !== undefined) {
          await updateTextThemeAndCSS();
        }
        const undoId = this.pushUndo({
          groupId,
          label: action === "update_theme" ? "테마 변경" : "설정 변경",
          restore: async () => {
            let prevColorScheme: string | undefined;
            let restoreCss = false;
            for (const entry of prevEntries) {
              if (entry.prev !== undefined) {
                await setAllowedSettingValue(entry.key, entry.prev);
              }
              if (entry.key === "colorSchemeName" && typeof entry.prev === "string") {
                prevColorScheme = entry.prev;
              }
              if (entry.key === "textTheme" || entry.key === "customCSS") {
                restoreCss = true;
              }
            }
            if (prevColorScheme) {
              await changeColorScheme(prevColorScheme);
            }
            if (restoreCss) {
              await updateTextThemeAndCSS();
            }
          },
        });
        return { ok: true, undoId, summary: `설정(${Object.keys(changes).join(", ")})을 적용했습니다.` };
      }

      if (action === "update_chat_vars") {
        const cur = await this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        const prevState = clone(cur.chat.scriptstate ?? {});
        const state: Record<string, string | number | boolean | null> = { ...prevState };
        const setObj = (proposal.set as Record<string, string | number | boolean>) || {};
        for (const [rawKey, val] of Object.entries(setObj)) {
          const key = rawKey.startsWith("$") ? rawKey : `$${rawKey}`;
          state[key] = val;
        }
        const remList = Array.isArray(proposal.remove) ? (proposal.remove as string[]) : [];
        for (const rawKey of remList) {
          delete state[rawKey];
          delete state[rawKey.startsWith("$") ? rawKey : `$${rawKey}`];
        }
        await this.commitChat(cur.chatId, { scriptstate: state });
        const undoId = this.pushUndo({
          groupId,
          label: "채팅 변수 편집",
          restore: async () => {
            await this.commitChat(cur.chatId, { scriptstate: prevState });
          },
        });
        return { ok: true, undoId, summary: "채팅 변수를 업데이트했습니다." };
      }

      if (action === "create_module") {
        const sql = await getSqlStorage();
        const modName = String(proposal.name || "새 모듈");
        const created = await sql.module.create(modName);
        const modPatch: ModuleUpdate = {
          description: String(proposal.description || ""),
          namespace: String(proposal.namespace || ""),
          lorebook: Array.isArray(proposal.lorebook) ? (proposal.lorebook as Partial<loreBook>[]).map(normalizeLoreEntry) : [],
          regex: Array.isArray(proposal.regex) ? (proposal.regex as Partial<customscript>[]).map(normalizeRegexEntry) : [],
          trigger: typeof proposal.luaCode === "string" ? buildLuaTriggers(proposal.luaCode) : [],
          backgroundEmbedding: String(proposal.backgroundEmbedding || ""),
          customModuleToggle: String(proposal.customModuleToggle || ""),
        };
        await sql.module.update(created.id, modPatch);
        const prevEnabled = clone((await sql.setting.get("enabledModules")) ?? []);
        if (proposal.enableGlobally) {
          const nextEnabled = prevEnabled.includes(created.id) ? prevEnabled : [...prevEnabled, created.id];
          await sql.setting.set("enabledModules", nextEnabled);
        }
        let prevChatModules: { chatId: string; modules: string[] } | null = null;
        if (proposal.enableInCurrentChat) {
          const cur = await this.getCurrentChat();
          if (cur) {
            const existing = clone(cur.chat.modules ?? []);
            prevChatModules = { chatId: cur.chatId, modules: existing };
            await this.commitChat(cur.chatId, { modules: [...existing, created.id] });
          }
        }
        const undoId = this.pushUndo({
          groupId,
          label: `새 모듈 생성 (${modName})`,
          restore: async () => {
            await sql.module.delete(created.id);
            if (proposal.enableGlobally) {
              await sql.setting.set("enabledModules", prevEnabled);
            }
            if (prevChatModules) {
              await this.commitChat(prevChatModules.chatId, { modules: prevChatModules.modules });
            }
          },
        });
        return { ok: true, undoId, summary: `새 모듈 "${modName}"을(를) 생성했습니다.` };
      }

      if (action === "create_character") {
        const sql = await getSqlStorage();
        const charName = String(proposal.name || "새 캐릭터");
        const created = await sql.character.create(charName);
        const patch: CharacterUpdate = {
          name: charName,
          desc: String(proposal.desc || ""),
          firstMessage: String(proposal.firstMessage || ""),
          personality: String(proposal.personality || ""),
          scenario: String(proposal.scenario || ""),
          exampleMessage: String(proposal.exampleMessage || ""),
          systemPrompt: String(proposal.systemPrompt || ""),
          replaceGlobalNote: String(proposal.replaceGlobalNote || ""),
          additionalText: String(proposal.additionalText || ""),
          creatorNotes: String(proposal.creatorNotes || ""),
          tags: Array.isArray(proposal.tags) ? proposal.tags.map((t) => String(t)) : [],
          defaultVariables: String(proposal.defaultVariables || ""),
          backgroundHTML: String(proposal.backgroundHTML || ""),
          customModuleToggle: String(proposal.customModuleToggle || ""),
        };
        await sql.character.update(created.id, patch);
        await sql.chat.create(created.id, "New Chat 1");
        const allChars = await listHelperCharacters(500);
        const addedIndex = allChars.findIndex((c) => c.chaId === created.id);
        const undoId = this.pushUndo({
          groupId,
          label: `새 캐릭터 생성 (${charName})`,
          restore: async () => {
            await sql.character.delete(created.id);
          },
        });
        return { ok: true, undoId, summary: `새 캐릭터 "${charName}"${addedIndex >= 0 ? `(#${addedIndex + 1})` : ""}을(를) 생성했습니다.` };
      }

      if (action === "update_char_settings") {
        const active = await this.getCurrentChar();
        if (!active || active.kind === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
        const prevPatch: CharacterUpdate = {
          loreSettings: clone(active.data.loreSettings),
          bias: clone(active.data.bias),
          tags: clone(active.data.tags),
        };
        const nextPatch: CharacterUpdate = {};
        if (proposal.loreSettings && typeof proposal.loreSettings === "object") {
          const base = active.data.loreSettings ?? {
            tokenBudget: 800,
            scanDepth: 2,
            recursiveScanning: false,
            fullWordMatching: false,
          };
          nextPatch.loreSettings = {
            ...base,
            ...(proposal.loreSettings as Partial<NonNullable<CharacterUpdate["loreSettings"]>>),
          };
        }
        if (Array.isArray(proposal.bias)) nextPatch.bias = proposal.bias as [string, number][];
        if (Array.isArray(proposal.tags)) nextPatch.tags = proposal.tags.map((t) => String(t));
        await this.commitCharacter(active, nextPatch);
        const undoId = this.pushUndo({
          groupId,
          label: `${active.data.name} 고급 설정`,
          restore: async () => {
            await this.commitCharacter(active, prevPatch);
          },
        });
        return { ok: true, undoId, summary: `${active.data.name}의 고급 설정을 반영했습니다.` };
      }

      if (action === "import_chat" || action === "create_chat") {
        return await this.applyChatTransferAction(proposal, groupId);
      }

      if (action === "organize_chat_folders") {
        return await this.applyChatFolderAction(proposal, groupId);
      }

      if (action === "organize_character_folders") {
        return await this.applyCharacterFolderAction(proposal, groupId);
      }

      if (action === "manage_chat_messages") {
        const cur = await this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        const sql = await getSqlStorage();
        const prevMsgs = await loadChatMessages(sql, cur.chatId);
        const msgs: Message[] = clone(prevMsgs);
        const op = String(proposal.operation ?? "");
        const idx = Number(proposal.messageIndex ?? msgs.length - 1);

        if (op === "edit") {
          if (idx < 0 || idx >= msgs.length) throw new Error(`메시지 #${idx + 1}을 찾을 수 없습니다.`);
          msgs[idx] = { ...msgs[idx], data: String(proposal.data ?? "") };
        } else if (op === "insert") {
          const insertAt = Number.isInteger(idx) && idx >= 0 && idx <= msgs.length ? idx : msgs.length;
          msgs.splice(insertAt, 0, {
            role: proposal.role === "user" ? "user" : "char",
            data: String(proposal.data ?? ""),
            chatId: uuidv4(),
            illustrations: [],
            saying: "",
            time: Date.now(),
            generationInfo: {},
            promptInfo: {},
            name: "",
            otherUser: false,
            disabled: false,
            isComment: false,
          });
        } else if (op === "delete") {
          if (idx < 0 || idx >= msgs.length) throw new Error(`메시지 #${idx + 1}을 찾을 수 없습니다.`);
          msgs.splice(idx, 1);
        } else {
          throw new Error(`지원하지 않는 operation: ${op}`);
        }
        await syncChatMessages(cur.chatId, prevMsgs, msgs);
        const undoId = this.pushUndo({
          groupId,
          label: `채팅 메시지 ${op}`,
          restore: async () => {
            await syncChatMessages(cur.chatId, msgs, prevMsgs);
          },
        });
        return { ok: true, undoId, summary: `채팅 메시지(${op})를 반영했습니다.` };
      }

      if (action === "update_memory") {
        const cur = await this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        const prevHypa = clone(cur.chat.hypaV3Data);
        const prevSupa = cur.chat.supaMemoryData;
        if (proposal.target === "hypaV3" && cur.chat.hypaV3Data?.summaries) {
          const nextHypa = clone(cur.chat.hypaV3Data);
          const idx = Number(proposal.summaryIndex ?? 0);
          if (!nextHypa.summaries[idx]) throw new Error(`HypaV3 요약 #${idx + 1}을 찾을 수 없습니다.`);
          nextHypa.summaries[idx].text = String(proposal.content ?? "");
          await this.commitChat(cur.chatId, { hypaV3Data: nextHypa });
        } else {
          await this.commitChat(cur.chatId, { supaMemoryData: String(proposal.content ?? "") });
        }
        const undoId = this.pushUndo({
          groupId,
          label: "메모리 요약 편집",
          restore: async () => {
            await this.commitChat(cur.chatId, { hypaV3Data: prevHypa, supaMemoryData: prevSupa });
          },
        });
        return { ok: true, undoId, summary: "메모리 요약을 업데이트했습니다." };
      }

      if (action === "update_group_chat") {
        const active = await this.getCurrentChar();
        if (!active || active.kind !== "group") throw new Error("그룹챗을 선택해야 합니다.");
        const prevPatch: GroupChatUpdate = {
          orderByOrder: active.data.orderByOrder,
          useCharacterLore: active.data.useCharacterLore,
          autoMode: active.data.autoMode,
          name: active.data.name,
        };
        const nextPatch: GroupChatUpdate = {};
        if (typeof proposal.orderByOrder === "boolean") nextPatch.orderByOrder = proposal.orderByOrder;
        if (typeof proposal.useCharacterLore === "boolean") nextPatch.useCharacterLore = proposal.useCharacterLore;
        if (typeof proposal.autoMode === "boolean") nextPatch.autoMode = proposal.autoMode;
        if (typeof proposal.name === "string") nextPatch.name = proposal.name;
        await this.commitGroup(active, nextPatch);
        const undoId = this.pushUndo({
          groupId,
          label: "그룹챗 설정 수정",
          restore: async () => {
            await this.commitGroup(active, prevPatch);
          },
        });
        return { ok: true, undoId, summary: "그룹챗 설정을 저장했습니다." };
      }

      if (action === "port_from_character") {
        const active = await this.getCurrentChar();
        if (!active || active.kind === "group") throw new Error("대상 단일 캐릭터를 선택해야 합니다.");
        const srcIdx = Number(proposal.sourceCharIndex);
        const srcLoaded = await loadHelperCharacterByIndex(srcIdx);
        if (!srcLoaded || srcLoaded.kind === "group") throw new Error(`원본 캐릭터 #${srcIdx + 1}을 찾을 수 없습니다.`);
        const srcChar = srcLoaded.data;
        const prevPatch: CharacterUpdate = {
          globalLore: clone(active.data.globalLore),
          customscript: clone(active.data.customscript),
          triggerscript: clone(active.data.triggerscript),
          backgroundHTML: active.data.backgroundHTML,
          defaultVariables: active.data.defaultVariables,
        };
        const nextPatch: CharacterUpdate = {};
        const items = Array.isArray(proposal.items) ? proposal.items.map((x) => String(x)) : [];
        const copied: string[] = [];

        if (items.includes("lorebook") && srcChar.globalLore?.length) {
          nextPatch.globalLore = [...(active.data.globalLore ?? []), ...clone(srcChar.globalLore)];
          copied.push(`로어북 ${srcChar.globalLore.length}개`);
        }
        if (items.includes("regex") && srcChar.customscript?.length) {
          nextPatch.customscript = [...(active.data.customscript ?? []), ...clone(srcChar.customscript)];
          copied.push(`정규식 ${srcChar.customscript.length}개`);
        }
        if (items.includes("lua") && srcChar.triggerscript?.length) {
          nextPatch.triggerscript = clone(srcChar.triggerscript);
          copied.push("Lua/트리거");
        }
        if (items.includes("backgroundHTML") && srcChar.backgroundHTML) {
          nextPatch.backgroundHTML = srcChar.backgroundHTML;
          copied.push("백그라운드 HTML");
        }
        if (items.includes("defaultVariables") && srcChar.defaultVariables) {
          nextPatch.defaultVariables = srcChar.defaultVariables;
          copied.push("기본 변수");
        }

        await this.commitCharacter(active, nextPatch);
        const undoId = this.pushUndo({
          groupId,
          label: `캐릭터 포팅 (${srcChar.name} → ${active.data.name})`,
          restore: async () => {
            await this.commitCharacter(active, prevPatch);
          },
        });
        return { ok: true, undoId, summary: `"${srcChar.name}"에서 ${copied.join(", ") || "항목"}을(를) 포팅했습니다.` };
      }

      if (action === "repair_workspace") {
        const res = await this.repairWorkspace(groupId);
        return res;
      }

      return { ok: false, summary: "", error: `아직 지원하지 않는 액션입니다: ${action}` };
    } catch (err) {
      return { ok: false, summary: "", error: err instanceof Error ? err.message : String(err) };
    }
  }

  private mustPatch(original: string, edits: TextEdit[]): string {
    const res = applyPatchEdits(original, edits);
    if (!res.ok) throw new Error(res.error || "부분 편집 실패");
    return res.result!;
  }

  private async applyTextAction(
    proposal: HelperProposal,
    target: HelperTarget,
    groupId?: string,
    maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
  ): Promise<{ ok: boolean; undoId?: string; summary: string }> {
    const snap = await this.readSnapshot(target);
    if (!snap.ok) throw new Error(snap.reason || "대상을 읽을 수 없습니다.");
    const before = snap.content;
    const after =
      proposal.action === "patch_text"
        ? this.mustPatch(before, proposal.edits as TextEdit[])
        : (() => {
            if (before.length > maxContentChars) {
              throw new Error("원문이 전송 한도를 초과해 전체 덮어쓰기가 차단되었습니다.");
            }
            return String(proposal.content ?? "");
          })();

    if (target.targetKind === "chat_input") {
      this.onChatInputFill?.(after);
      return { ok: true, summary: "채팅 입력창에 대필 텍스트를 채웠습니다." };
    }

    if (target.targetKind === "char_field") {
      return this.applyProposal(
        { action: "update_field", field: target.fieldKey || "desc", content: after },
        target,
        { groupId },
      );
    }

    if (target.targetKind === "char_alt_greeting") {
      return this.applyProposal(
        { action: "update_greeting", greetingIndex: target.greetingIndex ?? 0, content: after },
        target,
        { groupId },
      );
    }

    if (target.targetKind === "char_lua" || target.targetKind === "module_lua") {
      return this.applyProposal(
        {
          action: "update_lua",
          scope: target.targetKind === "module_lua" ? "module" : "character",
          moduleIndex: target.moduleIndex,
          code: after,
        },
        target,
        { groupId },
      );
    }

    if (target.targetKind === "chat_note") {
      const cur = await this.getCurrentChat();
      if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
      const prevNote = cur.chat.note;
      await this.commitChat(cur.chatId, { note: after });
      const undoId = this.pushUndo({
        groupId,
        label: "작가의 노트 수정",
        restore: async () => {
          await this.commitChat(cur.chatId, { note: prevNote });
        },
      });
      return { ok: true, undoId, summary: "작가의 노트를 저장했습니다." };
    }

    if (target.targetKind === "persona") {
      const personas = await listHelperPersonas();
      const idx = target.personaIndex ?? personas.activeIndex;
      const fk = target.fieldKey || "personaPrompt";
      return this.applyProposal(
        { action: "update_persona", personaIndex: idx, [fk]: after },
        target,
        { groupId },
      );
    }

    if (target.targetKind === "module_field") {
      const modIdx = target.moduleIndex;
      const modules = await listHelperModules();
      const mod = typeof modIdx === "number" ? modules.list[modIdx] : undefined;
      if (!mod) throw new Error("대상 모듈을 찾을 수 없습니다.");
      const fk = target.fieldKey || "backgroundEmbedding";
      if (!ALLOWED_MODULE_FIELDS.includes(fk)) throw new Error(`허용되지 않는 모듈 필드: ${fk}`);
      const prevVal = getModuleFieldValue(mod, fk);
      const prevPatch = buildModuleFieldPatch(fk, prevVal);
      const nextPatch = buildModuleFieldPatch(fk, after);
      const sql = await getSqlStorage();
      await sql.module.update(mod.id, nextPatch);
      const undoId = this.pushUndo({
        groupId,
        label: `모듈 "${mod.name}" · ${fk}`,
        restore: async () => {
          await sql.module.update(mod.id, prevPatch);
        },
      });
      return { ok: true, undoId, summary: `모듈 "${mod.name}"의 ${fk}을(를) 저장했습니다.` };
    }

    if (target.targetKind === "config" && target.fieldKey) {
      return this.applyProposal(
        { action: "update_config", changes: { [target.fieldKey]: after } },
        target,
        { groupId },
      );
    }

    if (
      (target.targetKind === "char_lorebook" ||
        target.targetKind === "chat_lorebook" ||
        target.targetKind === "module_lorebook") &&
      typeof target.loreIndex === "number"
    ) {
      const fk = target.fieldKey || "content";
      return this.applyProposal(
        {
          action: "update_lorebook",
          scope:
            target.targetKind === "chat_lorebook"
              ? "chat"
              : target.targetKind === "module_lorebook"
                ? "module"
                : "character",
          moduleIndex: target.moduleIndex,
          loreIndex: target.loreIndex,
          [fk]: after,
        },
        target,
        { groupId },
      );
    }

    throw new Error("현재 자유대화 모드에서는 patch_text/replace_text를 적용할 특정 대상이 없습니다.");
  }

  private async resolveScope(
    proposal: HelperProposal,
    target: HelperTarget,
  ): Promise<{ kind: "character" | "chat" | "module"; label: string }> {
    const raw = String(proposal.scope ?? target.loreScope ?? "");
    if (raw === "chat" || target.targetKind === "chat_lorebook") return { kind: "chat", label: "현재 채팅" };
    if (
      raw === "module" ||
      target.targetKind === "module_lorebook" ||
      target.targetKind === "module_lua" ||
      target.targetKind === "module_regex"
    ) {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const modules = await listHelperModules();
      const mod = modules.list[modIdx];
      return { kind: "module", label: `모듈 "${mod?.name || `#${modIdx + 1}`}"` };
    }
    const active = await this.getCurrentChar();
    return { kind: "character", label: active?.data.name || "캐릭터" };
  }

  private async getLoreListByScope(
    scope: { kind: "character" | "chat" | "module" },
    proposal: HelperProposal,
    target: HelperTarget,
  ): Promise<loreBook[] | null> {
    if (scope.kind === "chat") {
      return (await this.getCurrentChat())?.chat.localLore ?? null;
    }
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const modules = await listHelperModules();
      return modules.list[modIdx]?.lorebook ?? null;
    }
    const active = await this.getCurrentChar();
    if (!active || active.kind === "group") return null;
    return active.data.globalLore ?? [];
  }

  private async getRegexListByScope(
    scope: { kind: "character" | "chat" | "module" },
    proposal: HelperProposal,
    target: HelperTarget,
  ): Promise<customscript[] | null> {
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const modules = await listHelperModules();
      return modules.list[modIdx]?.regex ?? null;
    }
    const active = await this.getCurrentChar();
    if (!active || active.kind === "group") return null;
    return active.data.customscript ?? [];
  }

  private async getTriggersByScope(
    scope: { kind: "character" | "chat" | "module" },
    proposal: HelperProposal,
    target: HelperTarget,
  ): Promise<triggerscript[] | null> {
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const modules = await listHelperModules();
      return modules.list[modIdx]?.trigger ?? null;
    }
    const active = await this.getCurrentChar();
    if (!active || active.kind === "group") return null;
    return active.data.triggerscript ?? [];
  }

  private async mutateScope<T>(
    scope: { kind: "character" | "chat" | "module"; label: string },
    proposal: HelperProposal,
    target: HelperTarget,
    undoLabel: string,
    groupId: string | undefined,
    mutator: (holder: { lore: loreBook[]; regex: customscript[]; trigger: triggerscript[] }) => T,
  ): Promise<{ result: T; undoId: string }> {
    const sql = await getSqlStorage();
    if (scope.kind === "chat") {
      const cur = await this.getCurrentChat();
      if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
      const prevLore = clone(cur.chat.localLore ?? []);
      const nextLore = clone(prevLore);
      const holder = { lore: nextLore, regex: [] as customscript[], trigger: [] as triggerscript[] };
      const result = mutator(holder);
      await this.commitChat(cur.chatId, { localLore: holder.lore });
      const undoId = this.pushUndo({
        groupId,
        label: undoLabel,
        restore: async () => {
          await this.commitChat(cur.chatId, { localLore: prevLore });
        },
      });
      return { result, undoId };
    }

    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const modules = await listHelperModules();
      const mod = modules.list[modIdx];
      if (!mod) throw new Error(`모듈 #${modIdx + 1}을 찾을 수 없습니다.`);
      const prevLore = clone(mod.lorebook ?? []);
      const prevRegex = clone(mod.regex ?? []);
      const prevTrigger = clone(mod.trigger ?? []);
      const holder = {
        lore: clone(prevLore),
        regex: clone(prevRegex),
        trigger: clone(prevTrigger),
      };
      const result = mutator(holder);
      await sql.module.update(mod.id, {
        lorebook: holder.lore,
        regex: holder.regex,
        trigger: holder.trigger,
      });
      const undoId = this.pushUndo({
        groupId,
        label: undoLabel,
        restore: async () => {
          await sql.module.update(mod.id, {
            lorebook: prevLore,
            regex: prevRegex,
            trigger: prevTrigger,
          });
        },
      });
      return { result, undoId };
    }

    const active = await this.getCurrentChar();
    if (!active || active.kind === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
    const prevLore = clone(active.data.globalLore ?? []);
    const prevRegex = clone(active.data.customscript ?? []);
    const prevTrigger = clone(active.data.triggerscript ?? []);
    const holder = {
      lore: clone(prevLore),
      regex: clone(prevRegex),
      trigger: clone(prevTrigger),
    };
    const result = mutator(holder);
    await this.commitCharacter(active, {
      globalLore: holder.lore,
      customscript: holder.regex,
      triggerscript: holder.trigger,
    });
    const undoId = this.pushUndo({
      groupId,
      label: undoLabel,
      restore: async () => {
        await this.commitCharacter(active, {
          globalLore: prevLore,
          customscript: prevRegex,
          triggerscript: prevTrigger,
        });
      },
    });
    return { result, undoId };
  }

  private async applyLoreAction(proposal: HelperProposal, target: HelperTarget, groupId?: string) {
    const scope = await this.resolveScope(proposal, target);
    const action = proposal.action;

    const { result: summary, undoId } = await this.mutateScope(
      scope,
      proposal,
      target,
      `${scope.label} 로어북 변경`,
      groupId,
      (holder) => {
        if (action === "create_lorebook") {
          let folderKey = "";
          if (proposal.folderName || proposal.folder || proposal.folderIndex !== undefined) {
            const resolved = resolveFolderRef(holder.lore, {
              folder: proposal.folder,
              folderName: proposal.folderName,
              folderIndex: proposal.folderIndex,
            });
            if (resolved.ok) folderKey = resolved.folderKey;
          }
          const entry = normalizeLoreEntry({
            comment: String(proposal.comment ?? ""),
            key: String(proposal.key ?? ""),
            secondkey: String(proposal.secondkey ?? ""),
            content: String(proposal.content ?? ""),
            insertorder: proposal.insertorder !== undefined ? Number(proposal.insertorder) : 100,
            alwaysActive: Boolean(proposal.alwaysActive),
            selective: Boolean(proposal.selective),
            useRegex: Boolean(proposal.useRegex),
            folder: folderKey || undefined,
          });
          holder.lore.push(entry);
          return `${scope.label}에 새 로어북 "${entry.comment || entry.key || "무제"}"을(를) 추가했습니다.`;
        }

        if (action === "organize_lorebook") {
          let folderKey = "";
          if (proposal.folderName || proposal.folder || proposal.folderIndex !== undefined) {
            const resolved = resolveFolderRef(holder.lore, {
              folder: proposal.folder,
              folderName: proposal.folderName,
              folderIndex: proposal.folderIndex,
            });
            if (resolved.ok) {
              folderKey = resolved.folderKey;
            } else if (proposal.createFolder !== false && typeof proposal.folderName === "string" && proposal.folderName.trim()) {
              folderKey = LORE_FOLDER_PREFIX + uuidv4();
              holder.lore.push(
                normalizeLoreEntry({
                  mode: "folder",
                  key: folderKey,
                  comment: proposal.folderName.trim(),
                  content: "",
                }),
              );
            } else {
              throw new Error("error" in resolved ? resolved.error : "대상 폴더를 찾을 수 없습니다.");
            }
          }
          const indices = Array.isArray(proposal.loreIndices) ? (proposal.loreIndices as number[]) : [];
          let moved = 0;
          for (const idx of indices) {
            if (Number.isInteger(idx) && holder.lore[idx] && holder.lore[idx].mode !== "folder") {
              holder.lore[idx].folder = folderKey || undefined;
              moved++;
            }
          }
          return `${scope.label} 로어북 ${moved}개를 정리했습니다.`;
        }

        const idx = Number(proposal.loreIndex ?? target.loreIndex);
        if (!Number.isInteger(idx) || idx < 0 || idx >= holder.lore.length) {
          throw new Error(`로어북 #${idx + 1}을 찾을 수 없습니다.`);
        }

        if (action === "delete_lorebook") {
          const removed = holder.lore.splice(idx, 1)[0];
          return `${scope.label} 로어북 "${removed.comment || `#${idx + 1}`}"을(를) 삭제했습니다.`;
        }

        const item = holder.lore[idx];
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          item.content = this.mustPatch(item.content || "", proposal.edits as TextEdit[]);
        } else if (typeof proposal.content === "string") {
          item.content = proposal.content;
        }
        if (typeof proposal.comment === "string") item.comment = proposal.comment;
        if (typeof proposal.key === "string") item.key = proposal.key;
        if (typeof proposal.secondkey === "string") item.secondkey = proposal.secondkey;
        if (proposal.insertorder !== undefined) item.insertorder = Number(proposal.insertorder);
        if (proposal.alwaysActive !== undefined) item.alwaysActive = Boolean(proposal.alwaysActive);
        if (proposal.selective !== undefined) item.selective = Boolean(proposal.selective);
        if (proposal.useRegex !== undefined) item.useRegex = Boolean(proposal.useRegex);
        return `${scope.label} 로어북 #${idx + 1} "${item.comment || item.key || "무제"}"을(를) 수정했습니다.`;
      },
    );

    return { ok: true, undoId, summary };
  }

  private async applyLuaAction(proposal: HelperProposal, target: HelperTarget, groupId?: string) {
    const scope = await this.resolveScope(proposal, target);
    const { result: summary, undoId } = await this.mutateScope(
      scope,
      proposal,
      target,
      `${scope.label} Lua 스크립트 수정`,
      groupId,
      (holder) => {
        const cur = extractLuaFromTriggers(holder.trigger);
        const nextCode =
          Array.isArray(proposal.edits) && proposal.edits.length > 0
            ? this.mustPatch(cur.code, proposal.edits as TextEdit[])
            : String(proposal.code ?? proposal.content ?? "");
        holder.trigger = buildLuaTriggers(nextCode);
        return `${scope.label}의 Lua 트리거 스크립트를 저장했습니다.`;
      },
    );
    return { ok: true, undoId, summary };
  }

  private async applyRegexAction(proposal: HelperProposal, target: HelperTarget, groupId?: string) {
    const scope = await this.resolveScope(proposal, target);
    const { result: summary, undoId } = await this.mutateScope(
      scope,
      proposal,
      target,
      `${scope.label} 정규식 변경`,
      groupId,
      (holder) => {
        const idx = proposal.regexIndex !== undefined ? Number(proposal.regexIndex) : null;
        if (proposal.action === "delete_regex") {
          if (idx === null || !Number.isInteger(idx) || idx < 0 || idx >= holder.regex.length) {
            throw new Error(`삭제할 정규식 #${(idx ?? 0) + 1}을 찾을 수 없습니다.`);
          }
          const removed = holder.regex.splice(idx, 1)[0];
          return `${scope.label} 정규식 "${removed.comment || `#${idx + 1}`}"을(를) 삭제했습니다.`;
        }
        const existing = idx !== null && holder.regex[idx] ? holder.regex[idx] : null;
        const next = normalizeRegexEntry({ ...(existing || {}), ...(proposal as Partial<customscript>) });
        const check = validateRegexPattern(next.in, next.flag || "g");
        if (!check.ok) throw new Error(`정규식 문법 오류: ${check.error}`);
        if (existing && idx !== null) {
          holder.regex[idx] = next;
          return `${scope.label} 정규식 #${idx + 1} "${next.comment || next.type}"을(를) 수정했습니다.`;
        }
        holder.regex.push(next);
        return `${scope.label}에 새 정규식 "${next.comment || next.type}"을(를) 추가했습니다.`;
      },
    );
    return { ok: true, undoId, summary };
  }

  private async applyPersonaAction(proposal: HelperProposal, target: HelperTarget, groupId?: string) {
    const sql = await getSqlStorage();
    const personas = await listHelperPersonas();
    const prevActiveId = personas.activeId;
    const action = proposal.action;

    if (action === "create_persona") {
      const name = String(proposal.name || "새 페르소나");
      const created = await sql.persona.create(name);
      await sql.persona.update(created.id, {
        name,
        personaPrompt: String(proposal.personaPrompt || ""),
        note: String(proposal.note || ""),
        icon: "",
        largePortrait: false,
      });
      if (proposal.select) await sql.persona.active.set(created.id);
      const undoId = this.pushUndo({
        groupId,
        label: `새 페르소나 생성 (${name})`,
        restore: async () => {
          await sql.persona.delete(created.id);
          if (prevActiveId) await sql.persona.active.set(prevActiveId);
        },
      });
      return { ok: true, undoId, summary: `새 페르소나 "${name}"을(를) 생성했습니다.` };
    }

    const idx = Number(proposal.personaIndex ?? target.personaIndex ?? personas.activeIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= personas.list.length) {
      throw new Error(`페르소나 #${idx + 1}을 찾을 수 없습니다.`);
    }
    const targetPersona = personas.list[idx];

    if (action === "delete_persona") {
      if (personas.list.length <= 1) throw new Error("마지막 남은 페르소나는 삭제할 수 없습니다.");
      const prevFull = await sql.persona.read(targetPersona.id);
      const name = prevFull.name || `#${idx + 1}`;
      await sql.persona.delete(targetPersona.id);
      const undoId = this.pushUndo({
        groupId,
        label: `페르소나 삭제 (${name})`,
        restore: async () => {
          const restored = await sql.persona.create(prevFull.name);
          await sql.persona.update(restored.id, {
            name: prevFull.name,
            personaPrompt: prevFull.personaPrompt,
            note: prevFull.note,
            icon: prevFull.icon,
            largePortrait: prevFull.largePortrait,
          });
          if (prevActiveId === targetPersona.id) {
            await sql.persona.active.set(restored.id);
          } else if (prevActiveId) {
            await sql.persona.active.set(prevActiveId);
          }
        },
      });
      return { ok: true, undoId, summary: `페르소나 "${name}"을(를) 삭제했습니다.` };
    }

    const prevName = targetPersona.name;
    const prevPrompt = targetPersona.personaPrompt;
    const prevNote = targetPersona.note;
    const nextName = typeof proposal.name === "string" ? proposal.name : prevName;
    const nextPrompt = typeof proposal.personaPrompt === "string" ? proposal.personaPrompt : prevPrompt;
    const nextNote = typeof proposal.note === "string" ? proposal.note : prevNote;
    await sql.persona.update(targetPersona.id, {
      name: nextName,
      personaPrompt: nextPrompt,
      note: nextNote,
    });
    const undoId = this.pushUndo({
      groupId,
      label: `페르소나 수정 (${nextName})`,
      restore: async () => {
        await sql.persona.update(targetPersona.id, {
          name: prevName,
          personaPrompt: prevPrompt,
          note: prevNote,
        });
      },
    });
    return { ok: true, undoId, summary: `페르소나 "${nextName}"을(를) 수정했습니다.` };
  }

  private findChatFolder(
    folders: ChatFolder[],
    ref: Record<string, unknown>,
  ): { folder: ChatFolder; index: number } | null {
    if (typeof ref.folderId === "string" && ref.folderId.trim()) {
      const idx = folders.findIndex((f) => f.id === ref.folderId);
      if (idx !== -1) return { folder: folders[idx], index: idx };
    }
    if (ref.folderIndex !== undefined && Number.isInteger(Number(ref.folderIndex))) {
      const idx = Number(ref.folderIndex);
      if (idx >= 0 && idx < folders.length) return { folder: folders[idx], index: idx };
    }
    const targetName = String(ref.oldName ?? ref.folderName ?? "").trim().toLowerCase();
    if (targetName) {
      const idx = folders.findIndex((f) => String(f.name ?? "").trim().toLowerCase() === targetName);
      if (idx !== -1) return { folder: folders[idx], index: idx };
    }
    return null;
  }

  private findCharacterFolder(
    order: (string | folder)[],
    ref: Record<string, unknown>,
  ): { folder: folder; orderIndex: number } | null {
    const folderEntries: Array<{ folder: folder; orderIndex: number }> = [];
    order.forEach((entry, idx) => {
      if (entry && typeof entry === "object" && "id" in entry) {
        folderEntries.push({ folder: entry as folder, orderIndex: idx });
      }
    });
    if (typeof ref.folderId === "string" && ref.folderId.trim()) {
      const found = folderEntries.find((x) => x.folder.id === ref.folderId);
      if (found) return found;
    }
    if (ref.folderIndex !== undefined && Number.isInteger(Number(ref.folderIndex))) {
      const idx = Number(ref.folderIndex);
      if (idx >= 0 && idx < folderEntries.length) return folderEntries[idx];
    }
    const targetName = String(ref.oldName ?? ref.folderName ?? "").trim().toLowerCase();
    if (targetName) {
      const found = folderEntries.find((x) => String(x.folder.name ?? "").trim().toLowerCase() === targetName);
      if (found) return found;
    }
    return null;
  }

  private async applyChatFolderAction(proposal: HelperProposal, groupId?: string) {
    const active = await this.getCurrentChar();
    if (!active) throw new Error("선택된 캐릭터가 없습니다.");
    const sql = await getSqlStorage();
    const [folders, chats] = await Promise.all([
      sql.chat.folder.list(active.chaId),
      sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
    ]);

    const op = String(proposal.operation ?? "");
    const chatIndices = Array.isArray(proposal.chatIndices)
      ? (proposal.chatIndices as number[]).filter((i) => Number.isInteger(i) && i >= 0 && i < chats.length)
      : [];
    const prevFolderByChat = new Map<string, string | null>();
    for (const ch of chats) {
      prevFolderByChat.set(ch.id, ch.folderId ?? null);
    }

    let summary = "";
    let undoRestore: () => Promise<void> = async () => {};

    if (op === "create_folder") {
      const name = String(proposal.name || proposal.folderName || `폴더 ${folders.length + 1}`).trim();
      const created = await sql.chat.folder.create(active.chaId, name);
      if (typeof proposal.color === "string" || typeof proposal.folded === "boolean") {
        await sql.chat.folder.update(active.chaId, created.id, {
          color: typeof proposal.color === "string" ? proposal.color : created.color,
          folded: typeof proposal.folded === "boolean" ? proposal.folded : created.folded,
        });
      }
      for (const idx of chatIndices) {
        await sql.chat.update(chats[idx].id, { folderId: created.id });
      }
      summary = `채팅 폴더 "${name}"을(를) 생성했습니다${chatIndices.length > 0 ? ` (채팅 ${chatIndices.length}개 이동)` : ""}.`;
      undoRestore = async () => {
        for (const idx of chatIndices) {
          const cid = chats[idx].id;
          await sql.chat.update(cid, { folderId: prevFolderByChat.get(cid) ?? null });
        }
        await sql.chat.folder.delete(active.chaId, created.id);
      };
    } else if (op === "rename_folder") {
      const matched = this.findChatFolder(folders, proposal);
      if (!matched) throw new Error("이름을 변경할 채팅 폴더를 찾을 수 없습니다.");
      const prevFolder = clone(matched.folder);
      const nextName = String(proposal.name || proposal.newName || matched.folder.name || "").trim();
      const nextPatch: Partial<ChatFolder> = {
        name: nextName || prevFolder.name,
        color: typeof proposal.color === "string" ? proposal.color : prevFolder.color,
        folded: typeof proposal.folded === "boolean" ? proposal.folded : prevFolder.folded,
      };
      await sql.chat.folder.update(active.chaId, prevFolder.id, nextPatch);
      summary = `채팅 폴더를 "${nextPatch.name}"(으)로 수정했습니다.`;
      undoRestore = async () => {
        await sql.chat.folder.update(active.chaId, prevFolder.id, {
          name: prevFolder.name,
          color: prevFolder.color,
          folded: prevFolder.folded,
        });
      };
    } else if (op === "delete_folder") {
      const matched = this.findChatFolder(folders, proposal);
      if (!matched) throw new Error("삭제할 채팅 폴더를 찾을 수 없습니다.");
      const removed = clone(matched.folder);
      const affectedChatIds = chats.filter((c) => c.folderId === removed.id).map((c) => c.id);
      await sql.chat.folder.delete(active.chaId, removed.id);
      summary = `채팅 폴더 "${removed.name || "무제"}"을(를) 삭제했습니다 (포함된 채팅은 최상위로 이동).`;
      undoRestore = async () => {
        const recreated = await sql.chat.folder.create(active.chaId, removed.name || "복구된 폴더");
        await sql.chat.folder.update(active.chaId, recreated.id, {
          color: removed.color,
          folded: removed.folded,
        });
        for (const cid of affectedChatIds) {
          await sql.chat.update(cid, { folderId: recreated.id });
        }
      };
    } else if (op === "move_chats") {
      let targetFolderId: string | null = null;
      let createdFolderId: string | null = null;
      const wantsRoot =
        proposal.folderId === null ||
        proposal.folderId === "" ||
        proposal.folderName === "" ||
        proposal.folderName === "root";
      if (!wantsRoot && (proposal.folderId || proposal.folderIndex !== undefined || proposal.folderName || proposal.name)) {
        const matched = this.findChatFolder(folders, {
          folderId: proposal.folderId,
          folderIndex: proposal.folderIndex,
          folderName: proposal.folderName ?? proposal.name,
        });
        if (matched) {
          targetFolderId = matched.folder.id;
        } else if (proposal.createFolder !== false && String(proposal.folderName ?? proposal.name ?? "").trim()) {
          const fname = String(proposal.folderName ?? proposal.name).trim();
          const created = await sql.chat.folder.create(active.chaId, fname);
          if (typeof proposal.color === "string") {
            await sql.chat.folder.update(active.chaId, created.id, { color: proposal.color });
          }
          createdFolderId = created.id;
          targetFolderId = created.id;
        } else {
          throw new Error("이동할 대상 채팅 폴더를 찾을 수 없습니다.");
        }
      }
      for (const idx of chatIndices) {
        await sql.chat.update(chats[idx].id, { folderId: targetFolderId });
      }
      summary = targetFolderId
        ? `채팅 ${chatIndices.length}개를 폴더로 이동했습니다.`
        : `채팅 ${chatIndices.length}개를 최상위로 이동했습니다.`;
      undoRestore = async () => {
        for (const idx of chatIndices) {
          const cid = chats[idx].id;
          await sql.chat.update(cid, { folderId: prevFolderByChat.get(cid) ?? null });
        }
        if (createdFolderId) {
          await sql.chat.folder.delete(active.chaId, createdFolderId);
        }
      };
    } else {
      throw new Error(`지원하지 않는 채팅 폴더 작업입니다: ${op}`);
    }

    const undoId = this.pushUndo({
      groupId,
      label: `${active.data.name} 채팅 폴더 정리`,
      restore: undoRestore,
    });
    return { ok: true, undoId, summary };
  }

  private async applyCharacterFolderAction(proposal: HelperProposal, groupId?: string) {
    const sql = await getSqlStorage();
    const [rawOrder, chars] = await Promise.all([
      sql.setting.get("characterOrder"),
      listHelperCharacters(500),
    ]);
    const prevOrder = clone(Array.isArray(rawOrder) ? rawOrder : []);
    const nextOrder: Array<string | folder> = clone(prevOrder);
    const op = String(proposal.operation ?? "");

    const charIds: string[] = [];
    if (Array.isArray(proposal.charIndices)) {
      for (const idx of proposal.charIndices as number[]) {
        const c = chars[idx];
        if (c?.chaId && !charIds.includes(c.chaId)) charIds.push(c.chaId);
      }
    }
    if (Array.isArray(proposal.charIds)) {
      for (const cid of proposal.charIds as string[]) {
        if (typeof cid === "string" && cid && !charIds.includes(cid)) charIds.push(cid);
      }
    }

    const detachCharIds = (ids: string[]) => {
      const idSet = new Set(ids);
      for (let i = nextOrder.length - 1; i >= 0; i--) {
        const entry = nextOrder[i];
        if (typeof entry === "string") {
          if (idSet.has(entry)) nextOrder.splice(i, 1);
        } else if (entry && Array.isArray(entry.data)) {
          entry.data = entry.data.filter((cid) => !idSet.has(cid));
        }
      }
    };

    let summary = "";
    if (op === "create_folder") {
      const name = String(proposal.name || proposal.folderName || "새 캐릭터 폴더").trim();
      if (charIds.length > 0) detachCharIds(charIds);
      const newFolder: folder = {
        id: uuidv4(),
        name,
        color: typeof proposal.color === "string" ? proposal.color : "",
        data: [...charIds],
      };
      nextOrder.unshift(newFolder);
      summary = `캐릭터 폴더 "${name}"을(를) 생성했습니다${charIds.length > 0 ? ` (캐릭터 ${charIds.length}명 이동)` : ""}.`;
    } else if (op === "rename_folder") {
      const matched = this.findCharacterFolder(nextOrder, proposal);
      if (!matched) throw new Error("수정할 캐릭터 폴더를 찾을 수 없습니다.");
      const nextName = String(proposal.name || proposal.newName || matched.folder.name || "").trim();
      if (nextName) matched.folder.name = nextName;
      if (typeof proposal.color === "string") matched.folder.color = proposal.color;
      summary = `캐릭터 폴더를 "${matched.folder.name}"(으)로 수정했습니다.`;
    } else if (op === "delete_folder") {
      const matched = this.findCharacterFolder(nextOrder, proposal);
      if (!matched) throw new Error("삭제할 캐릭터 폴더를 찾을 수 없습니다.");
      const removed = matched.folder;
      nextOrder.splice(matched.orderIndex, 1);
      const members = Array.isArray(removed.data) ? removed.data : [];
      nextOrder.splice(matched.orderIndex, 0, ...members);
      summary = `캐릭터 폴더 "${removed.name || "무제"}"을(를) 삭제했습니다 (캐릭터 ${members.length}명은 최상위로 이동).`;
    } else if (op === "move_characters") {
      if (charIds.length === 0) throw new Error("이동할 캐릭터(charIndices)가 지정되지 않았습니다.");
      const wantsRoot =
        proposal.folderId === null ||
        proposal.folderId === "" ||
        proposal.folderName === "" ||
        proposal.folderName === "root";
      if (wantsRoot) {
        detachCharIds(charIds);
        nextOrder.push(...charIds);
        summary = `캐릭터 ${charIds.length}명을 최상위로 이동했습니다.`;
      } else {
        let matched = this.findCharacterFolder(nextOrder, {
          folderId: proposal.folderId,
          folderIndex: proposal.folderIndex,
          folderName: proposal.folderName ?? proposal.name,
        });
        if (!matched && proposal.createFolder !== false && String(proposal.folderName ?? proposal.name ?? "").trim()) {
          const created: folder = {
            id: uuidv4(),
            name: String(proposal.folderName ?? proposal.name).trim(),
            color: typeof proposal.color === "string" ? proposal.color : "",
            data: [],
          };
          nextOrder.unshift(created);
          matched = { folder: created, orderIndex: 0 };
        }
        if (!matched) throw new Error("대상 캐릭터 폴더를 찾을 수 없습니다.");
        detachCharIds(charIds);
        matched.folder.data = [...(matched.folder.data ?? []), ...charIds];
        summary = `캐릭터 ${charIds.length}명을 "${matched.folder.name}" 폴더로 이동했습니다.`;
      }
    } else {
      throw new Error(`지원하지 않는 캐릭터 폴더 작업입니다: ${op}`);
    }

    await sql.setting.set("characterOrder", nextOrder);
    const undoId = this.pushUndo({
      groupId,
      label: "캐릭터 폴더 정리",
      restore: async () => {
        await sql.setting.set("characterOrder", prevOrder);
      },
    });
    return { ok: true, undoId, summary };
  }

  private async applyChatTransferAction(proposal: HelperProposal, groupId?: string) {
    const active = await this.getCurrentChar();
    if (!active) throw new Error("선택된 캐릭터가 없습니다.");
    const sql = await getSqlStorage();
    const [chats, chatFolders] = await Promise.all([
      sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
      sql.chat.folder.list(active.chaId),
    ]);
    const items = new Set(Array.isArray(proposal.items) ? proposal.items.map((x) => String(x)) : ["variables", "authorNote"]);

    const buildTransferPatch = (src: HelperChatData, dst?: HelperChatData): ChatUpdate => {
      const patch: ChatUpdate = {};
      if (items.has("variables") && src.scriptstate) {
        patch.scriptstate = { ...(dst?.scriptstate ?? {}), ...clone(src.scriptstate) };
      }
      if (items.has("authorNote") && src.note) {
        patch.note = src.note;
      }
      if (items.has("localLore") && src.localLore?.length) {
        patch.localLore = [...(dst?.localLore ?? []), ...clone(src.localLore)];
      }
      if (items.has("persona") && src.bindedPersona) {
        patch.bindedPersona = src.bindedPersona;
      }
      if (items.has("modules") && src.modules?.length) {
        patch.modules = [...new Set([...(dst?.modules ?? []), ...src.modules])];
      }
      if (items.has("greeting") && typeof src.fmIndex === "number" && Number.isInteger(src.fmIndex)) {
        patch.fmIndex = src.fmIndex;
      }
      return patch;
    };

    if (proposal.action === "create_chat") {
      let folderId: string | undefined;
      let createdFolderId: string | null = null;
      if (proposal.folderId || proposal.folderIndex !== undefined || proposal.folderName) {
        const matched = this.findChatFolder(chatFolders, {
          folderId: proposal.folderId,
          folderIndex: proposal.folderIndex,
          folderName: proposal.folderName,
        });
        if (matched) {
          folderId = matched.folder.id;
        } else if (typeof proposal.folderName === "string" && proposal.folderName.trim()) {
          const created = await sql.chat.folder.create(active.chaId, proposal.folderName.trim());
          createdFolderId = created.id;
          folderId = created.id;
        }
      }

      const prevActiveChatId = activeSelection.chatId;
      const newChatName = String(proposal.name || `New Chat ${chats.length + 1}`);
      const createdChat = await sql.chat.create(active.chaId, newChatName, 0);
      let patch: ChatUpdate = { fmIndex: -1, folderId: folderId ?? null };
      const srcIdx = proposal.importFromChatIndex !== undefined ? Number(proposal.importFromChatIndex) : null;
      if (srcIdx !== null) {
        const srcLoaded = await loadHelperChatByIndex(active.chaId, srcIdx);
        if (srcLoaded) {
          patch = { ...patch, ...buildTransferPatch(srcLoaded.chat) };
        }
      }
      await sql.chat.update(createdChat.id, patch);
      selectChat(createdChat.id);
      const undoId = this.pushUndo({
        groupId,
        label: `새 채팅 생성 (${newChatName})`,
        restore: async () => {
          await sql.chat.delete(createdChat.id);
          if (createdFolderId) {
            await sql.chat.folder.delete(active.chaId, createdFolderId);
          }
          selectChat(prevActiveChatId);
        },
      });
      return { ok: true, undoId, summary: `새 채팅 "${newChatName}"을(를) 생성하고 즉시 저장했습니다.` };
    }

    const srcIdx = Number(proposal.sourceChatIndex);
    const [srcLoaded, curChat] = await Promise.all([
      loadHelperChatByIndex(active.chaId, srcIdx),
      this.getCurrentChat(),
    ]);
    if (!srcLoaded || !curChat) throw new Error("원본 또는 대상 채팅을 찾을 수 없습니다.");
    const prevPatch: ChatUpdate = {
      scriptstate: clone(curChat.chat.scriptstate),
      note: curChat.chat.note,
      localLore: clone(curChat.chat.localLore),
      bindedPersona: curChat.chat.bindedPersona,
      modules: clone(curChat.chat.modules),
      fmIndex: curChat.chat.fmIndex,
    };
    const nextPatch = buildTransferPatch(srcLoaded.chat, curChat.chat);
    await this.commitChat(curChat.chatId, nextPatch);
    const undoId = this.pushUndo({
      groupId,
      label: `채팅 이사 (#${srcIdx + 1} → 현재 채팅)`,
      restore: async () => {
        await this.commitChat(curChat.chatId, prevPatch);
      },
    });
    return { ok: true, undoId, summary: `#${srcIdx + 1} 채팅에서 항목을 현재 채팅으로 가져오고 즉시 저장했습니다.` };
  }

  async recoverOrphanedLorebooks(target: HelperTarget): Promise<{ ok: boolean; count: number; summary: string }> {
    const scope = await this.resolveScope({ action: "repair_workspace" }, target);
    const { result: count } = await this.mutateScope(
      scope,
      { action: "repair_workspace" },
      target,
      `${scope.label} 숨겨진 로어북 복구`,
      undefined,
      (holder) => {
        const orphans = findOrphanedLorebooks(holder.lore);
        for (const idx of orphans) {
          delete holder.lore[idx].folder;
        }
        return orphans.length;
      },
    );
    return { ok: true, count, summary: `${scope.label}에서 숨겨진 로어북 ${count}개를 최상위로 복구했습니다.` };
  }

  async auditWorkspace(): Promise<AuditResult> {
    const findings: AuditFinding[] = [];
    const active = await this.getCurrentChar();

    if (active && active.kind === "character") {
      const c = active.data;
      const lore = c.globalLore ?? [];
      const orphans = findOrphanedLorebooks(lore);
      if (orphans.length > 0) {
        findings.push({
          severity: "error",
          location: `${c.name} · 캐릭터 로어북`,
          message: `잘못된 폴더 연결로 화면에 숨겨진 로어북 ${orphans.length}개가 있습니다.`,
          code: "orphaned_lorebook",
        });
      }
      for (let i = 0; i < lore.length; i++) {
        const e = lore[i];
        if (e.mode === "folder" && e.key && !e.key.startsWith(LORE_FOLDER_PREFIX)) {
          findings.push({
            severity: "warn",
            location: `${c.name} · 로어북 폴더 #${i + 1}`,
            message: `폴더 키 형식이 비표준입니다 (${e.key}).`,
            code: "nonstandard_folder_key",
          });
        }
        if (e.mode !== "folder" && !e.alwaysActive && !String(e.key || "").trim()) {
          findings.push({
            severity: "warn",
            location: `${c.name} · 로어북 #${i + 1} (${e.comment || "무제"})`,
            message: "상시 활성이 꺼져 있는데 활성화 키워드가 비어 있어 절대 발동되지 않습니다.",
          });
        }
      }
      for (let i = 0; i < (c.customscript ?? []).length; i++) {
        const r = c.customscript[i];
        const v = validateRegexPattern(r.in, r.flag || "g");
        if (!v.ok) {
          findings.push({
            severity: "error",
            location: `${c.name} · 정규식 #${i + 1} (${r.comment || r.type})`,
            message: `정규식 문법 오류: ${v.error}`,
          });
        }
      }
    }

    const modules = await listHelperModules();
    for (let mIdx = 0; mIdx < modules.list.length; mIdx++) {
      const m = modules.list[mIdx];
      const orphans = findOrphanedLorebooks(m.lorebook);
      if (orphans.length > 0) {
        findings.push({
          severity: "error",
          location: `모듈 "${m.name}" · 로어북`,
          message: `잘못된 폴더 연결로 숨겨진 로어북 ${orphans.length}개가 있습니다.`,
          code: "orphaned_module_lorebook",
        });
      }
      const modRegex = m.regex ?? [];
      for (let i = 0; i < modRegex.length; i++) {
        const r = modRegex[i];
        const v = validateRegexPattern(r.in, r.flag || "g");
        if (!v.ok) {
          findings.push({
            severity: "error",
            location: `모듈 "${m.name}" · 정규식 #${i + 1}`,
            message: `정규식 문법 오류: ${v.error}`,
          });
        }
      }
    }

    const errorCount = findings.filter((f) => f.severity === "error").length;
    const warnCount = findings.filter((f) => f.severity === "warn").length;
    return {
      ok: true,
      healthy: findings.length === 0,
      errorCount,
      warnCount,
      findings,
    };
  }

  async repairWorkspace(groupId?: string): Promise<{ ok: boolean; undoId?: string; summary: string }> {
    let fixed = 0;
    const restorers: Array<() => Promise<void>> = [];
    const sql = await getSqlStorage();

    const active = await this.getCurrentChar();
    if (active && active.kind === "character") {
      const prevLore = clone(active.data.globalLore ?? []);
      const lore = clone(prevLore);
      let changed = false;
      for (const e of lore) {
        if (e.mode === "folder" && e.key && !e.key.startsWith(LORE_FOLDER_PREFIX)) {
          const oldKey = e.key;
          const newKey = canonicalizeFolderKey(oldKey);
          e.key = newKey;
          for (const child of lore) {
            if (child.folder === oldKey) child.folder = newKey;
          }
          changed = true;
          fixed++;
        }
      }
      for (const idx of findOrphanedLorebooks(lore)) {
        delete lore[idx].folder;
        changed = true;
        fixed++;
      }
      if (changed) {
        await this.commitCharacter(active, { globalLore: lore });
        restorers.push(async () => {
          await this.commitCharacter(active, { globalLore: prevLore });
        });
      }
    }

    const modules = await listHelperModules();
    for (const mod of modules.list) {
      const orphans = findOrphanedLorebooks(mod.lorebook);
      if (orphans.length > 0) {
        const prevLore = clone(mod.lorebook ?? []);
        const nextLore = clone(prevLore);
        for (const idx of orphans) {
          delete nextLore[idx].folder;
          fixed++;
        }
        await sql.module.update(mod.id, { lorebook: nextLore });
        restorers.push(async () => {
          await sql.module.update(mod.id, { lorebook: prevLore });
        });
      }
    }

    if (fixed === 0) {
      return { ok: true, summary: "자동 수리가 필요한 항목이 없습니다." };
    }
    const undoId = this.pushUndo({
      groupId,
      label: `워크스페이스 수리 (${fixed}건)`,
      restore: async () => {
        for (const fn of restorers) await fn();
      },
    });
    return { ok: true, undoId, summary: `워크스페이스 문제 ${fixed}건을 자동 수리했습니다.` };
  }

  getLatestFetchLog(): Record<string, unknown> | null {
    const logs = getFetchLogs();
    if (!Array.isArray(logs) || logs.length === 0) return null;
    const latest = logs[0] as unknown as Record<string, unknown>;
    const clip = (val: unknown, max = 3000) => {
      const s = typeof val === "string" ? val : JSON.stringify(val ?? "");
      return s.length > max ? { text: s.slice(0, max), truncated: true } : { text: s, truncated: false };
    };
    const body = clip(latest.body, 3000);
    const response = clip(latest.response, 3000);
    return {
      url: String(latest.url ?? ""),
      status: latest.status ?? (latest.success ? 200 : "error"),
      body: body.text,
      bodyTruncated: body.truncated,
      response: response.text,
      responseTruncated: response.truncated,
    };
  }
}
