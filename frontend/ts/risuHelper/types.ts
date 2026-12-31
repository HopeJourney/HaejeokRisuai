/**
 * RisuHelper Native Integration — Core Types & Constants
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only, https://github.com/magarindev-ctrl/Risuhelper)
 * for HaejeokRisuai native domain stores.
 */

export const RISU_HELPER_VERSION = "1.0.0-native";
export const HELPER_SETTINGS_STORAGE_KEY = "risu_helper_settings_v1";
export const HELPER_CHATS_STORAGE_KEY = "risu_helper_chats_v1";

export const DEFAULT_MAX_CONTENT_CHARS = 60000;
export const DEFAULT_GHOSTWRITE_CHAT_CHARS = 10000;
export const DEFAULT_GHOSTWRITE_MAX_MESSAGES = 12;
export const MAX_CONTENT_CHAR_OPTIONS = [24000, 60000, 120000, 300000] as const;
export const DEFAULT_COMPACT_THRESHOLD_CHARS = 24000;
export const COMPACT_THRESHOLD_CHAR_OPTIONS = [12000, 24000, 48000, 80000] as const;

export const ALLOWED_CONFIG_KEYS = [
  "temperature",
  "maxContext",
  "maxResponse",
  "frequencyPenalty",
  "PresensePenalty",
  "theme",
  "textTheme",
  "lineHeight",
  "seperateModelsForAxModels",
  "seperateModels",
  "customCSS",
  "guiHTML",
  "colorSchemeName",
  "enabledModules",
  "moduleIntergration",
  "selectedPersona",
] as const;

export type AllowedConfigKey = (typeof ALLOWED_CONFIG_KEYS)[number];

export const CONFIG_KEY_TYPES: Record<AllowedConfigKey, "number" | "string" | "boolean" | "object" | "array"> = {
  temperature: "number",
  maxContext: "number",
  maxResponse: "number",
  frequencyPenalty: "number",
  PresensePenalty: "number",
  theme: "string",
  textTheme: "string",
  lineHeight: "number",
  seperateModelsForAxModels: "boolean",
  seperateModels: "object",
  customCSS: "string",
  guiHTML: "string",
  colorSchemeName: "string",
  enabledModules: "array",
  moduleIntergration: "string",
  selectedPersona: "number",
};

export interface FieldMeta {
  label: string;
  path: string;
  multiline: boolean;
}

export const CHAR_FIELD_META: Record<string, FieldMeta> = {
  name: { label: "캐릭터 이름", path: "char.name", multiline: false },
  nickname: { label: "캐릭터 닉네임 (Nickname)", path: "char.nickname", multiline: false },
  desc: { label: "캐릭터 설명 (Description)", path: "char.desc", multiline: true },
  additionalText: { label: "추가 디스크립션 (Additional Description)", path: "char.additionalText", multiline: true },
  firstMessage: { label: "첫 메시지 (First Message)", path: "char.firstMessage", multiline: true },
  creatorNotes: { label: "제작자 코멘트 (Creator Notes)", path: "char.creatorNotes", multiline: true },
  systemPrompt: { label: "시스템 프롬프트 (System Prompt)", path: "char.systemPrompt", multiline: true },
  replaceGlobalNote: { label: "글로벌 노트 덮어쓰기 (Replace Global Note)", path: "char.replaceGlobalNote", multiline: true },
  postHistoryInstructions: { label: "히스토리 이후 지시 (Post-History)", path: "char.postHistoryInstructions", multiline: true },
  exampleMessage: { label: "예시 대화 (Example Message)", path: "char.exampleMessage", multiline: true },
  personality: { label: "성격 (Personality)", path: "char.personality", multiline: true },
  scenario: { label: "시나리오 (Scenario)", path: "char.scenario", multiline: true },
  defaultVariables: { label: "기본 변수 (Default Variables)", path: "char.defaultVariables", multiline: true },
  translatorNote: { label: "번역가의 노트 (Translator Note)", path: "char.translatorNote", multiline: true },
  customModuleToggle: { label: "캐릭터 커스텀 토글 (Custom Toggle)", path: "char.customModuleToggle", multiline: true },
  depthPrompt: { label: "깊이 프롬프트 (Depth Prompt)", path: "char.depth_prompt.prompt", multiline: true },
  backgroundHTML: { label: "백그라운드 임베딩 (Background HTML)", path: "char.backgroundHTML", multiline: true },
  virtualscript: { label: "캐릭터 스크립트 (virtualscript)", path: "char.virtualscript", multiline: true },
};

