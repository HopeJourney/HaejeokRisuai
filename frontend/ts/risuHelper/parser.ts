/**
 * RisuHelper Native Integration — Proposal & Tool Block Parser
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import type { HelperActionType, HelperProposal, HelperToolCall } from "./types";

const BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RAW_SECTION_RE = /^<<<(CONTENT|CODE|BEFORE|AFTER|IN|OUT|END)>>>[ \t]*$/;

export const VALID_READ_TOOL_IDS = new Set([
  "load_skill",
  "read_item",
  "search_items",
  "list_items",
  "test_regex",
  "audit_workspace",
  "read_fetch_logs",
]);

export const VALID_ACTIONS = new Set<HelperActionType>([
  "patch_text",
  "replace_text",
  "create_lorebook",
  "update_lorebook",
  "organize_lorebook",
  "delete_lorebook",
  "update_lua",
  "upsert_regex",
  "delete_regex",
  "create_persona",
  "update_persona",
  "delete_persona",
  "update_config",
  "update_greeting",
  "create_greeting",
  "delete_greeting",
  "update_field",
  "import_chat",
  "create_chat",
  "update_chat_vars",
  "create_module",
  "create_character",
  "update_char_settings",
  "port_from_character",
  "update_theme",
  "repair_workspace",
  "manage_chat_messages",
  "update_memory",
  "organize_chat_folders",
  "organize_character_folders",
  "update_group_chat",
]);

export const DELETE_ACTIONS = new Set<string>([
  "delete_lorebook",
  "delete_regex",
  "delete_persona",
  "delete_greeting",
]);

export function requiresConfirmation(proposal: HelperProposal | null | undefined): boolean {
  if (!proposal || typeof proposal !== "object") return false;
  if (DELETE_ACTIONS.has(proposal.action)) return true;
  if (proposal.action === "manage_chat_messages" && proposal.operation === "delete") return true;
  if (proposal.action === "organize_chat_folders" && proposal.operation === "delete_folder") return true;
  if (proposal.action === "organize_character_folders" && proposal.operation === "delete_folder") return true;
  return false;
}

export function parseJsonTolerant(raw: string): unknown {
  const trimmed = String(raw ?? "").trim();
  try {
    return JSON.parse(trimmed);
  } catch (firstErr) {
    const repaired = trimmed.replace(/,\s*([}\]])/g, "$1");
    if (repaired !== trimmed) {
      try {
        return JSON.parse(repaired);
      } catch {
        // fall through
      }
    }
    throw firstErr;
  }
}

export function extractToolBlocks(rawText: string): { textWithoutTools: string; blocks: string[] } {
  const normalized = String(rawText ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const keptLines: string[] = [];
  const blocks: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const openMatch = line.match(/^[ \t]*(`{3,})risuhelper-tool(?:[ \t]+(.*))?$/);
    if (!openMatch) {
      keptLines.push(line);
      continue;
    }
    const fence = openMatch[1];
    const rest = openMatch[2] ?? "";

    if (rest.trim()) {
      const endIdx = rest.lastIndexOf(fence);
      if (endIdx !== -1 && rest.slice(endIdx + fence.length).trim() === "") {
        blocks.push(rest.slice(0, endIdx));
        continue;
      }
    }

    const closeRe = new RegExp(`^[ \\t]*${fence}[ \\t]*$`);
    let closeIdx = -1;
    const bodyLines: string[] = [];
    if (rest.trim()) bodyLines.push(rest);
    for (let j = i + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j])) {
        closeIdx = j;
        break;
      }
      bodyLines.push(lines[j]);
    }

    if (closeIdx === -1) {
      keptLines.push(line);
      continue;
    }

    blocks.push(bodyLines.join("\n"));
    i = closeIdx;
  }

  return { textWithoutTools: keptLines.join("\n"), blocks };
}

function normalizeToolCall(raw: unknown): { ok: true; call: HelperToolCall } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "도구 호출 항목은 JSON 객체여야 합니다." };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (BAD_KEYS.has(k)) return { ok: false, error: `허용되지 않는 도구 키입니다: ${k}` };
  }
  const tool = String(obj.tool ?? obj.name ?? "").trim();
  if (!tool) return { ok: false, error: "도구 호출에 tool 이름이 필요합니다." };
  if (!VALID_READ_TOOL_IDS.has(tool)) {
    return { ok: false, error: `허용되지 않는 읽기 도구입니다: ${tool}` };
  }
  const args: Record<string, unknown> = {};
  if (obj.args && typeof obj.args === "object" && !Array.isArray(obj.args)) {
    for (const [k, v] of Object.entries(obj.args as Record<string, unknown>)) {
      if (BAD_KEYS.has(k)) return { ok: false, error: `허용되지 않는 도구 인자 키입니다: ${k}` };
      args[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "tool" || k === "name" || k === "args" || k === "reason" || k === "id") continue;
      args[k] = v;
    }
  }
  return { ok: true, call: { tool, args } };
}

export function parseToolCalls(rawText: string): {
  textWithoutTools: string;
  toolCalls: HelperToolCall[];
  toolErrors: Array<{ raw: string; error: string }>;
} {
  const { textWithoutTools, blocks } = extractToolBlocks(rawText);
  const toolCalls: HelperToolCall[] = [];
  const toolErrors: Array<{ raw: string; error: string }> = [];

  for (const rawBlock of blocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    try {
      const parsed = parseJsonTolerant(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        const norm = normalizeToolCall(item);
        if (norm.ok) toolCalls.push(norm.call);
        else if ("error" in norm) toolErrors.push({ raw: trimmed, error: norm.error });
      }
    } catch (err) {
      toolErrors.push({ raw: trimmed, error: `도구 블록 파싱 오류: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  return { textWithoutTools, toolCalls, toolErrors };
}

export function extractProposalBlocks(rawText: string): { prose: string; blocks: string[] } {
  const normalized = String(rawText ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const proseLines: string[] = [];
  const blocks: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const openMatch = line.match(/^[ \t]*(`{3,})risuhelper-proposal(?:[ \t]+(.*))?$/);
    if (!openMatch) {
      proseLines.push(line);
      continue;
    }

    const fence = openMatch[1];
    const rest = openMatch[2] ?? "";

    if (rest.trim()) {
      const endIdx = rest.lastIndexOf(fence);
      if (endIdx !== -1 && rest.slice(endIdx + fence.length).trim() === "") {
        blocks.push(rest.slice(0, endIdx));
        continue;
      }
    }

    let explicitEndLine = -1;
    for (let k = i + 1; k < lines.length; k++) {
      if (/^[ \t]*`{3,}risuhelper-proposal(?:\s|$)/.test(lines[k])) break;
      if (/^<<<END>>>[ \t]*$/.test(lines[k])) {
        explicitEndLine = k;
        break;
      }
    }

    const closeRe = new RegExp(`^[ \\t]*${fence}[ \\t]*$`);
    let closeIdx = -1;
    const bodyLines: string[] = [];
    if (rest.trim()) bodyLines.push(rest);

    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j];
      const canClose = explicitEndLine === -1 || j > explicitEndLine;
      if (canClose && closeRe.test(candidate)) {
        closeIdx = j;
        break;
      }
      bodyLines.push(candidate);
    }

    if (closeIdx === -1) {
      proseLines.push(line);
      continue;
    }

    blocks.push(bodyLines.join("\n"));
    i = closeIdx;
  }

  return { prose: proseLines.join("\n").trim(), blocks };
}

function parseProposalPayload(rawBody: string): Record<string, unknown>[] {
  const normalized = String(rawBody ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const firstMarkerIdx = lines.findIndex((line) => RAW_SECTION_RE.test(line));

  if (firstMarkerIdx === -1) {
    const trimmed = normalized.trim();
    if (!trimmed) return [];
    const parsed = parseJsonTolerant(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed as Record<string, unknown>];
  }

  const headerText = lines.slice(0, firstMarkerIdx).join("\n").trim();
  if (!headerText) {
    throw new Error("원문 구분자 블록 앞에 JSON 헤더 객체가 필요합니다.");
  }
  const header = parseJsonTolerant(headerText);
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error("원문 구분자 블록의 헤더는 JSON 객체여야 합니다.");
  }

  const sections: Array<{ tag: string; value: string }> = [];
  let currentTag: string | null = null;
  let currentLines: string[] = [];

  for (let i = firstMarkerIdx; i < lines.length; i++) {
    const marker = lines[i].match(RAW_SECTION_RE);
    if (marker) {
      if (currentTag !== null) {
        sections.push({ tag: currentTag, value: currentLines.join("\n") });
      }
      const nextTag = marker[1];
      if (nextTag === "END") {
        currentTag = null;
        currentLines = [];
        break;
      }
      currentTag = nextTag;
      currentLines = [];
    } else if (currentTag !== null) {
      currentLines.push(lines[i]);
    }
  }
  if (currentTag !== null) {
    sections.push({ tag: currentTag, value: currentLines.join("\n") });
  }

  const obj: Record<string, unknown> = { ...(header as Record<string, unknown>) };
  const edits: Array<{ before: string; after: string }> = [];
  let pendingBefore: string | null = null;

  for (const sec of sections) {
    if (sec.tag === "CONTENT") {
      obj.content = sec.value;
    } else if (sec.tag === "CODE") {
      obj.code = sec.value;
    } else if (sec.tag === "IN") {
      obj.in = sec.value;
    } else if (sec.tag === "OUT") {
      obj.out = sec.value;
    } else if (sec.tag === "BEFORE") {
      pendingBefore = sec.value;
    } else if (sec.tag === "AFTER") {
      if (pendingBefore === null) {
        throw new Error("<<<AFTER>>> 앞에 <<<BEFORE>>>가 없습니다.");
      }
      edits.push({ before: pendingBefore, after: sec.value });
      pendingBefore = null;
    }
  }
  if (pendingBefore !== null) {
    throw new Error("<<<BEFORE>>> 뒤에 대응하는 <<<AFTER>>>가 없습니다.");
  }
  if (edits.length > 0) {
    obj.edits = Array.isArray(obj.edits) ? [...obj.edits, ...edits] : edits;
  }

  return [obj];
}

export function validateProposal(item: Record<string, unknown>): string | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return "제안 항목은 JSON 객체여야 합니다.";
  }
  for (const k of Object.keys(item)) {
    if (BAD_KEYS.has(k)) return `허용되지 않는 키입니다: ${k}`;
  }
  const action = item.action as HelperActionType;
  if (!action || !VALID_ACTIONS.has(action)) {
    return `지원하지 않는 action입니다: ${String(action)}`;
  }
  if (action === "patch_text" && (!Array.isArray(item.edits) || item.edits.length === 0)) {
    return "patch_text에는 1개 이상의 edits 배열이 필요합니다.";
  }
  if (action === "replace_text" && typeof item.content !== "string") {
    return "replace_text에는 문자열 content가 필요합니다.";
  }
  if (action === "update_field" && (typeof item.field !== "string" || !item.field.trim())) {
    return "update_field에는 field 이름이 필요합니다.";
  }
  if (action === "update_config" && (!item.changes || typeof item.changes !== "object" || Array.isArray(item.changes))) {
    return "update_config에는 changes 객체가 필요합니다.";
  }
  if (action === "update_chat_vars" && !item.set && !item.remove) {
    return "update_chat_vars에는 set 또는 remove가 필요합니다.";
  }
  return null;
}

export function parseProposals(rawText: string): {
  prose: string;
  proposals: HelperProposal[];
  parseErrors: Array<{ raw: string; error: string }>;
} {
  const { prose, blocks } = extractProposalBlocks(rawText);
  const proposals: HelperProposal[] = [];
  const parseErrors: Array<{ raw: string; error: string }> = [];

  for (const rawBlock of blocks) {
    try {
      const items = parseProposalPayload(rawBlock);
      for (const item of items) {
        const err = validateProposal(item);
        if (err) {
          parseErrors.push({ raw: rawBlock, error: err });
        } else {
          proposals.push(item as HelperProposal);
        }
      }
    } catch (err) {
      parseErrors.push({
        raw: rawBlock,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { prose, proposals, parseErrors };
}
