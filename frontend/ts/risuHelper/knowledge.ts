/**
 * RisuHelper Native Integration — Built-in RisuAI Knowledge Base & Skill Router
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import type { HelperContext, HelperSnapshot } from "./types";

export interface SkillSection {
  id: string;
  label: string;
  knowledge: string;
  schemas: string[];
  rules: string[];
  includeRawDelimiters?: boolean;
}

export const KNOWLEDGE_SECTIONS: Record<string, SkillSection> = {
  core: {
    id: "core",
    label: "기본 구조 · 텍스트 편집",
    knowledge: `[HaejeokRisuai / RisuAI 기본 구조]
- RisuAI는 캐릭터 카드(CCv2/CCv3), 로어북, 모듈(.risum), 페르소나, 정규식(customscript), Lua 트리거 스크립트, 프롬프트 템플릿을 조합해 LLM에 요청하는 롤플레이 클라이언트입니다.
- 현재 환경은 HaejeokRisuai 공식 내장 RisuHelper로, 내부 도메인 스토어(characterStore, moduleStore, personaStore, settingsStore)에 직접 연동됩니다.`,
    schemas: [
      `- 부분 편집: {"action":"patch_text","title":"...","edits":[{"before":"원문 그대로","after":"바꿀 내용"}]}`,
      `- 전체 덮어쓰기: {"action":"replace_text","title":"...","content":"새 전체 텍스트"}`,
    ],
    rules: [
      "기존 긴 텍스트를 고칠 때는 전체 덮어쓰기보다 patch_text(부분 편집)를 우선 사용하세요. before는 원문과 1글자도 틀리지 않게 일치시켜야 합니다.",
    ],
    includeRawDelimiters: true,
  },

  character: {
    id: "character",
    label: "캐릭터 설정 · 첫 메시지 · 교차 포팅",
    knowledge: `[캐릭터 설정 필드 가이드]
- desc (설명) / additionalText (추가 디스크립션): 캐릭터의 외형·성격·세계관·관계·말투를 담는 메인 프롬프트.
- firstMessage (첫 메시지) / alternateGreetings (추가 첫 메시지): 대화 시작 시 AI의 첫 출력.
- systemPrompt / replaceGlobalNote / postHistoryInstructions / depthPrompt: 시스템/노트/깊이 프롬프트.
- defaultVariables / customModuleToggle / backgroundHTML / creatorNotes / translatorNote / nickname.`,
    schemas: [
      `- 캐릭터 필드 수정: {"action":"update_field","title":"...","field":"desc|firstMessage|systemPrompt|...","content":"..."} 또는 edits 배열`,
      `- 첫 메시지 수정: {"action":"update_greeting","title":"...","greetingIndex":-1|0|1...,"content":"..."} 또는 edits 배열`,
      `- 추가 첫 메시지 생성/삭제: {"action":"create_greeting","title":"...","content":"..."} / {"action":"delete_greeting","title":"...","greetingIndex":0}`,
      `- 캐릭터 고급 설정: {"action":"update_char_settings","title":"...","loreSettings":{...},"bias":[["토큰",값]],"tags":["태그"]}`,
      `- 새 캐릭터 생성: {"action":"create_character","title":"...","name":"...","desc":"...","firstMessage":"..."}`,
      `- 캐릭터 폴더 정리: {"action":"organize_character_folders","title":"...","operation":"create_folder|rename_folder|delete_folder|move_characters","name":"폴더명","color":"red|blue|green|...","folderId":"...","folderIndex":0,"charIndices":[0,1]}`,
      `- 캐릭터 교차 포팅: {"action":"port_from_character","title":"...","sourceCharIndex":0,"items":["lorebook","regex","lua","backgroundHTML","defaultVariables"]}`,
    ],
    rules: [
      "캐릭터 필드를 직접 수정할 때는 update_field에 정확한 field 이름을 지정하세요.",
    ],
  },

  lorebook: {
    id: "lorebook",
    label: "로어북 · 폴더 정리",
    knowledge: `[로어북 (Lorebook) 가이드]
- 3가지 스코프: character(char.globalLore), chat(chat.localLore), module(module.lorebook).
- 주요 필드: comment(이름), key(활성화 키워드, 쉼표 구분), secondkey + selective(보조 키), alwaysActive(상시 활성), insertorder(우선순위, 기본 100), useRegex, activationPercent, content(본문).
- 폴더는 mode='folder', key='\\uf000folder:<uuid>'를 사용하므로 폴더 생성/이동은 organize_lorebook 액션을 사용하세요.
- 주요 데코레이터: @@depth N, @@role user|assistant|system, @@dont_activate, @@activate, @@activate_only_after N, @@activate_only_every N.`,
    schemas: [
      `- 새 로어북: {"action":"create_lorebook","title":"...","scope":"character|chat|module","moduleIndex":0,"comment":"이름","key":"키워드","content":"본문","alwaysActive":false,"insertorder":100,"folderName":"폴더명"}`,
      `- 로어북 수정: {"action":"update_lorebook","title":"...","scope":"character|chat|module","loreIndex":0,"comment":"...","key":"...","content":"..."} (또는 edits 배열)`,
      `- 로어북 폴더 정리: {"action":"organize_lorebook","title":"...","scope":"character|chat|module","folderName":"폴더명","createFolder":true,"loreIndices":[0,1]}`,
      `- 로어북 삭제: {"action":"delete_lorebook","title":"...","scope":"character|chat|module","loreIndex":0}`,
    ],
    rules: [
      "로어북 폴더 키를 직접 만들지 말고 organize_lorebook을 사용하세요.",
    ],
  },

  scripts: {
    id: "scripts",
    label: "Lua 트리거 · 정규식 · CBS",
    knowledge: `[RisuAI Lua 트리거 스크립트 가이드]
- 이벤트 훅: onStart(id), onInput(id), onOutput(id), onButtonClick(id, code), listenEdit("editDisplay"|"editInput"|"editOutput"|"editProcess", fn).
- 주요 API: getChatVar/setChatVar/getGlobalVar, getChat/setChat/getChatLength/addChat/removeChat, getName/getDescription/getAuthorsNote/getBackgroundEmbedding/setBackgroundEmbedding, getLoreBooks/upsertLocalLoreBook, LLM/axLLM/simpleLLM, cbs, reloadDisplay, alertNormal/alertInput/alertSelect/alertConfirm.

[정규식 (customscript) 가이드]
- 필드: comment(이름), in(패턴, 슬래시 제외), out(치환문), type("editinput"|"editoutput"|"editprocess"|"editdisplay"), flag("g"|"gi"|"gm"), ableFlag(boolean).

[CBS 핵심 문법]
- {{char}}, {{user}}, {{persona}}, {{getvar::key}}, {{setvar::key::val}}, {{addvar::key::1}}, {{getglobalvar::key}}, {{#if ...}}...{{/if}}, {{#when::...}}...{{/when}}, {{random::A::B}}, {{button::텍스트::코드}}, {{img::에셋}}.`,
    schemas: [
      `- Lua 수정: {"action":"update_lua","title":"...","scope":"character|module","moduleIndex":0,"code":"..."} (또는 edits 배열 / <<<CODE>>> 구분자)`,
      `- 정규식 저장: {"action":"upsert_regex","title":"...","scope":"character|module","regexIndex":0,"comment":"이름","type":"editdisplay","in":"패턴","out":"치환","flag":"g","ableFlag":true}`,
      `- 정규식 삭제: {"action":"delete_regex","title":"...","scope":"character|module","regexIndex":0}`,
    ],
    rules: [
      "Lua/정규식/HTML처럼 이스케이프가 많은 긴 코드는 <<<CODE>>> / <<<IN>>> / <<<OUT>>> / <<<END>>> 원문 구분자 형식을 권장합니다.",
    ],
    includeRawDelimiters: true,
  },

  persona: {
    id: "persona",
    label: "페르소나",
    knowledge: `[페르소나 (Persona) 가이드]
- personaStore.list 배열에 { name, personaPrompt, icon, note, id, largePortrait } 형태로 저장되며 activeIndex가 현재 선택된 페르소나입니다.`,
    schemas: [
      `- 페르소나 생성: {"action":"create_persona","title":"...","name":"이름","personaPrompt":"설명","note":"메모","select":true}`,
      `- 페르소나 수정: {"action":"update_persona","title":"...","personaIndex":0,"name":"...","personaPrompt":"...","note":"..."}`,
      `- 페르소나 삭제: {"action":"delete_persona","title":"...","personaIndex":0}`,
    ],
    rules: [],
  },

  chat: {
    id: "chat",
    label: "채팅 관리 · 변수 · 이사 · 메모리 · 그룹챗",
    knowledge: `[채팅 관리 · 변수 · 이사 가이드]
- 채팅 변수(chat.scriptstate): CBS/Lua는 '$' 접두사($hp 등)를 내부적으로 사용합니다. update_chat_vars의 set/remove에는 '$' 없이 변수명을 적으면 안전하게 반영됩니다.
- 채팅 이사(import_chat) / 새 채팅(create_chat): variables, authorNote, localLore, persona, modules, greeting 항목을 다른 채팅에서 가져올 수 있습니다.
- 채팅 메시지 관리(manage_chat_messages): edit/insert/delete 지원.
- 메모리 요약(update_memory): supaMemoryData / hypaV3Data 요약 텍스트 편집.`,
    schemas: [
      `- 채팅 변수 편집: {"action":"update_chat_vars","title":"...","set":{"hp":"100"},"remove":["old_var"]}`,
      `- 채팅 이사: {"action":"import_chat","title":"...","sourceChatIndex":0,"items":["variables","authorNote","localLore","persona","modules","greeting"]}`,
      `- 새 채팅 생성: {"action":"create_chat","title":"...","name":"채팅 이름","folderId":"(선택)","folderName":"(선택)","importFromChatIndex":0,"items":["variables","authorNote"]}`,
      `- 채팅 메시지 관리: {"action":"manage_chat_messages","title":"...","operation":"edit|insert|delete","messageIndex":0,"role":"user|char","data":"..."}`,
      `- 메모리 요약 편집: {"action":"update_memory","title":"...","target":"supa|hypaV3","content":"...","summaryIndex":0}`,
      `- 채팅 폴더 정리: {"action":"organize_chat_folders","title":"...","operation":"create_folder|rename_folder|delete_folder|move_chats","name":"폴더명","color":"red|blue|green|...","folderId":"...","folderIndex":0,"folderName":"...","chatIndices":[0]}`,
      `- 그룹챗 설정: {"action":"update_group_chat","title":"...","orderByOrder":true,"useCharacterLore":true,"autoMode":false}`,
    ],
    rules: [],
  },

  module: {
    id: "module",
    label: "모듈 생성 · 편집",
    knowledge: `[모듈 (RisuModule) 가이드]
- 모듈은 로어북, 정규식(regex), Lua 트리거(trigger), 백그라운드 임베딩(backgroundEmbedding), 커스텀 토글(customModuleToggle)을 묶어 전역/캐릭터/채팅 단위로 켜고 끌 수 있습니다.`,
    schemas: [
      `- 새 모듈 생성: {"action":"create_module","title":"...","name":"모듈명","description":"설명","namespace":"ns","backgroundEmbedding":"","customModuleToggle":"","enableGlobally":false,"enableInCurrentChat":false}`,
    ],
    rules: [],
  },

  config: {
    id: "config",
    label: "설정 · 테마 · 워크스페이스 수리",
    knowledge: `[설정 · 테마 · 워크스페이스 수리 가이드]
- 설정 키: temperature, maxContext, maxResponse, frequencyPenalty, PresensePenalty, theme, textTheme, lineHeight, customCSS, guiHTML, colorSchemeName, enabledModules, moduleIntergration, selectedPersona.
- 주의: temperature는 RisuAI 내부에서 0~200 정수 스케일(예: 80 = 0.8)을 사용하므로 현재 저장된 값의 스케일을 확인하세요.
- 워크스페이스 수리(repair_workspace): 고아 로어북(존재하지 않는 폴더에 묶여 숨겨진 항목)을 최상위로 복구하고, 잘못된 폴더 키를 정규화합니다.`,
    schemas: [
      `- 설정 변경: {"action":"update_config","title":"...","changes":{"temperature":80,"maxContext":16000}}`,
      `- 테마/스타일 변경: {"action":"update_theme","title":"...","colorSchemeName":"...","textTheme":"...","customCSS":"..."}`,
      `- 워크스페이스 수리: {"action":"repair_workspace","title":"...","operations":["recover_orphaned_lorebooks","fix_folder_keys"]}`,
    ],
    rules: [],
  },
};

export interface QuickPromptChip {
  label: string;
  prompt: string;
}

export function getQuickPromptsForContext(context: HelperContext): QuickPromptChip[] {
  switch (context.targetKind) {
    case "chat_input":
      return [
        { label: "💬 다음 대사 대필", prompt: "현재 대화 흐름에 어울리는 다음 유저 대사·행동을 자연스럽게 대필해서 제안해 줘." },
        { label: "🎭 3가지 선택지", prompt: "현재 상황에서 유저가 할 수 있는 서로 다른 분위기의 행동/대사 선택지 3가지를 제안해 줘." },
        { label: "📝 지금까지 요약", prompt: "현재 채팅의 지금까지 전개와 주요 상태를 깔끔하게 요약해 줘." },
      ];
    case "char_field":
      return [
        { label: "✨ 문장 다듬기", prompt: "현재 캐릭터 필드의 내용을 더 명확하고 토큰 효율적으로 다듬는 부분 편집을 제안해 줘." },
        { label: "🔍 설정 모순 점검", prompt: "현재 캐릭터 설명과 설정에 모순이나 빠진 핵심 요소가 있는지 점검해 줘." },
      ];
    case "char_lorebook":
    case "chat_lorebook":
    case "module_lorebook":
      return [
        { label: "➕ 새 로어북 작성", prompt: "현재 캐릭터 세계관에 어울리는 새 로어북 항목 초안을 만들어 제안해 줘." },
        { label: "🔑 키워드 최적화", prompt: "현재 로어북의 활성화 키워드와 insertorder를 점검하고 개선안을 제안해 줘." },
      ];
    case "char_lua":
    case "module_lua":
      return [
        { label: "🐛 Lua 버그 점검", prompt: "현재 Lua 트리거 스크립트에 문법 오류나 RisuAI API 오용이 있는지 점검해 줘." },
        { label: "📊 상태창 변수 연동", prompt: "채팅 변수(getChatVar/setChatVar)를 안전하게 초기화하고 갱신하는 Lua 패턴을 제안해 줘." },
      ];
    case "char_regex":
    case "module_regex":
      return [
        { label: "🧪 정규식 점검", prompt: "현재 정규식 패턴과 치환문에 오작동이나 성능 저하(과도한 백트래킹) 우려가 있는지 점검해 줘." },
        { label: "🎨 상태창 HTML 정규식", prompt: "출력 텍스트의 특정 태그를 깔끔한 HTML 카드로 바꾸는 editdisplay 정규식을 만들어 줘." },
      ];
    default:
      return [
        { label: "🩺 워크스페이스 건강검진", prompt: "현재 캐릭터와 모듈의 로어북·정규식·스크립트에 문제가 없는지 건강검진 도구를 실행해서 알려 줘." },
        { label: "📚 로어북 추가하기", prompt: "현재 캐릭터에 새로운 로어북 항목을 추가하고 싶어. 어떤 내용을 넣으면 좋을지 안내해 줘." },
        { label: "⚙️ RisuAI 설정 질문", prompt: "로어북 insertorder, CBS 변수, Lua 트리거의 기본 동작 방식을 간단히 알려 줘." },
      ];
  }
}

export function selectSkillIds(
  context: HelperContext,
  snapshot: HelperSnapshot | null,
  userInput: string,
  extraSkillIds: string[] = [],
): string[] {
  const ids = new Set<string>(["core"]);
  const text = `${userInput || ""} ${context.labelText || ""}`.toLowerCase();

  const kind = snapshot?.target?.targetKind || context.targetKind;
  if (kind === "char_field" || kind === "char_alt_greeting") ids.add("character");
  if (kind === "char_lorebook" || kind === "chat_lorebook" || kind === "module_lorebook") ids.add("lorebook");
  if (kind === "char_lua" || kind === "module_lua" || kind === "char_regex" || kind === "module_regex") ids.add("scripts");
  if (kind === "persona") ids.add("persona");
  if (kind === "chat_input" || kind === "chat_note") ids.add("chat");
  if (kind === "module_field" || kind === "module_lorebook" || kind === "module_lua" || kind === "module_regex") ids.add("module");
  if (kind === "config") ids.add("config");

  if (/캐릭터|디스크립션|설명|첫\s*메시지|그리팅|바이어스|포팅|character|greeting|desc|폴더/i.test(text)) ids.add("character");
  if (/로어북|폴더|키워드|lorebook|lore/i.test(text)) ids.add("lorebook");
  if (/lua|루아|트리거|정규식|regex|cbs|상태창|스크립트/i.test(text)) ids.add("scripts");
  if (/페르소나|persona/i.test(text)) ids.add("persona");
  if (/채팅|폴더|변수|이사|메모리|요약|그룹챗|작가의\s*노트|scriptstate|chat|folder|memory/i.test(text)) ids.add("chat");
  if (/모듈|module/i.test(text)) ids.add("module");
  if (/설정|컨피그|온도|토큰|테마|css|수리|건강검진|config|theme|repair|audit/i.test(text)) ids.add("config");

  for (const extra of extraSkillIds) {
    if (KNOWLEDGE_SECTIONS[extra]) ids.add(extra);
  }

  return [...ids];
}

export function buildSkillPromptSections(
  context: HelperContext,
  snapshot: HelperSnapshot | null,
  userInput: string,
  extraSkillIds: string[] = [],
) {
  const activeIds = selectSkillIds(context, snapshot, userInput, extraSkillIds);
  const knowledgeParts: string[] = [];
  const schemas: string[] = [];
  const rules: string[] = [];
  let includeRawDelimiters = false;

  for (const id of activeIds) {
    const sec = KNOWLEDGE_SECTIONS[id];
    if (!sec) continue;
    knowledgeParts.push(sec.knowledge);
    schemas.push(...sec.schemas);
    rules.push(...sec.rules);
    if (sec.includeRawDelimiters) includeRawDelimiters = true;
  }

  const l1Catalog = Object.values(KNOWLEDGE_SECTIONS)
    .filter((s) => !activeIds.includes(s.id))
    .map((s) => ({ id: s.id, label: s.label }));

  return {
    activeIds,
    knowledgeText: knowledgeParts.join("\n\n"),
    schemas,
    rules,
    includeRawDelimiters,
    l1Catalog,
  };
}