export const MODULE_FIELD_META: Record<string, FieldMeta> = {
  backgroundEmbedding: { label: "모듈 · 백그라운드 임베딩 (HTML)", path: "module.backgroundEmbedding", multiline: true },
  customModuleToggle: { label: "모듈 · 커스텀 토글", path: "module.customModuleToggle", multiline: true },
  description: { label: "모듈 · 설명", path: "module.description", multiline: true },
  name: { label: "모듈 · 이름", path: "module.name", multiline: false },
  namespace: { label: "모듈 · 네임스페이스", path: "module.namespace", multiline: false },
};

export const ALLOWED_CHAR_FIELDS = Object.keys(CHAR_FIELD_META);
export const ALLOWED_MODULE_FIELDS = Object.keys(MODULE_FIELD_META);
export const ALLOWED_LORE_TEXT_FIELDS = ["comment", "key", "secondkey", "content", "insertorder"] as const;
export const ALLOWED_PERSONA_TEXT_FIELDS = ["name", "note", "personaPrompt"] as const;

export type HelperScreen =
  | "character"
  | "lorebook"
  | "scripts"
  | "persona"
  | "module"
  | "settings"
  | "chat"
  | "unknown";

export const SCREEN_LABELS: Record<HelperScreen, string> = {
  character: "캐릭터 설정",
  lorebook: "로어북",
  scripts: "스크립트 (정규식 · Lua)",
  persona: "페르소나",
  module: "모듈",
  settings: "설정 / 컨피그",
  chat: "채팅 화면",
  unknown: "일반 / 수동 선택",
};

export type HelperTargetKind =
  | "general"
  | "char_field"
  | "char_alt_greeting"
  | "char_lorebook"
  | "chat_lorebook"
  | "module_lorebook"
  | "char_lua"
  | "module_lua"
  | "char_regex"
  | "module_regex"
  | "module_field"
  | "persona"
  | "chat_note"
  | "chat_input"
  | "config";

export interface HelperTarget {
  targetKind: HelperTargetKind;
  fieldKey?: string;
  loreScope?: "character" | "chat" | "module";
  loreIndex?: number | null;
  regexIndex?: number | null;
  personaIndex?: number | null;
  moduleIndex?: number | null;
  moduleId?: string | null;
  greetingIndex?: number | null;
}

export interface HelperContext extends HelperTarget {
  screen: HelperScreen;
  labelText: string;
  freeTalk?: boolean;
  screenHint?: string;
  warnings?: string[];
}

export interface HelperSnapshot {
  ok: boolean;
  reason?: string;
  label: string;
  content: string;
  target: HelperTarget;
  orphanedLoreCount?: number;
  orphanedLoreScopeLabel?: string;
  orphanedLoreTarget?: HelperTarget;
  chatContext?: ActiveChatContext | null;
  charId?: string | null;
  chatId?: string | null;
}

export interface ActiveChatContext {
  chatName: string;
  messageCount: number;
  activeGreeting: string;
  authorNote: string;
  variables: Array<{ name: string; value: string }>;
  variablesOmitted: number;
  memorySummaries: string[];
  memoryTruncated: boolean;
  transcript: Array<{ n: number; role: string; text: string; truncated?: boolean }>;
  omittedMessages: number;
}

export type HelperActionType =
  | "patch_text"
  | "replace_text"
  | "create_lorebook"
  | "update_lorebook"
  | "organize_lorebook"
  | "delete_lorebook"
  | "update_lua"
  | "upsert_regex"
  | "delete_regex"
  | "create_persona"
  | "update_persona"
  | "delete_persona"
  | "update_config"
  | "update_field"
  | "update_greeting"
  | "create_greeting"
  | "delete_greeting"
  | "import_chat"
  | "create_chat"
  | "update_chat_vars"
  | "create_module"
  | "create_character"
  | "update_char_settings"
  | "port_from_character"
  | "update_theme"
  | "repair_workspace"
  | "manage_chat_messages"
  | "update_memory"
  | "organize_chat_folders"
  | "organize_character_folders"
  | "update_group_chat";

