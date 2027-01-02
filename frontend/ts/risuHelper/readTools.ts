/**
 * RisuHelper Native Integration — Read-Only Agent Tools
 * Executed safely during the bounded 3-call agent loop.
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import type { SettingFields } from "@risuai/protocol/domain/setting.ts";
import { activeSelection } from "../storage/sql/activeSelection.svelte";
import { loadChatMessages } from "../storage/sql/messagePersistence";
import { getSqlStorage } from "../storage/sql/sqlStorageFactory";
import { KNOWLEDGE_SECTIONS } from "./knowledge";
import { extractLuaFromTriggers, type NativeHelperAdapter } from "./nativeAdapter";
import {
  listHelperCharacters,
  listHelperModules,
  listHelperPersonas,
  loadActiveHelperCharacter,
  loadActiveHelperChat,
  loadHelperChatByIndex,
} from "./sqlHelpers";
import { ALLOWED_CONFIG_KEYS, type HelperToolCall } from "./types";
import { validateRegexPattern } from "./textEdits";

export const MAX_TOOLS_PER_CALL = 6;
const MAX_TOOL_RESULT_CHARS = 8000;
const MAX_BATCH_RESULT_CHARS = 18000;
export const DEFAULT_CHAT_MESSAGES_PREVIEW_CHARS = 400;
export const MIN_CHAT_MESSAGES_PREVIEW_CHARS = 80;
export const MAX_CHAT_MESSAGES_PREVIEW_CHARS = 800;
export const DEFAULT_CHAT_MESSAGES_LIMIT = 30;
export const MAX_CHAT_MESSAGES_LIMIT = 100;

interface SimpleChatMessage {
  role: string;
  data: unknown;
}

export interface SingleChatMessageReadResult {
  ok: boolean;
  error?: string;
  total?: number;
  index?: number;
  role?: string;
  length?: number;
  truncated?: boolean;
  data?: string;
}

export interface ChatMessagePreviewItem {
  index: number;
  role: string;
  length: number;
  truncated: boolean;
  data: string;
}

export interface ChatMessageListReadResult {
  ok: boolean;
  total: number;
  startIndex: number;
  endIndex: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  previewChars: number;
  messages: ChatMessagePreviewItem[];
}

/**
 * Formats a single chat message read result without truncating the message body.
 * 단일 채팅 메시지를 길이 제한 없이 끝까지 읽어 결과 객체로 반환함.
 */
export function formatSingleChatMessageResult(
  messages: readonly SimpleChatMessage[],
  rawIndex: unknown,
): SingleChatMessageReadResult {
  const total = messages.length;
  if (total === 0) {
    return { ok: false, error: "채팅에 메시지가 없습니다." };
  }

  let idx: number;
  if (rawIndex === undefined || rawIndex === null || rawIndex === "") {
    idx = total - 1;
  } else {
    const parsed = Number(rawIndex);
    if (!Number.isInteger(parsed)) {
      return { ok: false, error: `유효하지 않은 messageIndex입니다: ${String(rawIndex)}` };
    }
    idx = parsed < 0 ? total + parsed : parsed;
  }

  if (idx < 0 || idx >= total) {
    return {
      ok: false,
      error: `메시지 인덱스(${idx})가 범위를 벗어났습니다 (전체 ${total}개, 0~${total - 1}).`,
    };
  }

  const target = messages[idx];
  const fullText = String(target.data ?? "");
  return {
    ok: true,
    total,
    index: idx,
    role: target.role,
    length: fullText.length,
    truncated: false,
    data: fullText,
  };
}

/**
 * Computes the start and end slice indices for multi-message chat reads.
 * 여러/전체 채팅 메시지 조회 시 사용할 시작·종료 슬라이스 인덱스를 계산함.
 */
