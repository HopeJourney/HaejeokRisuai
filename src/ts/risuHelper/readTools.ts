/**
 * RisuHelper Native Integration — Read-Only Agent Tools
 * Executed safely during the bounded 3-call agent loop.
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import { get } from "svelte/store";
import { selectedCharID } from "../stores.svelte";
import { characterStore, moduleStore, personaStore, settingsStore } from "../stores/domain";
import type { character } from "../storage/database/schema";
import { KNOWLEDGE_SECTIONS } from "./knowledge";
import { extractLuaFromTriggers, type NativeHelperAdapter } from "./nativeAdapter";
import { ALLOWED_CONFIG_KEYS, type HelperToolCall } from "./types";
import { validateRegexPattern } from "./textEdits";

export const MAX_TOOLS_PER_CALL = 6;
const MAX_TOOL_RESULT_CHARS = 8000;
const MAX_BATCH_RESULT_CHARS = 18000;

export function formatReadToolCatalog(options: { allowFetchLog?: boolean } = {}): string {
  const list = [
    "`load_skill`(skillIds[])",
    "`read_item`(kind: char_field|lorebook|regex|lua|persona|module|chat_messages|config, ...)",
    "`search_items`(query, scope?: lorebook|regex|characters|modules)",
    "`list_items`(kind: lorebook|regex|personas|modules|chats|characters)",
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
        chat_messages: "채팅 메시지",
        config: "설정",
      };
      const k = String(a.kind || "");
      const parts: string[] = [];
      if (a.scope) parts.push(String(a.scope));
      if (a.field) parts.push(String(a.field));
      if (a.loreIndex !== undefined) parts.push(`#${Number(a.loreIndex) + 1}`);
      if (a.regexIndex !== undefined) parts.push(`#${Number(a.regexIndex) + 1}`);
      if (a.moduleIndex !== undefined) parts.push(`모듈 #${Number(a.moduleIndex) + 1}`);
      if (a.personaIndex !== undefined) parts.push(`#${Number(a.personaIndex) + 1}`);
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

export async function executeReadTool(
  adapter: NativeHelperAdapter,
  call: HelperToolCall,
  options: { allowFetchLog?: boolean } = {},
  unlocks: { skillIds: Set<string> } = { skillIds: new Set() },
): Promise<{ tool: string; ok: boolean; label: string; result: Record<string, unknown> }> {
  const tool = call.tool;
  const args = call.args || {};
  const label = describeToolCall(call);

  try {
    if (tool === "load_skill") {
      const ids = Array.isArray(args.skillIds) ? (args.skillIds as string[]) : [];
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
      return { tool, ok: audit.ok, label, result: audit as unknown as Record<string, unknown> };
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

    const charIdx = get(selectedCharID);
    const char = charIdx >= 0 ? characterStore.getCharacterByIndex(charIdx) : undefined;
    if (char) await characterStore.ensureCharacterDetails(char.chaId);

    if (tool === "list_items") {
      const kind = String(args.kind ?? "");
      if (kind === "characters") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            characters: characterStore.characters.slice(0, 80).map((c, i) => ({
              charIndex: i,
              name: c.name,
              type: c.type || "character",
              current: i === charIdx,
            })),
          },
        };
      }
      if (kind === "personas") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            personas: personaStore.list.map((p, i) => ({
              personaIndex: i,
              name: p.name,
              selected: i === personaStore.activeIndex,
            })),
          },
        };
      }
      if (kind === "modules") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            modules: moduleStore.list.map((m, i) => ({
              moduleIndex: i,
              name: m.name,
              loreCount: m.lorebook?.length ?? 0,
              regexCount: m.regex?.length ?? 0,
            })),
          },
        };
      }
      if (kind === "lorebook" && char && char.type !== "group") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            lorebook: ((char as character).globalLore ?? []).slice(0, 100).map((e, i) => ({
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
      if (kind === "regex" && char && char.type !== "group") {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            regex: ((char as character).customscript ?? []).map((r, i) => ({
              regexIndex: i,
              comment: r.comment,
              type: r.type,
              in: r.in,
            })),
          },
        };
      }
      if (kind === "chats" && char) {
        return {
          tool,
          ok: true,
          label,
          result: {
            ok: true,
            chats: (char.chats ?? []).map((ch, i) => ({
              chatIndex: i,
              name: ch.name || `채팅 #${i + 1}`,
              current: i === (char.chatPage ?? 0),
              messages: ch.messageTotal ?? ch.message?.length ?? 0,
            })),
          },
        };
      }
      return { tool, ok: false, label, result: { ok: false, error: `조회할 수 없는 kind입니다: ${kind}` } };
    }

    if (tool === "read_item") {
      const kind = String(args.kind ?? "");
      if (kind === "lorebook") {
        const idx = Number(args.loreIndex ?? 0);
        const list =
          args.scope === "module"
            ? moduleStore.list[Number(args.moduleIndex ?? 0)]?.lorebook
            : args.scope === "chat"
              ? char?.chats?.[char.chatPage ?? 0]?.localLore
              : char && char.type !== "group"
                ? (char as character).globalLore
                : undefined;
        const item = list?.[idx];
        if (!item) return { tool, ok: false, label, result: { ok: false, error: `로어북 #${idx + 1}을 찾을 수 없습니다.` } };
        return { tool, ok: true, label, result: { ok: true, loreIndex: idx, item } };
      }
      if (kind === "regex") {
        const idx = Number(args.regexIndex ?? 0);
        const list =
          args.scope === "module"
            ? moduleStore.list[Number(args.moduleIndex ?? 0)]?.regex
            : char && char.type !== "group"
              ? (char as character).customscript
              : undefined;
        const item = list?.[idx];
        if (!item) return { tool, ok: false, label, result: { ok: false, error: `정규식 #${idx + 1}을 찾을 수 없습니다.` } };
        return { tool, ok: true, label, result: { ok: true, regexIndex: idx, item } };
      }
      if (kind === "lua") {
        const triggers =
          args.scope === "module"
            ? moduleStore.list[Number(args.moduleIndex ?? 0)]?.trigger
            : char && char.type !== "group"
              ? (char as character).triggerscript
              : undefined;
        return { tool, ok: true, label, result: { ok: true, ...extractLuaFromTriggers(triggers) } };
      }
      if (kind === "char_field" && char) {
        const fk = String(args.field ?? "desc");
        const val =
          fk === "depthPrompt"
            ? (char as character).depth_prompt?.prompt ?? ""
            : (char as unknown as Record<string, unknown>)[fk] ?? "";
        return { tool, ok: true, label, result: { ok: true, field: fk, content: String(val) } };
      }
      if (kind === "persona") {
        const idx = Number(args.personaIndex ?? personaStore.activeIndex ?? 0);
        const p = personaStore.list[idx];
        if (!p) return { tool, ok: false, label, result: { ok: false, error: "페르소나를 찾을 수 없습니다." } };
        return { tool, ok: true, label, result: { ok: true, personaIndex: idx, persona: p } };
      }
      if (kind === "config") {
        const st = settingsStore.state as unknown as Record<string, unknown>;
        const cfg: Record<string, unknown> = {};
        for (const k of ALLOWED_CONFIG_KEYS) cfg[k] = st[k];
        return { tool, ok: true, label, result: { ok: true, config: cfg } };
      }
      if (kind === "chat_messages" && char) {
        const cIdx = Number(args.chatIndex ?? char.chatPage ?? 0);
        const ch = char.chats?.[cIdx];
        if (!ch) return { tool, ok: false, label, result: { ok: false, error: "채팅을 찾을 수 없습니다." } };
        await characterStore.ensureChatMessages(ch.id);
        const limit = Math.max(1, Math.min(20, Number(args.limit ?? 10)));
        const msgs = (ch.message ?? []).slice(-limit).map((m, i, arr) => ({
          index: (ch.message?.length ?? 0) - arr.length + i,
          role: m.role,
          data: String(m.data ?? "").slice(0, 1200),
        }));
        return { tool, ok: true, label, result: { ok: true, total: ch.message?.length ?? 0, messages: msgs } };
      }
      return { tool, ok: false, label, result: { ok: false, error: `지원하지 않는 read_item kind: ${kind}` } };
    }

    if (tool === "search_items") {
      const q = String(args.query ?? "").trim().toLowerCase();
      if (!q) return { tool, ok: false, label, result: { ok: false, error: "검색어(query)가 비어 있습니다." } };
      const hits: Array<Record<string, unknown>> = [];
      if (char && char.type !== "group") {
        for (const [i, e] of ((char as character).globalLore ?? []).entries()) {
          if (`${e.comment} ${e.key} ${e.content}`.toLowerCase().includes(q)) {
            hits.push({ kind: "char_lorebook", loreIndex: i, comment: e.comment, key: e.key });
          }
        }
        for (const [i, r] of ((char as character).customscript ?? []).entries()) {
          if (`${r.comment} ${r.in} ${r.out}`.toLowerCase().includes(q)) {
            hits.push({ kind: "char_regex", regexIndex: i, comment: r.comment, type: r.type });
          }
        }
      }
      for (const [i, m] of moduleStore.list.entries()) {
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
    const serialized =
      run.tool === "load_skill" && run.ok && typeof run.result.text === "string"
        ? run.result.text
        : JSON.stringify(run.result, null, 2);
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