export const ACTION_LABELS: Record<HelperActionType, string> = {
  patch_text: "부분 편집",
  replace_text: "전체 덮어쓰기",
  create_lorebook: "새 로어북 생성",
  update_lorebook: "로어북 수정",
  organize_lorebook: "로어북 폴더 정리",
  delete_lorebook: "로어북 삭제",
  update_lua: "Lua 스크립트 수정",
  upsert_regex: "정규식 저장",
  delete_regex: "정규식 삭제",
  create_persona: "새 페르소나 생성",
  update_persona: "페르소나 수정",
  delete_persona: "페르소나 삭제",
  update_config: "설정 변경",
  update_field: "캐릭터 필드 수정",
  update_greeting: "첫 메시지 수정",
  create_greeting: "추가 첫 메시지 생성",
  delete_greeting: "추가 첫 메시지 삭제",
  import_chat: "채팅 이사",
  create_chat: "새 채팅 생성",
  update_chat_vars: "채팅 변수 편집",
  create_module: "새 모듈 생성",
  create_character: "새 캐릭터 생성",
  update_char_settings: "캐릭터 고급 설정",
  port_from_character: "캐릭터 교차 포팅",
  update_theme: "테마 · 스타일 변경",
  repair_workspace: "워크스페이스 수리",
  manage_chat_messages: "채팅 메시지 관리",
  update_memory: "메모리 요약 편집",
  organize_chat_folders: "채팅 폴더 정리",
  organize_character_folders: "캐릭터 폴더 정리",
  update_group_chat: "그룹챗 설정",
};

export interface TextEdit {
  before: string;
  after: string;
}

export interface HelperProposal {
  action: HelperActionType;
  title?: string;
  summary?: string;
  [key: string]: unknown;
}

export interface MetaChangeRow {
  key?: string;
  label: string;
  before: string;
  after: string;
}

export interface DiffLine {
  type: "same" | "add" | "del";
  text: string;
}

export interface HelperPreview {
  ok: boolean;
  error?: string;
  targetLabel?: string;
  beforeText?: string;
  afterText?: string;
  diffLines?: DiffLine[];
  addedLines?: number;
  removedLines?: number;
  metaChanges?: MetaChangeRow[];
  warnings?: string[];
  destructive?: boolean;
  target?: HelperTarget;
  noOp?: boolean;
}

export interface ProposalItemState {
  id: string;
  proposal: HelperProposal;
  preview: HelperPreview;
  pinnedTarget: HelperTarget;
  status: "pending" | "applied" | "undone" | "error";
  statusMessage?: string;
  undoId?: string;
  confirmed?: boolean;
}

export interface HelperToolCall {
  tool: string;
  args: Record<string, unknown>;
}

export interface HelperToolRun {
  call: number;
  tool: string;
  label: string;
  detail?: string;
  status?: "running" | "ok" | "error";
  ok: boolean;
  error?: string;
}

export interface HelperLoopMeta {
  callsUsed: number;
  maxCalls: number;
  totalPromptChars: number;
  toolRuns: HelperToolRun[];
  repairedCount: number;
  repairHistory: Array<{ call: number; reasons: string[] }>;
}

export interface HelperMessage {
  id: string;
  role: "user" | "assistant";
  kind?: "chat" | "compaction";
  compactedCount?: number;
  content: string;
  rawText?: string;
  streaming?: boolean;
  progressLabel?: string;
  activeToolRuns?: HelperToolRun[];
  error?: string;
  retryInput?: string;
  rawView?: boolean;
  proposals?: ProposalItemState[];
  parseErrors?: Array<{ raw: string; error: string }>;
  loopMeta?: HelperLoopMeta;
  groupId?: string;
}

export interface HelperChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: HelperMessage[];
}

export type HelperModelMode = "model" | "submodel";

export interface HelperSettings {
  modelMode: HelperModelMode;
  timeoutSeconds: number;
  maxLlmCalls: number;
  maxHistoryTurns: number;
  maxContentChars: number;
  autoCompact: boolean;
  compactThresholdChars: number;
  dockWidth: number;
  wideMode: boolean;
  includeCharSummary: boolean;
  includeLoreSummary: boolean;
  includeConfigSummary: boolean;
  allowFetchLogTool: boolean;
}

export const DEFAULT_HELPER_SETTINGS: HelperSettings = {
  modelMode: "model",
  timeoutSeconds: 120,
  maxLlmCalls: 3,
  maxHistoryTurns: 12,
  maxContentChars: DEFAULT_MAX_CONTENT_CHARS,
  autoCompact: true,
  compactThresholdChars: DEFAULT_COMPACT_THRESHOLD_CHARS,
  dockWidth: 420,
  wideMode: false,
  includeCharSummary: true,
  includeLoreSummary: true,
  includeConfigSummary: false,
  allowFetchLogTool: false,
};

export interface UndoEntry {
  id: string;
  groupId?: string;
  label: string;
  timestamp: number;
  restore: () => Promise<void>;
}

export interface AuditFinding {
  severity: "error" | "warn";
  location: string;
  message: string;
  code?: string;
}

export interface AuditResult {
  ok: boolean;
  healthy: boolean;
  errorCount: number;
  warnCount: number;
  findings: AuditFinding[];
  error?: string;
}