function computeChatMessageRange(
  total: number,
  options: { limit?: unknown; offset?: unknown; all?: unknown },
): { startIndex: number; endIndex: number } {
  const hasOffset = options.offset !== undefined && options.offset !== null && options.offset !== "";
  const rawLimit = Number(options.limit);
  const hasLimit = Number.isFinite(rawLimit);
  const limit = hasLimit
    ? Math.max(1, Math.min(MAX_CHAT_MESSAGES_LIMIT, Math.floor(rawLimit)))
    : DEFAULT_CHAT_MESSAGES_LIMIT;

  if (options.all === true || hasOffset) {
    const parsedOffset = hasOffset ? Math.floor(Number(options.offset)) : 0;
    const startIndex = Number.isFinite(parsedOffset) ? Math.max(0, Math.min(total, parsedOffset)) : 0;
    const endIndex = options.all === true && !hasLimit ? total : Math.min(total, startIndex + limit);
    return { startIndex, endIndex };
  }

  return {
    startIndex: Math.max(0, total - limit),
    endIndex: total,
  };
}

/**
 * Formats a multi-message or full-chat read result by truncating each message body
 * to a bounded preview length.
 * 전체 또는 여러 채팅 메시지를 조회할 때 각 메시지 본문을 일정 길이로 끊어 미리보기 결과로 반환함.
 */
export function formatChatMessageListResult(
  messages: readonly SimpleChatMessage[],
  options: {
    limit?: unknown;
    offset?: unknown;
    previewChars?: unknown;
    all?: unknown;
  } = {},
): ChatMessageListReadResult {
  const total = messages.length;
  const rawPreview = Number(options.previewChars);
  const previewChars = Number.isFinite(rawPreview)
    ? Math.max(MIN_CHAT_MESSAGES_PREVIEW_CHARS, Math.min(MAX_CHAT_MESSAGES_PREVIEW_CHARS, Math.floor(rawPreview)))
    : DEFAULT_CHAT_MESSAGES_PREVIEW_CHARS;

  const { startIndex, endIndex } = computeChatMessageRange(total, options);
  const sliced: ChatMessagePreviewItem[] = messages.slice(startIndex, endIndex).map((m, i) => {
    const fullText = String(m.data ?? "");
    const truncated = fullText.length > previewChars;
    const data = truncated
      ? `${fullText.slice(0, previewChars)}…(총 ${fullText.length}자 중 앞 ${previewChars}자 · 전문: chat_message)`
      : fullText;
    return {
      index: startIndex + i,
      role: m.role,
      length: fullText.length,
      truncated,
      data,
    };
  });

  return {
    ok: true,
    total,
    startIndex,
    endIndex,
    hasMoreBefore: startIndex > 0,
    hasMoreAfter: endIndex < total,
    previewChars,
    messages: sliced,
  };
}

const CONFIG_KEY_ALIASES: Record<string, string> = {
  presencepenalty: "PresensePenalty",
  moduleintegration: "moduleIntergration",
  separatemodels: "seperateModels",
  separatemodelsforaxmodels: "seperateModelsForAxModels",
  model: "aiModel",
};

const SECRET_CONFIG_KEY_RE =
  /(?:^|_)(?:apikey|api_key|key|token|secret|password|passwd|auth|cookie|credential)s?$|openaikey|claudeapikey|proxykey|openrouterkey|deepseekkey|mistralkey|coherekey|novelai|hordeconfig|account/i;

function isSecretConfigKey(key: string): boolean {
  const k = String(key ?? "");
  if (k === "selectedPersona" || k === "hotkey" || k === "hotkeys") return false;
  return SECRET_CONFIG_KEY_RE.test(k);
}

/**
 * Safely serializes arbitrary runtime values for LLM tool output while redacting secrets.
 * 민감한 키를 마스킹하면서 임의의 런타임 값을 LLM 도구 출력용으로 안전하게 직렬화함.
 */
