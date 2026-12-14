/**
 * RisuHelper Native Integration — HaejeokRisuai Domain Store Adapter
 * Provides snapshot reading, dry-run proposal previews, transactional apply with Undo,
 * orphan lorebook recovery, and workspace auditing directly against native stores.
 *
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import { v4 as uuidv4 } from "uuid";
import { get } from "svelte/store";
import { safeStructuredClone } from "../polyfill";
import { characterStore, moduleStore, personaStore, settingsStore } from "../stores/domain";
import { selectedCharID } from "../stores.svelte";
import { getFetchLogs } from "../globalApi.svelte";
import { changeColorScheme, updateTextThemeAndCSS } from "../gui/colorscheme";
import type {
  character,
  Chat,
  customscript,
  groupChat,
  loreBook,
  RisuPersona,
  triggerscript,
} from "../storage/database/schema";
import type { RisuModule } from "../process/modules";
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

function getCharFieldValue(char: character | groupChat, fieldKey: string): string {
  if (fieldKey === "depthPrompt") {
    return String((char as character).depth_prompt?.prompt ?? "");
  }
  return String((char as unknown as Record<string, unknown>)[fieldKey] ?? "");
}

function setCharFieldValue(char: character | groupChat, fieldKey: string, value: string): void {
  if (fieldKey === "depthPrompt") {
    const c = char as character;
    c.depth_prompt = {
      depth: c.depth_prompt?.depth ?? 0,
      prompt: value,
    };
    return;
  }
  (char as unknown as Record<string, unknown>)[fieldKey] = value;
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
  const s = typeof val === "string" ? val : JSON.stringify(val);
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

  private getCurrentChar(): { char: character | groupChat; charIndex: number } | null {
    const charIndex = get(selectedCharID);
    if (charIndex < 0) return null;
    const char = characterStore.getCharacterByIndex(charIndex);
    if (!char) return null;
    return { char, charIndex };
  }

  private getCurrentChat(): { char: character | groupChat; charIndex: number; chat: Chat; chatIndex: number } | null {
    const active = this.getCurrentChar();
    if (!active) return null;
    const chatIndex = active.char.chatPage ?? 0;
    const chat = active.char.chats?.[chatIndex];
    if (!chat) return null;
    return { ...active, chat, chatIndex };
  }

  private buildActiveChatContext(char: character | groupChat, chat: Chat): ActiveChatContext {
    const messages = Array.isArray(chat.message) ? chat.message : [];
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

    const fmIdx = Number.isInteger(chat.fmIndex) ? chat.fmIndex : -1;
    let activeGreeting = "";
    if (char.type !== "group") {
      const c = char as character;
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
      chatName: chat.name || `채팅 #${(char.chatPage ?? 0) + 1}`,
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
    const active = this.getCurrentChar();
    if (active) {
      await characterStore.ensureCharacterDetails(active.char.chaId);
    }

    let orphanedLoreCount = 0;
    let orphanedLoreScopeLabel = "";
    let orphanedLoreTarget: HelperTarget | undefined;

    if (active && active.char.type !== "group") {
      const charOrphans = findOrphanedLorebooks((active.char as character).globalLore);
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
          label: active ? `${active.char.name} · 자유대화` : "자유대화",
          content: "",
          target,
          orphanedLoreCount,
          orphanedLoreScopeLabel,
          orphanedLoreTarget,
          charId: active?.char.chaId ?? null,
        };

      case "char_field": {
        if (!active) return { ok: false, reason: "선택된 캐릭터가 없습니다.", label: "캐릭터 필드", content: "", target };
        const fk = target.fieldKey || "desc";
        if (!ALLOWED_CHAR_FIELDS.includes(fk)) {
          return { ok: false, reason: `지원하지 않는 캐릭터 필드입니다: ${fk}`, label: fk, content: "", target };
        }
        return {
          ok: true,
          label: `${active.char.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          content: getCharFieldValue(active.char, fk),
          target: { ...target, fieldKey: fk },
          orphanedLoreCount,
          orphanedLoreScopeLabel,
          orphanedLoreTarget,
          charId: active.char.chaId,
        };
      }

      case "char_alt_greeting": {
        if (!active || active.char.type === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "추가 첫 메시지", content: "", target };
        }
        const idx = target.greetingIndex ?? 0;
        const list = (active.char as character).alternateGreetings ?? [];
        if (idx < 0 || idx >= list.length) {
          return { ok: false, reason: `추가 첫 메시지 #${idx + 1}을 찾을 수 없습니다.`, label: "추가 첫 메시지", content: "", target };
        }
        return {
          ok: true,
          label: `${active.char.name} · 추가 첫 메시지 #${idx + 1}`,
          content: String(list[idx] ?? ""),
          target: { ...target, greetingIndex: idx },
          charId: active.char.chaId,
        };
      }

      case "char_lorebook":
      case "chat_lorebook":
      case "module_lorebook": {
        const list = this.getLoreListForTarget(target);
        if (!list) return { ok: false, reason: "대상 로어북 목록을 찾을 수 없습니다.", label: "로어북", content: "", target };
        const orphans = findOrphanedLorebooks(list);
        const idx = target.loreIndex;
        if (typeof idx === "number" && list[idx]) {
          const entry = list[idx];
          const fk = target.fieldKey || "content";
          return {
            ok: true,
            label: `로어북 #${idx + 1} "${entry.comment || entry.key || "무제"}" (${fk})`,
            content: String((entry as unknown as Record<string, unknown>)[fk] ?? ""),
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
        if (!active || active.char.type === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "Lua 스크립트", content: "", target };
        }
        const lua = extractLuaFromTriggers((active.char as character).triggerscript);
        return {
          ok: true,
          label: `${active.char.name} · Lua 트리거`,
          content: lua.code,
          target,
          charId: active.char.chaId,
        };
      }

      case "module_lua": {
        const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : undefined;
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
        if (!active || active.char.type === "group") {
          return { ok: false, reason: "단일 캐릭터를 선택해야 합니다.", label: "정규식", content: "", target };
        }
        const list = (active.char as character).customscript ?? [];
        const idx = target.regexIndex ?? 0;
        const item = list[idx];
        return {
          ok: true,
          label: item ? `${active.char.name} · 정규식 #${idx + 1} (${item.comment || item.type})` : `${active.char.name} · 정규식`,
          content: item ? JSON.stringify(item, null, 2) : "",
          target,
          charId: active.char.chaId,
        };
      }

      case "module_regex": {
        const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : undefined;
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
        const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : undefined;
        if (!mod) return { ok: false, reason: "모듈을 선택해 주세요.", label: "모듈 필드", content: "", target };
        const fk = target.fieldKey || "backgroundEmbedding";
        return {
          ok: true,
          label: `모듈 "${mod.name}" · ${MODULE_FIELD_META[fk]?.label || fk}`,
          content: String((mod as unknown as Record<string, unknown>)[fk] ?? ""),
          target: { ...target, fieldKey: fk, moduleId: mod.id },
        };
      }

      case "persona": {
        const idx = target.personaIndex ?? personaStore.activeIndex ?? 0;
        const p = personaStore.list[idx];
        if (!p) return { ok: false, reason: "페르소나를 찾을 수 없습니다.", label: "페르소나", content: "", target };
        const fk = target.fieldKey || "personaPrompt";
        return {
          ok: true,
          label: `페르소나 "${p.name || `#${idx + 1}`}" · ${fk}`,
          content: String((p as unknown as Record<string, unknown>)[fk] ?? ""),
          target: { ...target, personaIndex: idx, fieldKey: fk },
        };
      }

      case "chat_note": {
        const cur = this.getCurrentChat();
        if (!cur) return { ok: false, reason: "열려 있는 채팅이 없습니다.", label: "작가의 노트", content: "", target };
        return {
          ok: true,
          label: `${cur.char.name} · 작가의 노트`,
          content: String(cur.chat.note ?? ""),
          target,
          charId: cur.char.chaId,
          chatId: cur.chat.id,
        };
      }

      case "chat_input": {
        const cur = this.getCurrentChat();
        if (!cur) return { ok: false, reason: "열려 있는 채팅이 없습니다.", label: "채팅 입력창", content: "", target };
        await characterStore.ensureChatMessages(cur.chat.id);
        return {
          ok: true,
          label: `채팅 입력창 · ${cur.char.name} (유저 대필)`,
          content: "",
          target,
          chatContext: this.buildActiveChatContext(cur.char, cur.chat),
          charId: cur.char.chaId,
          chatId: cur.chat.id,
        };
      }

      case "config": {
        const fk = target.fieldKey as AllowedConfigKey | undefined;
        if (fk && ALLOWED_CONFIG_KEYS.includes(fk)) {
          const val = (settingsStore.state as unknown as Record<string, unknown>)[fk];
          return {
            ok: true,
            label: `설정 · ${fk}`,
            content: typeof val === "string" ? val : JSON.stringify(val ?? "", null, 2),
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

  private getLoreListForTarget(target: HelperTarget): loreBook[] | null {
    if (target.targetKind === "chat_lorebook" || target.loreScope === "chat") {
      const cur = this.getCurrentChat();
      if (!cur) return null;
      return cur.chat.localLore ?? [];
    }
    if (target.targetKind === "module_lorebook" || target.loreScope === "module") {
      const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : undefined;
      if (!mod) return null;
      return mod.lorebook ?? [];
    }
    const active = this.getCurrentChar();
    if (!active || active.char.type === "group") return null;
    return (active.char as character).globalLore ?? [];
  }

  async buildExtraContext(
    _context: HelperContext,
    settings: HelperSettings,
    options: { referenceChatIndex?: number | null; attachedFetchLog?: Record<string, unknown> | null } = {},
  ): Promise<Record<string, unknown>> {
    const extra: Record<string, unknown> = {};
    const active = this.getCurrentChar();

    if (active) {
      await characterStore.ensureCharacterDetails(active.char.chaId);
      const c = active.char;
      if (settings.includeCharSummary) {
        extra.charSummary = {
          charIndex: active.charIndex,
          name: c.name,
          type: c.type || "character",
          descLength: c.type === "group" ? 0 : String((c as character).desc ?? "").length,
          firstMessageLength: String(c.firstMessage ?? "").length,
          altGreetingsCount: c.type === "group" ? 0 : ((c as character).alternateGreetings?.length ?? 0),
          loreCount: c.type === "group" ? 0 : ((c as character).globalLore?.length ?? 0),
          regexCount: c.type === "group" ? 0 : ((c as character).customscript?.length ?? 0),
          hasLua: c.type === "group" ? false : extractLuaFromTriggers((c as character).triggerscript).isLua,
          chatCount: c.chats?.length ?? 0,
        };
      }

      if (settings.includeLoreSummary && c.type !== "group") {
        const lore = (c as character).globalLore ?? [];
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
        const regex = (c as character).customscript ?? [];
        if (regex.length > 0) {
          extra.charRegexSummary = regex.slice(0, 60).map((r, i) => ({
            regexIndex: i,
            comment: r.comment,
            type: r.type,
            in: r.in.slice(0, 80),
          }));
        }
      }

      const chats = c.chats ?? [];
      if (chats.length > 0) {
        const curPage = c.chatPage ?? 0;
        extra.chatList = chats.slice(0, 40).map((ch, idx) => ({
          chatIndex: idx,
          name: ch.name || `채팅 #${idx + 1}`,
          current: idx === curPage,
          messageCount: ch.messageTotal ?? ch.message?.length ?? 0,
        }));

        const curChat = chats[curPage];
        if (curChat) {
          const st = curChat.scriptstate && typeof curChat.scriptstate === "object" ? curChat.scriptstate : {};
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
          const refChat = chats[options.referenceChatIndex];
          await characterStore.ensureChatMessages(refChat.id);
          extra.referenceChat = {
            index: options.referenceChatIndex,
            ...this.buildActiveChatContext(c, refChat),
          };
        }
      }
    }

    if (personaStore.list.length > 0) {
      extra.personasSummary = personaStore.list.slice(0, 30).map((p, i) => ({
        personaIndex: i,
        name: p.name,
        selected: i === personaStore.activeIndex,
        promptChars: String(p.personaPrompt ?? "").length,
      }));
    }

    if (moduleStore.list.length > 0) {
      const enabledSet = new Set(moduleStore.enabledModules);
      extra.modulesSummary = moduleStore.list.slice(0, 40).map((m, i) => ({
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
      const st = settingsStore.state as unknown as Record<string, unknown>;
      for (const k of ALLOWED_CONFIG_KEYS) {
        if (k === "customCSS" || k === "guiHTML") {
          cfg[k] = `(${String(st[k] ?? "").length}자)`;
        } else {
          cfg[k] = st[k];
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
        const active = this.getCurrentChar();
        if (!active) return { ok: false, error: "선택된 캐릭터가 없습니다." };
        const fk = String(proposal.field ?? "");
        if (!ALLOWED_CHAR_FIELDS.includes(fk)) return { ok: false, error: `허용되지 않는 필드: ${fk}` };
        const before = getCharFieldValue(active.char, fk);
        let after = before;
        if (Array.isArray(proposal.edits) && proposal.edits.length > 0) {
          const res = applyPatchEdits(before, proposal.edits as TextEdit[]);
          if (!res.ok) return { ok: false, error: res.error };
          after = res.result!;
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
          targetLabel: `${active.char.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          beforeText: before,
          afterText: after,
          diffLines: diff.lines,
          addedLines: diff.added,
          removedLines: diff.removed,
          noOp: before === after,
        };
      }

      if (action === "update_greeting" || action === "create_greeting" || action === "delete_greeting") {
        const active = this.getCurrentChar();
        if (!active || active.char.type === "group") return { ok: false, error: "단일 캐릭터를 선택해야 합니다." };
        const c = active.char as character;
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
          after = res.result!;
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
        const scope = this.resolveScope(proposal, target);
        const list = this.getLoreListByScope(scope, proposal, target);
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
        const scope = this.resolveScope(proposal, target);
        const triggers = this.getTriggersByScope(scope, proposal, target);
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
        const scope = this.resolveScope(proposal, target);
        const list = this.getRegexListByScope(scope, proposal, target);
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
        const list = personaStore.list;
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
        const idx = Number(proposal.personaIndex ?? target.personaIndex ?? personaStore.activeIndex);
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
        const st = settingsStore.state as unknown as Record<string, unknown>;
        const metaChanges: MetaChangeRow[] = [];
        for (const [k, v] of Object.entries(changes)) {
          if (!ALLOWED_CONFIG_KEYS.includes(k as AllowedConfigKey)) {
            return { ok: false, error: `허용되지 않는 설정 키입니다: ${k}` };
          }
          metaChanges.push({
            key: k,
            label: k,
            before: formatStateValue(st[k], 120),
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
        const cur = this.getCurrentChat();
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
          targetLabel: `${cur.char.name} · 채팅 변수 편집`,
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

      // General structured actions preview
      return {
        ok: true,
        destructive:
          (action === "manage_chat_messages" && proposal.operation === "delete") ||
          (action === "organize_chat_folders" && proposal.operation === "delete_folder"),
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
        const active = this.getCurrentChar();
        if (!active) throw new Error("선택된 캐릭터가 없습니다.");
        const fk = String(proposal.field ?? "");
        const prevChar = clone(active.char);
        const nextChar = clone(active.char);
        const before = getCharFieldValue(nextChar, fk);
        const after =
          Array.isArray(proposal.edits) && proposal.edits.length > 0
            ? this.mustPatch(before, proposal.edits as TextEdit[])
            : String(proposal.content ?? "");
        setCharFieldValue(nextChar, fk, after);
        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        const undoId = this.pushUndo({
          groupId,
          label: `${active.char.name} · ${CHAR_FIELD_META[fk]?.label || fk}`,
          restore: async () => {
            characterStore.setCharacterByIndex(active.charIndex, prevChar);
          },
        });
        return { ok: true, undoId, summary: `${active.char.name}의 ${CHAR_FIELD_META[fk]?.label || fk}을(를) 저장했습니다.` };
      }

      if (action === "update_greeting" || action === "create_greeting" || action === "delete_greeting") {
        const active = this.getCurrentChar();
        if (!active || active.char.type === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
        const prevChar = clone(active.char);
        const nextChar = clone(active.char) as character;
        if (!Array.isArray(nextChar.alternateGreetings)) nextChar.alternateGreetings = [];

        if (action === "create_greeting") {
          nextChar.alternateGreetings.push(String(proposal.content ?? ""));
        } else if (action === "delete_greeting") {
          const idx = Number(proposal.greetingIndex);
          nextChar.alternateGreetings.splice(idx, 1);
          for (const ch of nextChar.chats ?? []) {
            if (ch.fmIndex === idx) ch.fmIndex = -1;
            else if (typeof ch.fmIndex === "number" && ch.fmIndex > idx) ch.fmIndex -= 1;
          }
        } else {
          const idx = Number(proposal.greetingIndex ?? -1);
          const before = idx === -1 ? String(nextChar.firstMessage ?? "") : String(nextChar.alternateGreetings[idx] ?? "");
          const after =
            Array.isArray(proposal.edits) && proposal.edits.length > 0
              ? this.mustPatch(before, proposal.edits as TextEdit[])
              : String(proposal.content ?? "");
          if (idx === -1) nextChar.firstMessage = after;
          else nextChar.alternateGreetings[idx] = after;
        }
        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        const undoId = this.pushUndo({
          groupId,
          label: `${active.char.name} 첫 메시지 변경`,
          restore: async () => {
            characterStore.setCharacterByIndex(active.charIndex, prevChar);
          },
        });
        return { ok: true, undoId, summary: `${active.char.name}의 첫 메시지를 반영했습니다.` };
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
        const st = settingsStore.state as unknown as Record<string, unknown>;
        const prevValues: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(changes)) {
          if (!ALLOWED_CONFIG_KEYS.includes(k as AllowedConfigKey)) {
            throw new Error(`허용되지 않는 설정 키: ${k}`);
          }
          const expected = CONFIG_KEY_TYPES[k as AllowedConfigKey];
          if (expected === "number" && typeof v !== "number") throw new Error(`${k}는 숫자여야 합니다.`);
          if (expected === "boolean" && typeof v !== "boolean") throw new Error(`${k}는 불리언이어야 합니다.`);
          if (expected === "string" && typeof v !== "string") throw new Error(`${k}는 문자열이어야 합니다.`);
          prevValues[k] = clone(st[k]);
          st[k] = v;
        }
        if (typeof changes.colorSchemeName === "string") {
          changeColorScheme(changes.colorSchemeName);
        }
        if (changes.textTheme !== undefined || changes.customCSS !== undefined) {
          updateTextThemeAndCSS();
        }
        const undoId = this.pushUndo({
          groupId,
          label: action === "update_theme" ? "테마 변경" : "설정 변경",
          restore: async () => {
            for (const [k, v] of Object.entries(prevValues)) {
              st[k] = v;
            }
            if (typeof prevValues.colorSchemeName === "string") {
              changeColorScheme(prevValues.colorSchemeName);
            }
            if (prevValues.textTheme !== undefined || prevValues.customCSS !== undefined) {
              updateTextThemeAndCSS();
            }
          },
        });
        return { ok: true, undoId, summary: `설정(${Object.keys(changes).join(", ")})을 적용했습니다.` };
      }

      if (action === "update_chat_vars") {
        const cur = this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        const prevChat = clone(cur.chat);
        const nextChat = clone(cur.chat);
        const state: Record<string, string | number | boolean> = { ...(nextChat.scriptstate ?? {}) };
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
        nextChat.scriptstate = state;
        characterStore.setCurrentChat(nextChat);
        const undoId = this.pushUndo({
          groupId,
          label: "채팅 변수 편집",
          restore: async () => {
            characterStore.setCurrentChat(prevChat);
          },
        });
        return { ok: true, undoId, summary: "채팅 변수를 업데이트했습니다." };
      }

      if (action === "create_module") {
        const newMod: RisuModule = {
          id: uuidv4(),
          name: String(proposal.name || "새 모듈"),
          description: String(proposal.description || ""),
          namespace: String(proposal.namespace || ""),
          lorebook: Array.isArray(proposal.lorebook) ? (proposal.lorebook as Partial<loreBook>[]).map(normalizeLoreEntry) : [],
          regex: Array.isArray(proposal.regex) ? (proposal.regex as Partial<customscript>[]).map(normalizeRegexEntry) : [],
          trigger: typeof proposal.luaCode === "string" ? buildLuaTriggers(proposal.luaCode) : [],
          backgroundEmbedding: String(proposal.backgroundEmbedding || ""),
          customModuleToggle: String(proposal.customModuleToggle || ""),
        };
        await moduleStore.installModule(newMod);
        if (proposal.enableGlobally) {
          await moduleStore.toggleModule(newMod.id, true);
        }
        if (proposal.enableInCurrentChat) {
          const cur = this.getCurrentChat();
          if (cur) {
            const nextChat = clone(cur.chat);
            nextChat.modules = [...(nextChat.modules ?? []), newMod.id];
            characterStore.setCurrentChat(nextChat);
          }
        }
        const undoId = this.pushUndo({
          groupId,
          label: `새 모듈 생성 (${newMod.name})`,
          restore: async () => {
            await moduleStore.removeModule(newMod.id);
          },
        });
        return { ok: true, undoId, summary: `새 모듈 "${newMod.name}"을(를) 생성했습니다.` };
      }

      if (action === "create_character") {
        const newChar: character = {
          type: "character",
          chaId: uuidv4(),
          name: String(proposal.name || "새 캐릭터"),
          desc: String(proposal.desc || ""),
          firstMessage: String(proposal.firstMessage || ""),
          personality: String(proposal.personality || ""),
          scenario: String(proposal.scenario || ""),
          exampleMessage: String(proposal.exampleMessage || ""),
          systemPrompt: String(proposal.systemPrompt || ""),
          replaceGlobalNote: String(proposal.replaceGlobalNote || ""),
          additionalText: String(proposal.additionalText || ""),
          creatorNotes: String(proposal.creatorNotes || ""),
          customscript: [],
          triggerscript: [],
          globalLore: [],
          chats: [
            {
              id: uuidv4(),
              name: "New Chat 1",
              note: "",
              localLore: [],
              message: [],
            },
          ],
          chatPage: 0,
          viewScreen: "none",
          bias: [],
          emotionImages: [],
          sdData: [],
          utilityBot: false,
          alternateGreetings: [],
          tags: Array.isArray(proposal.tags) ? (proposal.tags as string[]) : [],
          loreSettings: {
            tokenBudget: 800,
            scanDepth: 2,
            recursiveScanning: false,
            fullWordMatching: false,
          },
          loreExt: {},
          additionalData: {
            tag: [],
            creator: "",
            character_version: "",
          },
          ttsMode: "",
          ttsSpeech: "",
          voicevoxConfig: {},
          supaMemory: false,
          additionalAssets: [],
          ttsReadOnlyQuoted: false,
          exampleMessageAlternate: [],
          virtualscript: "",
          lorePlus: false,
          inlayViewScreen: false,
          newGenData: { prompt: "", negative: "", instructions: "", emotionInstructions: "" },
          vits: {},
          ttsInject: false,
          depth_prompt: { depth: 0, prompt: "" },
          defaultVariables: String(proposal.defaultVariables || ""),
          backgroundHTML: String(proposal.backgroundHTML || ""),
          customModuleToggle: String(proposal.customModuleToggle || ""),
        } as unknown as character;

        const addedIndex = characterStore.add(newChar);
        const undoId = this.pushUndo({
          groupId,
          label: `새 캐릭터 생성 (${newChar.name})`,
          restore: async () => {
            const idx = characterStore.characters.findIndex((c) => c.chaId === newChar.chaId);
            if (idx !== -1) characterStore.remove(idx);
          },
        });
        return { ok: true, undoId, summary: `새 캐릭터 "${newChar.name}"(#${addedIndex + 1})을(를) 생성했습니다.` };
      }

      if (action === "update_char_settings") {
        const active = this.getCurrentChar();
        if (!active || active.char.type === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
        const prevChar = clone(active.char);
        const nextChar = clone(active.char) as character;
        if (proposal.loreSettings && typeof proposal.loreSettings === "object") {
          nextChar.loreSettings = { ...(nextChar.loreSettings || {}), ...(proposal.loreSettings as Record<string, unknown>) } as character["loreSettings"];
        }
        if (Array.isArray(proposal.bias)) nextChar.bias = proposal.bias as [string, number][];
        if (Array.isArray(proposal.tags)) nextChar.tags = proposal.tags as string[];
        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        const undoId = this.pushUndo({
          groupId,
          label: `${active.char.name} 고급 설정`,
          restore: async () => {
            characterStore.setCharacterByIndex(active.charIndex, prevChar);
          },
        });
        return { ok: true, undoId, summary: `${active.char.name}의 고급 설정을 반영했습니다.` };
      }

      if (action === "import_chat" || action === "create_chat") {
        return await this.applyChatTransferAction(proposal, groupId);
      }

      if (action === "manage_chat_messages") {
        const cur = this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        await characterStore.ensureChatMessages(cur.chat.id);
        const prevChat = clone(cur.chat);
        const nextChat = clone(cur.chat);
        const msgs = Array.isArray(nextChat.message) ? nextChat.message : [];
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
          });
        } else if (op === "delete") {
          if (idx < 0 || idx >= msgs.length) throw new Error(`메시지 #${idx + 1}을 찾을 수 없습니다.`);
          msgs.splice(idx, 1);
        } else {
          throw new Error(`지원하지 않는 operation: ${op}`);
        }
        nextChat.message = msgs;
        characterStore.setCurrentChat(nextChat);
        const undoId = this.pushUndo({
          groupId,
          label: `채팅 메시지 ${op}`,
          restore: async () => {
            characterStore.setCurrentChat(prevChat);
          },
        });
        return { ok: true, undoId, summary: `채팅 메시지(${op})를 반영했습니다.` };
      }

      if (action === "update_memory") {
        const cur = this.getCurrentChat();
        if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
        const prevChat = clone(cur.chat);
        const nextChat = clone(cur.chat);
        if (proposal.target === "hypaV3" && nextChat.hypaV3Data?.summaries) {
          const idx = Number(proposal.summaryIndex ?? 0);
          if (!nextChat.hypaV3Data.summaries[idx]) throw new Error(`HypaV3 요약 #${idx + 1}을 찾을 수 없습니다.`);
          nextChat.hypaV3Data.summaries[idx].text = String(proposal.content ?? "");
        } else {
          nextChat.supaMemoryData = String(proposal.content ?? "");
        }
        characterStore.setCurrentChat(nextChat);
        const undoId = this.pushUndo({
          groupId,
          label: "메모리 요약 편집",
          restore: async () => {
            characterStore.setCurrentChat(prevChat);
          },
        });
        return { ok: true, undoId, summary: "메모리 요약을 업데이트했습니다." };
      }

      if (action === "update_group_chat") {
        const active = this.getCurrentChar();
        if (!active || active.char.type !== "group") throw new Error("그룹챗을 선택해야 합니다.");
        const prevChar = clone(active.char);
        const nextChar = clone(active.char) as groupChat;
        if (typeof proposal.orderByOrder === "boolean") nextChar.orderByOrder = proposal.orderByOrder;
        if (typeof proposal.useCharacterLore === "boolean") nextChar.useCharacterLore = proposal.useCharacterLore;
        if (typeof proposal.autoMode === "boolean") nextChar.autoMode = proposal.autoMode;
        if (typeof proposal.name === "string") nextChar.name = proposal.name;
        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        const undoId = this.pushUndo({
          groupId,
          label: "그룹챗 설정 수정",
          restore: async () => {
            characterStore.setCharacterByIndex(active.charIndex, prevChar);
          },
        });
        return { ok: true, undoId, summary: "그룹챗 설정을 저장했습니다." };
      }

      if (action === "port_from_character") {
        const active = this.getCurrentChar();
        if (!active || active.char.type === "group") throw new Error("대상 단일 캐릭터를 선택해야 합니다.");
        const srcIdx = Number(proposal.sourceCharIndex);
        const srcChar = characterStore.getCharacterByIndex(srcIdx);
        if (!srcChar || srcChar.type === "group") throw new Error(`원본 캐릭터 #${srcIdx + 1}을 찾을 수 없습니다.`);
        await characterStore.ensureCharacterDetails(srcChar.chaId);
        const prevChar = clone(active.char);
        const nextChar = clone(active.char) as character;
        const items = Array.isArray(proposal.items) ? (proposal.items as string[]) : [];
        const copied: string[] = [];

        if (items.includes("lorebook") && srcChar.globalLore?.length) {
          nextChar.globalLore = [...(nextChar.globalLore ?? []), ...clone(srcChar.globalLore)];
          copied.push(`로어북 ${srcChar.globalLore.length}개`);
        }
        if (items.includes("regex") && srcChar.customscript?.length) {
          nextChar.customscript = [...(nextChar.customscript ?? []), ...clone(srcChar.customscript)];
          copied.push(`정규식 ${srcChar.customscript.length}개`);
        }
        if (items.includes("lua") && srcChar.triggerscript?.length) {
          nextChar.triggerscript = clone(srcChar.triggerscript);
          copied.push("Lua/트리거");
        }
        if (items.includes("backgroundHTML") && srcChar.backgroundHTML) {
          nextChar.backgroundHTML = srcChar.backgroundHTML;
          copied.push("백그라운드 HTML");
        }
        if (items.includes("defaultVariables") && srcChar.defaultVariables) {
          nextChar.defaultVariables = srcChar.defaultVariables;
          copied.push("기본 변수");
        }

        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        const undoId = this.pushUndo({
          groupId,
          label: `캐릭터 포팅 (${srcChar.name} → ${active.char.name})`,
          restore: async () => {
            characterStore.setCharacterByIndex(active.charIndex, prevChar);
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
      const cur = this.getCurrentChat();
      if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
      const prevChat = clone(cur.chat);
      const nextChat = clone(cur.chat);
      nextChat.note = after;
      characterStore.setCurrentChat(nextChat);
      const undoId = this.pushUndo({
        groupId,
        label: "작가의 노트 수정",
        restore: async () => {
          characterStore.setCurrentChat(prevChat);
        },
      });
      return { ok: true, undoId, summary: "작가의 노트를 저장했습니다." };
    }

    if (target.targetKind === "persona") {
      const idx = target.personaIndex ?? personaStore.activeIndex ?? 0;
      const fk = target.fieldKey || "personaPrompt";
      return this.applyProposal(
        { action: "update_persona", personaIndex: idx, [fk]: after },
        target,
        { groupId },
      );
    }

    if (target.targetKind === "module_field") {
      const modIdx = target.moduleIndex;
      const mod = typeof modIdx === "number" ? moduleStore.list[modIdx] : undefined;
      if (!mod) throw new Error("대상 모듈을 찾을 수 없습니다.");
      const fk = target.fieldKey || "backgroundEmbedding";
      if (!ALLOWED_MODULE_FIELDS.includes(fk)) throw new Error(`허용되지 않는 모듈 필드: ${fk}`);
      const prevMod = clone(mod);
      const nextMod = clone(mod);
      (nextMod as unknown as Record<string, unknown>)[fk] = after;
      await moduleStore.updateModule(mod.id, nextMod);
      const undoId = this.pushUndo({
        groupId,
        label: `모듈 "${mod.name}" · ${fk}`,
        restore: async () => {
          await moduleStore.updateModule(mod.id, prevMod);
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

  private resolveScope(proposal: HelperProposal, target: HelperTarget): { kind: "character" | "chat" | "module"; label: string } {
    const raw = String(proposal.scope ?? target.loreScope ?? "");
    if (raw === "chat" || target.targetKind === "chat_lorebook") return { kind: "chat", label: "현재 채팅" };
    if (
      raw === "module" ||
      target.targetKind === "module_lorebook" ||
      target.targetKind === "module_lua" ||
      target.targetKind === "module_regex"
    ) {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const mod = moduleStore.list[modIdx];
      return { kind: "module", label: `모듈 "${mod?.name || `#${modIdx + 1}`}"` };
    }
    const active = this.getCurrentChar();
    return { kind: "character", label: active?.char.name || "캐릭터" };
  }

  private getLoreListByScope(scope: { kind: "character" | "chat" | "module" }, proposal: HelperProposal, target: HelperTarget): loreBook[] | null {
    if (scope.kind === "chat") {
      return this.getCurrentChat()?.chat.localLore ?? null;
    }
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      return moduleStore.list[modIdx]?.lorebook ?? null;
    }
    const active = this.getCurrentChar();
    if (!active || active.char.type === "group") return null;
    return (active.char as character).globalLore ?? [];
  }

  private getRegexListByScope(scope: { kind: "character" | "chat" | "module" }, proposal: HelperProposal, target: HelperTarget): customscript[] | null {
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      return moduleStore.list[modIdx]?.regex ?? null;
    }
    const active = this.getCurrentChar();
    if (!active || active.char.type === "group") return null;
    return (active.char as character).customscript ?? [];
  }

  private getTriggersByScope(scope: { kind: "character" | "chat" | "module" }, proposal: HelperProposal, target: HelperTarget): triggerscript[] | null {
    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      return moduleStore.list[modIdx]?.trigger ?? null;
    }
    const active = this.getCurrentChar();
    if (!active || active.char.type === "group") return null;
    return (active.char as character).triggerscript ?? [];
  }

  private async mutateScope<T>(
    scope: { kind: "character" | "chat" | "module"; label: string },
    proposal: HelperProposal,
    target: HelperTarget,
    undoLabel: string,
    groupId: string | undefined,
    mutator: (holder: { lore: loreBook[]; regex: customscript[]; trigger: triggerscript[] }) => T,
  ): Promise<{ result: T; undoId: string }> {
    if (scope.kind === "chat") {
      const cur = this.getCurrentChat();
      if (!cur) throw new Error("열려 있는 채팅이 없습니다.");
      const prevChat = clone(cur.chat);
      const nextChat = clone(cur.chat);
      if (!Array.isArray(nextChat.localLore)) nextChat.localLore = [];
      const holder = { lore: nextChat.localLore, regex: [] as customscript[], trigger: [] as triggerscript[] };
      const result = mutator(holder);
      nextChat.localLore = holder.lore;
      characterStore.setCurrentChat(nextChat);
      const undoId = this.pushUndo({
        groupId,
        label: undoLabel,
        restore: async () => {
          characterStore.setCurrentChat(prevChat);
        },
      });
      return { result, undoId };
    }

    if (scope.kind === "module") {
      const modIdx = Number(proposal.moduleIndex ?? target.moduleIndex ?? 0);
      const mod = moduleStore.list[modIdx];
      if (!mod) throw new Error(`모듈 #${modIdx + 1}을 찾을 수 없습니다.`);
      const prevMod = clone(mod);
      const nextMod = clone(mod);
      if (!Array.isArray(nextMod.lorebook)) nextMod.lorebook = [];
      if (!Array.isArray(nextMod.regex)) nextMod.regex = [];
      if (!Array.isArray(nextMod.trigger)) nextMod.trigger = [];
      const holder = { lore: nextMod.lorebook, regex: nextMod.regex, trigger: nextMod.trigger };
      const result = mutator(holder);
      nextMod.lorebook = holder.lore;
      nextMod.regex = holder.regex;
      nextMod.trigger = holder.trigger;
      await moduleStore.updateModule(mod.id, nextMod);
      const undoId = this.pushUndo({
        groupId,
        label: undoLabel,
        restore: async () => {
          await moduleStore.updateModule(mod.id, prevMod);
        },
      });
      return { result, undoId };
    }

    const active = this.getCurrentChar();
    if (!active || active.char.type === "group") throw new Error("단일 캐릭터를 선택해야 합니다.");
    const prevChar = clone(active.char);
    const nextChar = clone(active.char) as character;
    if (!Array.isArray(nextChar.globalLore)) nextChar.globalLore = [];
    if (!Array.isArray(nextChar.customscript)) nextChar.customscript = [];
    if (!Array.isArray(nextChar.triggerscript)) nextChar.triggerscript = [];
    const holder = { lore: nextChar.globalLore, regex: nextChar.customscript, trigger: nextChar.triggerscript };
    const result = mutator(holder);
    nextChar.globalLore = holder.lore;
    nextChar.customscript = holder.regex;
    nextChar.triggerscript = holder.trigger;
    characterStore.setCharacterByIndex(active.charIndex, nextChar);
    const undoId = this.pushUndo({
      groupId,
      label: undoLabel,
      restore: async () => {
        characterStore.setCharacterByIndex(active.charIndex, prevChar);
      },
    });
    return { result, undoId };
  }

  private async applyLoreAction(proposal: HelperProposal, target: HelperTarget, groupId?: string) {
    const scope = this.resolveScope(proposal, target);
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
    const scope = this.resolveScope(proposal, target);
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
    const scope = this.resolveScope(proposal, target);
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
    const prevPersonas = clone(personaStore.list);
    const prevActive = personaStore.activeIndex;
    const action = proposal.action;

    if (action === "create_persona") {
      const next: RisuPersona = {
        id: uuidv4(),
        name: String(proposal.name || "새 페르소나"),
        personaPrompt: String(proposal.personaPrompt || ""),
        note: String(proposal.note || ""),
        icon: "",
        largePortrait: false,
      };
      const idx = personaStore.add(next);
      if (proposal.select) await personaStore.setActiveIndex(idx);
      const undoId = this.pushUndo({
        groupId,
        label: `새 페르소나 생성 (${next.name})`,
        restore: async () => {
          personaStore.replace(prevPersonas);
          await personaStore.setActiveIndex(prevActive);
        },
      });
      return { ok: true, undoId, summary: `새 페르소나 "${next.name}"을(를) 생성했습니다.` };
    }

    const idx = Number(proposal.personaIndex ?? target.personaIndex ?? personaStore.activeIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= personaStore.list.length) {
      throw new Error(`페르소나 #${idx + 1}을 찾을 수 없습니다.`);
    }

    if (action === "delete_persona") {
      if (personaStore.list.length <= 1) throw new Error("마지막 남은 페르소나는 삭제할 수 없습니다.");
      const name = personaStore.list[idx].name || `#${idx + 1}`;
      await personaStore.removePersona(idx);
      const undoId = this.pushUndo({
        groupId,
        label: `페르소나 삭제 (${name})`,
        restore: async () => {
          personaStore.replace(prevPersonas);
          await personaStore.setActiveIndex(prevActive);
        },
      });
      return { ok: true, undoId, summary: `페르소나 "${name}"을(를) 삭제했습니다.` };
    }

    const cur = clone(personaStore.list[idx]);
    if (typeof proposal.name === "string") cur.name = proposal.name;
    if (typeof proposal.personaPrompt === "string") cur.personaPrompt = proposal.personaPrompt;
    if (typeof proposal.note === "string") cur.note = proposal.note;
    await personaStore.savePersona(cur, idx);
    const undoId = this.pushUndo({
      groupId,
      label: `페르소나 수정 (${cur.name})`,
      restore: async () => {
        personaStore.replace(prevPersonas);
        await personaStore.setActiveIndex(prevActive);
      },
    });
    return { ok: true, undoId, summary: `페르소나 "${cur.name}"을(를) 수정했습니다.` };
  }

  private async applyChatTransferAction(proposal: HelperProposal, groupId?: string) {
    const active = this.getCurrentChar();
    if (!active) throw new Error("선택된 캐릭터가 없습니다.");
    const prevChar = clone(active.char);
    const nextChar = clone(active.char);
    const items = new Set(Array.isArray(proposal.items) ? (proposal.items as string[]) : ["variables", "authorNote"]);

    const copyItems = (src: Chat, dst: Chat) => {
      if (items.has("variables") && src.scriptstate) {
        dst.scriptstate = { ...(dst.scriptstate ?? {}), ...clone(src.scriptstate) };
      }
      if (items.has("authorNote") && src.note) {
        dst.note = src.note;
      }
      if (items.has("localLore") && src.localLore?.length) {
        dst.localLore = [...(dst.localLore ?? []), ...clone(src.localLore)];
      }
      if (items.has("persona") && src.bindedPersona) {
        dst.bindedPersona = src.bindedPersona;
      }
      if (items.has("modules") && src.modules?.length) {
        const set = new Set([...(dst.modules ?? []), ...src.modules]);
        dst.modules = [...set];
      }
      if (items.has("greeting") && Number.isInteger(src.fmIndex)) {
        dst.fmIndex = src.fmIndex;
      }
    };

    if (proposal.action === "create_chat") {
      const newChat: Chat = {
        id: uuidv4(),
        name: String(proposal.name || `New Chat ${(nextChar.chats?.length ?? 0) + 1}`),
        note: "",
        localLore: [],
        message: [],
        fmIndex: -1,
      };
      const srcIdx = proposal.importFromChatIndex !== undefined ? Number(proposal.importFromChatIndex) : null;
      if (srcIdx !== null && nextChar.chats?.[srcIdx]) {
        copyItems(nextChar.chats[srcIdx], newChat);
      }
      nextChar.chats = [newChat, ...(nextChar.chats ?? [])];
      nextChar.chatPage = 0;
      characterStore.setCharacterByIndex(active.charIndex, nextChar);
      const undoId = this.pushUndo({
        groupId,
        label: `새 채팅 생성 (${newChat.name})`,
        restore: async () => {
          characterStore.setCharacterByIndex(active.charIndex, prevChar);
        },
      });
      return { ok: true, undoId, summary: `새 채팅 "${newChat.name}"을(를) 생성했습니다.` };
    }

    const srcIdx = Number(proposal.sourceChatIndex);
    const srcChat = nextChar.chats?.[srcIdx];
    const dstChat = nextChar.chats?.[nextChar.chatPage ?? 0];
    if (!srcChat || !dstChat) throw new Error("원본 또는 대상 채팅을 찾을 수 없습니다.");
    copyItems(srcChat, dstChat);
    characterStore.setCharacterByIndex(active.charIndex, nextChar);
    const undoId = this.pushUndo({
      groupId,
      label: `채팅 이사 (#${srcIdx + 1} → 현재 채팅)`,
      restore: async () => {
        characterStore.setCharacterByIndex(active.charIndex, prevChar);
      },
    });
    return { ok: true, undoId, summary: `#${srcIdx + 1} 채팅에서 항목을 현재 채팅으로 가져왔습니다.` };
  }

  async recoverOrphanedLorebooks(target: HelperTarget): Promise<{ ok: boolean; count: number; summary: string }> {
    const scope = this.resolveScope({ action: "repair_workspace" }, target);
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
    const active = this.getCurrentChar();

    if (active) {
      await characterStore.ensureCharacterDetails(active.char.chaId);
      if (active.char.type !== "group") {
        const c = active.char as character;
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
    }

    for (let mIdx = 0; mIdx < moduleStore.list.length; mIdx++) {
      const m = moduleStore.list[mIdx];
      const orphans = findOrphanedLorebooks(m.lorebook);
      if (orphans.length > 0) {
        findings.push({
          severity: "error",
          location: `모듈 "${m.name}" · 로어북`,
          message: `잘못된 폴더 연결로 숨겨진 로어북 ${orphans.length}개가 있습니다.`,
          code: "orphaned_module_lorebook",
        });
      }
      for (let i = 0; i < (m.regex ?? []).length; i++) {
        const r = m.regex![i];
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

    const active = this.getCurrentChar();
    if (active && active.char.type !== "group") {
      const prevChar = clone(active.char);
      const nextChar = clone(active.char) as character;
      let changed = false;
      const lore = nextChar.globalLore ?? [];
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
        characterStore.setCharacterByIndex(active.charIndex, nextChar);
        restorers.push(async () => {
          characterStore.setCharacterByIndex(active.charIndex, prevChar);
        });
      }
    }

    for (const mod of moduleStore.list) {
      const orphans = findOrphanedLorebooks(mod.lorebook);
      if (orphans.length > 0) {
        const prevMod = clone(mod);
        const nextMod = clone(mod);
        for (const idx of orphans) {
          delete nextMod.lorebook![idx].folder;
          fixed++;
        }
        await moduleStore.updateModule(mod.id, nextMod);
        restorers.push(async () => {
          await moduleStore.updateModule(mod.id, prevMod);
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