export function safeSerializeForTool(
  val: unknown,
  maxStringLen = 2000,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isNaN(val) ? null : val;
  if (typeof val === "bigint") return String(val);
  if (typeof val === "string") {
    return val.length > maxStringLen ? val.slice(0, maxStringLen) + `…(총 ${val.length}자)` : val;
  }
  if (typeof val === "function" || typeof val === "symbol") return undefined;
  if (depth >= 4) return "[DepthLimit]";
  if (typeof val === "object") {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    if (Array.isArray(val)) {
      return val.slice(0, 60).map((item) => safeSerializeForTool(item, maxStringLen, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(val);
    for (const [k, v] of entries.slice(0, 80)) {
      if (isSecretConfigKey(k)) {
        out[k] = "[REDACTED]";
        continue;
      }
      try {
        const serialized = safeSerializeForTool(v, maxStringLen, depth + 1, seen);
        if (serialized !== undefined) out[k] = serialized;
      } catch {
        out[k] = "[Unreadable]";
      }
    }
    return out;
  }
  return String(val);
}

function isAllowedConfigKey(key: string): boolean {
  return ALLOWED_CONFIG_KEYS.some((allowed) => allowed === key);
}

async function readSafeConfigObject(requestedKey?: string): Promise<Record<string, unknown>> {
  const sql = await getSqlStorage();
  const rawKey = String(requestedKey ?? "").trim();

  if (rawKey) {
    const normalized = CONFIG_KEY_ALIASES[rawKey.toLowerCase()] ?? rawKey;
    const allKeys = await sql.setting.keys();
    const matchedKey =
      allKeys.find((k) => k === normalized) ??
      allKeys.find((k) => String(k).toLowerCase() === normalized.toLowerCase());

    const displayKey = matchedKey ? String(matchedKey) : normalized;
    if (isSecretConfigKey(displayKey)) {
      return {
        ok: true,
        key: displayKey,
        value: "[REDACTED]",
        note: "보안상 민감한 인증/API 키 항목은 숨김 처리되었습니다.",
      };
    }

    if (!matchedKey) {
      return {
        ok: true,
        key: displayKey,
        exists: false,
        value: null,
        allowedEditableKeys: [...ALLOWED_CONFIG_KEYS],
      };
    }

    let val: unknown;
    try {
      val = await sql.setting.get(matchedKey);
    } catch {
      return { ok: false, error: `설정 키(${displayKey})를 읽는 중 오류가 발생했습니다.` };
    }

    if (val === undefined) {
      return {
        ok: true,
        key: displayKey,
        exists: false,
        value: null,
        allowedEditableKeys: [...ALLOWED_CONFIG_KEYS],
      };
    }

    return {
      ok: true,
      key: displayKey,
      exists: true,
      editable: isAllowedConfigKey(displayKey),
      value: safeSerializeForTool(val, 4000),
    };
  }

  const settingKeys: Array<keyof SettingFields> = [...ALLOWED_CONFIG_KEYS];
  const values = await sql.setting.getMany(settingKeys);
  const cfg: Record<string, unknown> = {};
  for (const k of ALLOWED_CONFIG_KEYS) {
    try {
      const v = values[k];
      if (k === "customCSS" || k === "guiHTML") {
        const str = typeof v === "string" ? v : "";
        cfg[k] = str.length > 400 ? `${str.slice(0, 400)}…(총 ${str.length}자)` : str;
      } else {
        cfg[k] = safeSerializeForTool(v, 500);
      }
    } catch {
      cfg[k] = "[Unreadable]";
    }
  }
  return { ok: true, config: cfg, allowedEditableKeys: [...ALLOWED_CONFIG_KEYS] };
}

async function listCharacterFolders(): Promise<Array<Record<string, unknown>>> {
  const sql = await getSqlStorage();
  const [rawOrder, chars] = await Promise.all([
    sql.setting.get("characterOrder"),
    listHelperCharacters(500),
  ]);
  const order = Array.isArray(rawOrder) ? rawOrder : [];
  const charById = new Map<string, { charIndex: number; chaId: string; name: string }>();
  chars.forEach((c, idx) => {
    if (c?.chaId) {
      charById.set(c.chaId, { charIndex: idx, chaId: c.chaId, name: c.name || `캐릭터 #${idx + 1}` });
    }
  });

  const folders: Array<Record<string, unknown>> = [];
  let folderIdx = 0;
  for (const entry of order) {
    if (entry && typeof entry === "object" && "id" in entry) {
      const memberIds = Array.isArray(entry.data) ? entry.data : [];
      folders.push({
        folderIndex: folderIdx++,
        id: entry.id,
        name: entry.name || "이름 없는 폴더",
        color: entry.color || "",
        characterCount: memberIds.length,
        characters: memberIds.slice(0, 40).map((cid) => charById.get(cid) ?? { chaId: cid, name: "(알 수 없음)" }),
      });
    }
  }
  return folders;
}

export function formatReadToolCatalog(options: { allowFetchLog?: boolean } = {}): string {
  const list = [
    "`load_skill`(skillIds[])",
    "`read_item`(kind: char_field|lorebook|regex|lua|persona|module|chat_message|chat_messages|config, field?/key?, messageIndex? — `chat_message`는 단일 메시지 전문을 제한 없이 끝까지 읽고, `chat_messages`는 전체/여러 메시지를 앞부분만 끊어 조회)",
    "`search_items`(query, scope?: lorebook|regex|characters|modules)",
    "`list_items`(kind: lorebook|regex|personas|modules|chats|characters|chat_folders|character_folders|lorebook_folders|folders|config)",
    "`test_regex`(pattern, replacement, sample, flag?)",
    "`audit_workspace`()",
  ];
  if (options.allowFetchLog) {
    list.push("`read_fetch_logs`()");
  }
  return list.join(", ");
}

export function formatToolCallSummary(call: HelperToolCall): { label: string; detail: string } {
  const a = call.args || {};
  switch (call.tool) {
    case "load_skill":
      return {
        label: "스킬 지식 로드",
        detail: Array.isArray(a.skillIds) ? a.skillIds.join(", ") : "",
      };
    case "read_item": {
      const kindMap: Record<string, string> = {
        char_field: "캐릭터 필드",
        lorebook: "로어북",
        regex: "정규식",
        lua: "Lua 스크립트",
        persona: "페르소나",
        module: "모듈",
        chat_message: "채팅 메시지 전문",
        chat_messages: "채팅 메시지 목록",
        config: "설정",
        settings: "설정",
      };
      const k = String(a.kind || "");
      const parts: string[] = [];
      if (a.scope) parts.push(String(a.scope));
      if (a.field) parts.push(String(a.field));
      if (a.key) parts.push(String(a.key));
      if (a.loreIndex !== undefined) parts.push(`#${Number(a.loreIndex) + 1}`);
      if (a.regexIndex !== undefined) parts.push(`#${Number(a.regexIndex) + 1}`);
      if (a.moduleIndex !== undefined) parts.push(`모듈 #${Number(a.moduleIndex) + 1}`);
      if (a.personaIndex !== undefined) parts.push(`#${Number(a.personaIndex) + 1}`);
      if (a.messageIndex !== undefined || a.index !== undefined) {
        parts.push(`메시지 #${Number(a.messageIndex ?? a.index) + 1}`);
      }
      return {
        label: `${kindMap[k] || k || "항목"} 읽기`,
        detail: parts.join(" · "),
      };
    }
    case "search_items":
      return {
        label: "항목 검색",
        detail: `"${String(a.query || "")}"`,
      };
    case "list_items": {
      const kindMap: Record<string, string> = {
        lorebook: "로어북",
        regex: "정규식",
        personas: "페르소나",
        modules: "모듈",
        chats: "채팅",
        characters: "캐릭터",
        chat_folders: "채팅 폴더",
        character_folders: "캐릭터 폴더",
        char_folders: "캐릭터 폴더",
        lorebook_folders: "로어북 폴더",
        folders: "전체 폴더",
        config: "설정",
        settings: "설정",
      };
      const k = String(a.kind || "");
      return {
        label: `${kindMap[k] || k} 목록 조회`,
        detail: "",
      };
    }
    case "test_regex":
      return {
        label: "정규식 테스트",
        detail: String(a.pattern || "").slice(0, 40),
      };
    case "audit_workspace":
      return {
        label: "워크스페이스 건강검진",
        detail: "로어북 · 정규식 점검",
      };
    case "read_fetch_logs":
      return {
        label: "최근 요청 로그 조회",
        detail: "진단용",
      };
    default:
      return { label: call.tool, detail: "" };
  }
}

export function describeToolCall(call: HelperToolCall): string {
  const { label, detail } = formatToolCallSummary(call);
  return detail ? `${label} (${detail})` : label;
}

function readCharFieldString(
  char: Awaited<ReturnType<typeof loadActiveHelperCharacter>>,
  fieldKey: string,
): string {
  if (!char) return "";
  if (char.kind === "character") {
    const d = char.data;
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
  const g = char.data;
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

export async function executeReadTool(
  adapter: NativeHelperAdapter,
  call: HelperToolCall,
  options: { allowFetchLog?: boolean } = {},
  unlocks: { skillIds: Set<string> } = { skillIds: new Set() },
): Promise<{ tool: string; ok: boolean; label: string; result: Record<string, unknown>; unbounded?: boolean }> {
  const tool = call.tool;
  const args = call.args || {};
  const label = describeToolCall(call);
  const sql = await getSqlStorage();

  try {
    if (tool === "load_skill") {
      const ids = Array.isArray(args.skillIds)
        ? args.skillIds.map((id) => String(id))
        : [];
      const parts: string[] = [];
      for (const id of ids) {
        const sec = KNOWLEDGE_SECTIONS[id];
        if (sec) {
          unlocks.skillIds.add(id);
          parts.push(`${sec.knowledge}\n\n스키마:\n${sec.schemas.join("\n")}`);
        }
      }
      return {
        tool,
        ok: parts.length > 0,
        label,
        result: parts.length > 0 ? { ok: true, text: parts.join("\n\n---\n\n") } : { ok: false, error: "일치하는 스킬이 없습니다." },
      };
    }

    if (tool === "audit_workspace") {
      const audit = await adapter.auditWorkspace();
      return {
        tool,
        ok: audit.ok,
        label,
        result: {
          ok: audit.ok,
          healthy: audit.healthy,
          errorCount: audit.errorCount,
          warnCount: audit.warnCount,
          findings: audit.findings,
          error: audit.error,
        },
      };
    }

    if (tool === "read_fetch_logs") {
      if (!options.allowFetchLog) {
        return { tool, ok: false, label, result: { ok: false, error: "설정에서 요청 로그 조회 도구가 비활성화되어 있습니다." } };
      }
      const log = adapter.getLatestFetchLog();
      return { tool, ok: Boolean(log), label, result: log ? { ok: true, log } : { ok: false, error: "기록된 요청 로그가 없습니다." } };
    }

    if (tool === "test_regex") {
      const pattern = String(args.pattern ?? "");
      const replacement = String(args.replacement ?? "");
      const sample = String(args.sample ?? "");
      const flag = String(args.flag ?? "g");
      const check = validateRegexPattern(pattern, flag);
      if (!check.ok) return { tool, ok: false, label, result: { ok: false, error: check.error } };
      const re = new RegExp(pattern, flag);
      const output = sample.replace(re, replacement);
      return { tool, ok: true, label, result: { ok: true, changed: output !== sample, output } };
    }

    const active = await loadActiveHelperCharacter();

    if (tool === "list_items") {
      const kind = String(args.kind ?? "");
      if (kind === "characters") {
        const chars = await listHelperCharacters(80);
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            characters: chars.map((c, i) => ({
              charIndex: i,
              name: c.name,
              type: c.type || "character",
              current: active ? c.chaId === active.chaId : false,
            })),
          },
        };
      }
      if (kind === "personas") {
        const personas = await listHelperPersonas();
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            personas: personas.list.map((p, i) => ({
              personaIndex: i,
              name: p.name,
              selected: i === personas.activeIndex,
            })),
          },
        };
      }
      if (kind === "modules") {
        const modules = await listHelperModules();
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            modules: modules.list.map((m, i) => ({
              moduleIndex: i,
              name: m.name,
              loreCount: m.lorebook?.length ?? 0,
              regexCount: m.regex?.length ?? 0,
            })),
          },
        };
      }
      if (kind === "lorebook" && active && active.kind === "character") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            lorebook: (active.data.globalLore ?? []).slice(0, 100).map((e, i) => ({
              loreIndex: i,
              mode: e.mode,
              comment: e.comment,
              key: e.key,
              alwaysActive: e.alwaysActive,
              chars: String(e.content ?? "").length,
            })),
          },
        };
      }
      if (kind === "regex" && active && active.kind === "character") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            regex: (active.data.customscript ?? []).map((r, i) => ({
              regexIndex: i,
              comment: r.comment,
              type: r.type,
              in: r.in,
            })),
          },
        };
      }
      if (kind === "chats" && active) {
        const [chats, chatFolders] = await Promise.all([
          sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
          sql.chat.folder.list(active.chaId),
        ]);
        const folderNameById = new Map<string, string>();
        for (const f of chatFolders) {
          if (f?.id) folderNameById.set(f.id, f.name || "이름 없는 폴더");
        }
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            chatFolders: chatFolders.map((f, i) => ({
              folderIndex: i,
              id: f.id,
              name: f.name || "이름 없는 폴더",
              color: f.color || "",
              folded: Boolean(f.folded),
            })),
            chats: chats.map((ch, i) => ({
              chatIndex: i,
              id: ch.id,
              name: ch.name || `채팅 #${i + 1}`,
              current: activeSelection.chatId ? ch.id === activeSelection.chatId : i === 0,
              folderId: ch.folderId || null,
              folderName: ch.folderId ? folderNameById.get(ch.folderId) ?? null : null,
            })),
          },
        };
      }
      if (kind === "chat_folders") {
        if (!active) return { tool, ok: false, label, result: { ok: false, error: "선택된 캐릭터가 없습니다." } };
        const [chats, chatFolders] = await Promise.all([
          sql.chat.list(active.chaId, { offset: 0, limit: 200 }),
          sql.chat.folder.list(active.chaId),
        ]);
        const folders = chatFolders.map((f, i) => ({
          folderIndex: i,
          id: f.id,
          name: f.name || "이름 없는 폴더",
          color: f.color || "",
          folded: Boolean(f.folded),
          chatIndices: chats
            .map((ch, cIdx) => (ch.folderId === f.id ? cIdx : -1))
            .filter((cIdx) => cIdx >= 0),
        }));
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            characterName: active.data.name,
            chatFolders: folders,
            unassignedChatIndices: chats
              .map((ch, cIdx) => (!ch.folderId ? cIdx : -1))
              .filter((cIdx) => cIdx >= 0),
          },
        };
      }
      if (kind === "character_folders" || kind === "char_folders") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            characterFolders: await listCharacterFolders(),
          },
        };
      }
      if (kind === "lorebook_folders") {
        let list = active && active.kind === "character" ? active.data.globalLore ?? [] : [];
        if (args.scope === "module") {
          const modules = await listHelperModules();
          list = modules.list[Number(args.moduleIndex ?? 0)]?.lorebook ?? [];
        } else if (args.scope === "chat") {
          const curChat = await loadActiveHelperChat();
          list = curChat?.chat.localLore ?? [];
        }
        const folders = list
          .map((e, i) => ({ entry: e, loreIndex: i }))
          .filter((x) => x.entry.mode === "folder")
          .map((x) => ({
            loreIndex: x.loreIndex,
            key: x.entry.key,
            name: x.entry.comment || "이름 없는 폴더",
            itemCount: list.filter((item) => item.mode !== "folder" && item.folder === x.entry.key).length,
          }));
        return { tool, ok: true, label, result: { ok: true, lorebookFolders: folders } };
      }
      if (kind === "folders") {
        const chatFolders = active
          ? (await sql.chat.folder.list(active.chaId)).map((f, i) => ({
              folderIndex: i,
              id: f.id,
              name: f.name || "이름 없는 폴더",
              color: f.color || "",
              folded: Boolean(f.folded),
            }))
          : [];
        const loreFolders =
          active && active.kind === "character"
            ? (active.data.globalLore ?? [])
                .map((e, i) => ({ entry: e, loreIndex: i }))
                .filter((x) => x.entry.mode === "folder")
                .map((x) => ({ loreIndex: x.loreIndex, key: x.entry.key, name: x.entry.comment || "이름 없는 폴더" }))
            : [];
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            chatFolders,
            characterFolders: await listCharacterFolders(),
            lorebookFolders: loreFolders,
          },
        };
      }
      if (kind === "config" || kind === "settings") {
        const res = await readSafeConfigObject(String(args.key ?? args.field ?? ""));
        return { tool, ok: Boolean(res.ok), label, result: res };
      }
      return { tool, ok: false, label, result: { ok: false, error: `조회할 수 없는 kind입니다: ${kind}` } };
    }

    if (tool === "read_item") {
      const kind = String(args.kind ?? "");
      if (kind === "lorebook") {
        const idx = Number(args.loreIndex ?? 0);
        let list = active && active.kind === "character" ? active.data.globalLore : undefined;
        if (args.scope === "module") {
          const modules = await listHelperModules();
          list = modules.list[Number(args.moduleIndex ?? 0)]?.lorebook;
        } else if (args.scope === "chat") {
          const curChat = await loadActiveHelperChat();
          list = curChat?.chat.localLore;
        }
        const item = list?.[idx];
        if (!item) return { tool, ok: false, label, result: { ok: false, error: `로어북 #${idx + 1}을 찾을 수 없습니다.` } };
        return { tool, ok: true, label, result: { ok: true, loreIndex: idx, item } };
      }
      if (kind === "regex") {
        const idx = Number(args.regexIndex ?? 0);
        let list = active && active.kind === "character" ? active.data.customscript : undefined;
        if (args.scope === "module") {
          const modules = await listHelperModules();
          list = modules.list[Number(args.moduleIndex ?? 0)]?.regex;
        }
        const item = list?.[idx];
        if (!item) return { tool, ok: false, label, result: { ok: false, error: `정규식 #${idx + 1}을 찾을 수 없습니다.` } };
        return { tool, ok: true, label, result: { ok: true, regexIndex: idx, item } };
      }
      if (kind === "lua") {
        let triggers = active && active.kind === "character" ? active.data.triggerscript : undefined;
        if (args.scope === "module") {
          const modules = await listHelperModules();
          triggers = modules.list[Number(args.moduleIndex ?? 0)]?.trigger;
        }
        return { tool, ok: true, label, result: { ok: true, ...extractLuaFromTriggers(triggers) } };
      }
      if (kind === "char_field" && active) {
        const fk = String(args.field ?? "desc");
        return { tool, ok: true, label, result: { ok: true, field: fk, content: readCharFieldString(active, fk) } };
      }
      if (kind === "persona") {
        const personas = await listHelperPersonas();
        const idx = Number(args.personaIndex ?? personas.activeIndex);
        const p = personas.list[idx];
        if (!p) return { tool, ok: false, label, result: { ok: false, error: "페르소나를 찾을 수 없습니다." } };
        return { tool, ok: true, label, result: { ok: true, personaIndex: idx, persona: p } };
      }
      if (kind === "config" || kind === "settings") {
        const reqKey = String(args.key ?? args.field ?? "");
        const res = await readSafeConfigObject(reqKey);
        return { tool, ok: Boolean(res.ok), label, result: res };
      }
      if ((kind === "chat_message" || kind === "chat_messages") && active) {
        let targetChatId: string | null = null;
        if (args.chatIndex !== undefined) {
          const loaded = await loadHelperChatByIndex(active.chaId, Number(args.chatIndex));
          targetChatId = loaded?.chatId ?? null;
        } else {
          const curChat = await loadActiveHelperChat();
          targetChatId = curChat?.chatId ?? null;
        }
        if (!targetChatId) return { tool, ok: false, label, result: { ok: false, error: "채팅을 찾을 수 없습니다." } };
        const allMsgs = await loadChatMessages(sql, targetChatId);

        const wantsSingleMessage =
          kind === "chat_message" || args.messageIndex !== undefined || args.index !== undefined;
        if (wantsSingleMessage) {
          const singleRes = formatSingleChatMessageResult(allMsgs, args.messageIndex ?? args.index);
          return {
            tool,
            ok: singleRes.ok,
            label,
            result: { ...singleRes },
            unbounded: singleRes.ok,
          };
        }

        const listRes = formatChatMessageListResult(allMsgs, {
          limit: args.limit,
          offset: args.offset ?? args.startIndex,
          previewChars: args.previewChars,
          all: args.all,
        });
        return { tool, ok: listRes.ok, label, result: { ...listRes } };
      }
      return { tool, ok: false, label, result: { ok: false, error: `지원하지 않는 read_item kind: ${kind}` } };
    }

    if (tool === "search_items") {
      const q = String(args.query ?? "").trim().toLowerCase();
      if (!q) return { tool, ok: false, label, result: { ok: false, error: "검색어(query)가 비어 있습니다." } };
      const hits: Array<Record<string, unknown>> = [];
      if (active && active.kind === "character") {
        for (const [i, e] of (active.data.globalLore ?? []).entries()) {
          if (`${e.comment} ${e.key} ${e.content}`.toLowerCase().includes(q)) {
            hits.push({ kind: "char_lorebook", loreIndex: i, comment: e.comment, key: e.key });
          }
        }
        for (const [i, r] of (active.data.customscript ?? []).entries()) {
          if (`${r.comment} ${r.in} ${r.out}`.toLowerCase().includes(q)) {
            hits.push({ kind: "char_regex", regexIndex: i, comment: r.comment, type: r.type });
          }
        }
      }
      const modules = await listHelperModules();
      for (const [i, m] of modules.list.entries()) {
        if (`${m.name} ${m.description}`.toLowerCase().includes(q)) {
          hits.push({ kind: "module", moduleIndex: i, name: m.name });
        }
      }
      return { tool, ok: true, label, result: { ok: true, count: hits.length, hits: hits.slice(0, 30) } };
    }

    return { tool, ok: false, label, result: { ok: false, error: `알 수 없는 도구: ${tool}` } };
  } catch (err) {
    return {
      tool,
      ok: false,
      label,
      result: { ok: false, error: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function executeReadToolBatch(
  adapter: NativeHelperAdapter,
  calls: HelperToolCall[],
  options: { allowFetchLog?: boolean } = {},
) {
  const limited = calls.slice(0, MAX_TOOLS_PER_CALL);
  const unlocks = { skillIds: new Set<string>() };
  const runs = await Promise.all(limited.map((c) => executeReadTool(adapter, c, options, unlocks)));

  const blocks: string[] = [];
  let usedChars = 0;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (run.unbounded && run.ok) {
      let fullSerialized: string;
      try {
        fullSerialized = JSON.stringify(run.result, null, 2);
      } catch {
        fullSerialized = String(run.result.error ?? "결과 직렬화 오류");
      }
      blocks.push(`### [${i + 1}] ${run.tool} (${run.label}) — 성공\n${fullSerialized}`);
      continue;
    }

    let serialized = "";
    if (run.tool === "load_skill" && run.ok && typeof run.result.text === "string") {
      serialized = run.result.text;
    } else {
      try {
        serialized = JSON.stringify(safeSerializeForTool(run.result, 4000), null, 2);
      } catch {
        serialized = String(run.result?.error ?? "결과 직렬화 오류");
      }
    }
    const budget = Math.min(MAX_TOOL_RESULT_CHARS, Math.max(800, MAX_BATCH_RESULT_CHARS - usedChars));
    const clipped = serialized.length > budget ? serialized.slice(0, budget) + "\n…(생략)" : serialized;
    usedChars += clipped.length;
    blocks.push(`### [${i + 1}] ${run.tool} (${run.label}) — ${run.ok ? "성공" : "실패"}\n${clipped}`);
    if (usedChars >= MAX_BATCH_RESULT_CHARS && i < runs.length - 1) {
      blocks.push(`... (나머지 ${runs.length - 1 - i}개 도구 결과는 크기 상한으로 생략됨)`);
      break;
    }
  }

  return {
    runs,
    formattedText: blocks.join("\n\n"),
    loadedSkillIds: [...unlocks.skillIds],
    droppedCount: Math.max(0, calls.length - limited.length),
  };
}
