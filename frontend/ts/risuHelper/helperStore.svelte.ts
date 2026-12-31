/**
 * RisuHelper Native Integration — Reactive Svelte 5 Store & Controller
 * Manages panel open/dock state, settings persistence, multi-session chat history,
 * proposal application, Undo history, and chat input fill bridge.
 */

import { v4 as uuidv4 } from "uuid";
import { risuHelperBridge } from "./state.svelte";
import { detectNativeContext } from "./contextDetector";
import {
  compactHelperHistory,
  measureUncompactedHistory,
  runHelperAgentLoop,
  shouldAutoCompactHistory,
} from "./llm";
import { NativeHelperAdapter } from "./nativeAdapter";
import {
  DEFAULT_HELPER_SETTINGS,
  HELPER_CHATS_STORAGE_KEY,
  HELPER_SETTINGS_STORAGE_KEY,
  type HelperChatSession,
  type HelperContext,
  type HelperMessage,
  type HelperSettings,
  type HelperSnapshot,
  type HelperTarget,
  type ProposalItemState,
} from "./types";

const MAX_SAVED_SESSIONS = 30;
const DEFAULT_CHAT_TITLE = "새 채팅";

function loadSavedSettings(): HelperSettings {
  if (typeof localStorage === "undefined") return { ...DEFAULT_HELPER_SETTINGS };
  try {
    const raw = localStorage.getItem(HELPER_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_HELPER_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_HELPER_SETTINGS,
      ...(parsed && typeof parsed === "object" ? parsed : {}),
    };
  } catch {
    return { ...DEFAULT_HELPER_SETTINGS };
  }
}

function saveSettingsToStorage(settings: HelperSettings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(HELPER_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore quota errors
  }
}

function createEmptySession(): HelperChatSession {
  const now = Date.now();
  return {
    id: uuidv4(),
    title: DEFAULT_CHAT_TITLE,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

function makeTitleFromMessage(text: string): string {
  const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!singleLine) return DEFAULT_CHAT_TITLE;
  return singleLine.length > 28 ? singleLine.slice(0, 28) + "…" : singleLine;
}

/**
 * Strips transient streaming state & oversized before/after raw copies before persisting
 * so localStorage stays compact on low-RAM Android devices.
 */
function sanitizeSessionForStorage(session: HelperChatSession): HelperChatSession {
  return {
    id: session.id,
    title: session.title || DEFAULT_CHAT_TITLE,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messages: (session.messages ?? [])
      .filter((m) => !m.streaming)
      .map((m) => ({
        id: m.id,
        role: m.role,
        kind: m.kind,
        compactedCount: m.compactedCount,
        content: m.content,
        rawText: m.rawText,
        error: m.error,
        retryInput: m.retryInput,
        parseErrors: m.parseErrors,
        loopMeta: m.loopMeta,
        proposals: (m.proposals ?? []).map((p) => ({
          ...p,
          // Undo closures are in-memory only; clear stale undoId across reloads
          undoId: undefined,
          preview: {
            ...p.preview,
            beforeText: undefined,
            afterText: undefined,
            diffLines: p.preview.diffLines?.slice(0, 120),
          },
        })),
      })),
  };
}

function loadSavedSessions(): { sessions: HelperChatSession[]; activeId: string } {
  if (typeof localStorage === "undefined") {
    const initial = createEmptySession();
    return { sessions: [initial], activeId: initial.id };
  }
  try {
    const raw = localStorage.getItem(HELPER_CHATS_STORAGE_KEY);
    if (!raw) {
      const initial = createEmptySession();
      return { sessions: [initial], activeId: initial.id };
    }
    const parsed = JSON.parse(raw) as { sessions?: HelperChatSession[]; activeId?: string };
    const list = Array.isArray(parsed?.sessions)
      ? parsed.sessions.filter((s) => s && typeof s.id === "string" && Array.isArray(s.messages))
      : [];
    if (list.length === 0) {
      const initial = createEmptySession();
      return { sessions: [initial], activeId: initial.id };
    }
    const activeId =
      typeof parsed.activeId === "string" && list.some((s) => s.id === parsed.activeId)
        ? parsed.activeId
        : list[0].id;
    return { sessions: list.slice(0, MAX_SAVED_SESSIONS), activeId };
  } catch {
    const initial = createEmptySession();
    return { sessions: [initial], activeId: initial.id };
  }
}

function saveSessionsToStorage(sessions: HelperChatSession[], activeId: string): void {
  if (typeof localStorage === "undefined") return;
  let list = sessions.slice(0, MAX_SAVED_SESSIONS).map(sanitizeSessionForStorage);
  while (list.length > 0) {
    try {
      localStorage.setItem(HELPER_CHATS_STORAGE_KEY, JSON.stringify({ sessions: list, activeId }));
      return;
    } catch {
      // Evict oldest non-active session if quota is tight
      if (list.length <= 1) return;
      const dropIdx = list.findLastIndex((s) => s.id !== activeId);
      if (dropIdx === -1) return;
      list.splice(dropIdx, 1);
    }
  }
}

class RisuHelperStore {
  get open(): boolean {
    return risuHelperBridge.open;
  }
  set open(value: boolean) {
    risuHelperBridge.open = value;
  }

  settingsOpen = $state(false);
  chatListOpen = $state(false);
  settings = $state<HelperSettings>(loadSavedSettings());
  sessions = $state<HelperChatSession[]>([]);
  activeSessionId = $state("");
  busy = $state(false);
  applyingGroup = $state(false);
  manualTarget = $state<HelperTarget | null>(null);
  context = $state<HelperContext>({
    screen: "unknown",
    targetKind: "general",
    freeTalk: true,
    labelText: "자유대화",
  });
  snapshot = $state<HelperSnapshot | null>(null);
  referenceChatIndex = $state<number | null>(null);
  attachedFetchLog = $state<Record<string, unknown> | null>(null);
  toastText = $state("");
  undoCount = $state(0);

  readonly adapter = new NativeHelperAdapter();
  private abortController: AbortController | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const loaded = loadSavedSessions();
    this.sessions = loaded.sessions;
    this.activeSessionId = loaded.activeId;
    this.adapter.onChatInputFill = (text: string) => {
      risuHelperBridge.pendingChatInput = { nonce: Date.now() + Math.random(), text };
    };
  }

  get activeSession(): HelperChatSession {
    const found = this.sessions.find((s) => s.id === this.activeSessionId);
    if (found) return found;
    if (this.sessions.length > 0) {
      this.activeSessionId = this.sessions[0].id;
      return this.sessions[0];
    }
    const fresh = createEmptySession();
    this.sessions = [fresh];
    this.activeSessionId = fresh.id;
    return fresh;
  }

  get messages(): HelperMessage[] {
    return this.activeSession.messages;
  }

  set messages(next: HelperMessage[]) {
    const cur = this.activeSession;
    cur.messages = next;
    cur.updatedAt = Date.now();
  }

  persistSessions(): void {
    saveSessionsToStorage(this.sessions, this.activeSessionId);
  }

  createNewSession(): void {
    if (this.busy) this.stopGeneration();
    // If current session is already empty, just stay on it and close list
    const cur = this.activeSession;
    if (cur.messages.length === 0) {
      this.chatListOpen = false;
      this.showToast("이미 새 채팅 화면입니다.");
      return;
    }
    const fresh = createEmptySession();
    this.sessions = [fresh, ...this.sessions].slice(0, MAX_SAVED_SESSIONS);
    this.activeSessionId = fresh.id;
    this.chatListOpen = false;
    this.persistSessions();
    this.showToast("새 채팅을 시작했습니다.");
  }

  selectSession(id: string): void {
    if (id === this.activeSessionId) {
      this.chatListOpen = false;
      return;
    }
    if (!this.sessions.some((s) => s.id === id)) return;
    if (this.busy) this.stopGeneration();
    this.activeSessionId = id;
    this.chatListOpen = false;
    this.persistSessions();
  }

  renameSession(id: string, rawTitle: string): void {
    const session = this.sessions.find((s) => s.id === id);
    if (!session) return;
    const title = String(rawTitle ?? "").trim();
    if (!title) return;
    session.title = title.slice(0, 60);
    session.updatedAt = Date.now();
    this.persistSessions();
  }

  deleteSession(id: string): void {
    const idx = this.sessions.findIndex((s) => s.id === id);
    if (idx === -1) return;
    if (id === this.activeSessionId && this.busy) {
      this.stopGeneration();
    }
    const next = this.sessions.filter((s) => s.id !== id);
    if (next.length === 0) {
      const fresh = createEmptySession();
      this.sessions = [fresh];
      this.activeSessionId = fresh.id;
    } else {
      this.sessions = next;
      if (this.activeSessionId === id) {
        this.activeSessionId = next[0].id;
      }
    }
    this.persistSessions();
    this.showToast("채팅을 삭제했습니다.");
  }

  toggleOpen(): void {
    this.open = !this.open;
    if (this.open) {
      void this.refreshContext();
    }
  }

  setOpen(value: boolean): void {
    this.open = value;
    if (value) {
      void this.refreshContext();
    }
  }

  updateSettings(patch: Partial<HelperSettings>): void {
    this.settings = { ...this.settings, ...patch };
    saveSettingsToStorage(this.settings);
  }

  showToast(text: string): void {
    this.toastText = text;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastText = "";
    }, 3200);
  }

  setManualTarget(target: HelperTarget | null): void {
    this.manualTarget = target;
    void this.refreshContext();
  }

  async refreshContext(): Promise<void> {
    const ctx = await detectNativeContext(this.manualTarget);
    this.context = ctx;
    this.snapshot = await this.adapter.readSnapshot(ctx);
    this.undoCount = this.adapter.undoStack.length;
  }

  clearConversation(): void {
    if (this.busy) this.stopGeneration();
    const cur = this.activeSession;
    cur.messages = [];
    cur.title = DEFAULT_CHAT_TITLE;
    cur.updatedAt = Date.now();
    this.persistSessions();
    this.showToast("현재 채팅을 비웠습니다.");
  }

  attachLatestFetchLog(): void {
    const log = this.adapter.getLatestFetchLog();
    if (!log) {
      this.showToast("기록된 최근 요청 로그가 없습니다.");
      return;
    }
    this.attachedFetchLog = log;
    this.showToast("최근 LLM 요청 로그를 1회성 진단 자료로 첨부했습니다.");
  }

  stopGeneration(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  async sendMessage(rawInput: string): Promise<void> {
    const text = String(rawInput ?? "").trim();
    if (!text || this.busy) return;

    await this.refreshContext();
    const session = this.activeSession;
    if (session.messages.length === 0 && session.title === DEFAULT_CHAT_TITLE) {
      session.title = makeTitleFromMessage(text);
    }

    const userMsg: HelperMessage = {
      id: uuidv4(),
      role: "user",
      content: text,
    };
    const assistantId = uuidv4();
    const assistantMsg: HelperMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      streaming: true,
      progressLabel: "문맥 준비 중...",
      activeToolRuns: [],
      retryInput: text,
      proposals: [],
      parseErrors: [],
    };

    const historySnapshot = [...session.messages];
    session.messages = [...session.messages, userMsg, assistantMsg];
    session.updatedAt = Date.now();
    // Move active session to top of the list and persist immediately
    this.sessions = [session, ...this.sessions.filter((s) => s.id !== session.id)];
    this.persistSessions();
    await this.executeAssistantTurn(session, assistantId, historySnapshot, text);
  }

  deleteMessage(msgId: string): void {
    if (this.busy) return;
    const session = this.activeSession;
    const next = session.messages.filter((m) => m.id !== msgId);
    if (next.length === session.messages.length) return;
    session.messages = next;
    session.updatedAt = Date.now();
    this.persistSessions();
    this.showToast("메시지를 삭제했습니다.");
  }

  /**
   * Manually compacts the active session by summarizing all uncompacted messages
   * so subsequent turns only read from the summary onward.
   * 미압축 메시지를 요약하여 활성 세션을 수동으로 압축하고,
   * 이후 턴부터는 요약 이후 대화만 읽도록 함.
   */
  async compactActiveSession(): Promise<boolean> {
    if (this.busy) return false;
    const session = this.activeSession;
    const measured = measureUncompactedHistory(session.messages);
    if (measured.messageCount < 2) {
      this.showToast("압축할 이전 대화가 부족합니다.");
      return false;
    }

    this.busy = true;
    const ac = new AbortController();
    this.abortController = ac;
    const compactId = uuidv4();
    const pendingMsg: HelperMessage = {
      id: compactId,
      role: "assistant",
      kind: "compaction",
      content: "",
      streaming: true,
      progressLabel: `이전 대화 ${measured.messageCount}개 메시지 압축(요약) 중...`,
    };
    const historyToCompact = [...session.messages];
    session.messages = [...session.messages, pendingMsg];

    const updateCompact = (patch: Partial<HelperMessage>) => {
      const idx = session.messages.findIndex((m) => m.id === compactId);
      if (idx !== -1) {
        session.messages[idx] = { ...session.messages[idx], ...patch };
      }
    };

    try {
      const { summary, compactedCount } = await compactHelperHistory({
        history: historyToCompact,
        modelMode: this.settings.modelMode,
        timeoutSeconds: this.settings.timeoutSeconds,
        abortController: ac,
        onChunk: (chunkText) => updateCompact({ content: chunkText }),
      });

      updateCompact({
        streaming: false,
        progressLabel: undefined,
        content: summary,
        compactedCount,
      });
      this.showToast(`이전 대화 ${compactedCount}개 메시지를 요약해 세션을 압축했습니다.`);
      return true;
    } catch (err) {
      // Remove failed/aborted placeholder so session stays clean
      session.messages = session.messages.filter((m) => m.id !== compactId);
      const reason = err instanceof Error ? err.message : String(err);
      this.showToast(`세션 압축 실패: ${reason}`);
      return false;
    } finally {
      this.busy = false;
      this.abortController = null;
      session.updatedAt = Date.now();
      this.persistSessions();
    }
  }

  async retryMessage(msgId: string): Promise<void> {
    if (this.busy) return;
    const session = this.activeSession;
    const idx = session.messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const targetMsg = session.messages[idx];
    if (targetMsg.role !== "assistant" || targetMsg.kind === "compaction") return;

    // Resolve the prompt from retryInput or the preceding user message
    let promptText = targetMsg.retryInput || "";
    let historyEndIdx = idx;
    if (!promptText) {
      for (let i = idx - 1; i >= 0; i--) {
        if (session.messages[i].role === "user") {
          promptText = session.messages[i].content;
          historyEndIdx = i;
          break;
        }
      }
    } else if (idx > 0 && session.messages[idx - 1].role === "user") {
      historyEndIdx = idx - 1;
    }

    if (!promptText.trim()) {
      this.showToast("재시도할 원본 질문을 찾을 수 없습니다.");
      return;
    }

    await this.refreshContext();
    const historySnapshot = session.messages.slice(0, historyEndIdx);
    session.messages[idx] = {
      ...targetMsg,
      content: "",
      rawText: undefined,
      error: undefined,
      streaming: true,
      progressLabel: "재시도 중...",
      activeToolRuns: [],
      proposals: [],
      parseErrors: [],
      loopMeta: undefined,
      retryInput: promptText,
    };

    await this.executeAssistantTurn(session, msgId, historySnapshot, promptText);
  }

  /**
   * Automatically compacts the session before sending the next turn when thresholds are exceeded.
   * 기준치를 초과한 경우 다음 턴 전송 전에 세션을 자동으로 압축함.
   */
  private async maybeAutoCompactHistory(
    session: HelperChatSession,
    assistantId: string,
    historySnapshot: HelperMessage[],
    ac: AbortController,
    onProgress: (label: string) => void,
  ): Promise<HelperMessage[]> {
    const shouldCompact = shouldAutoCompactHistory(historySnapshot, {
      autoCompact: this.settings.autoCompact,
      compactThresholdChars: this.settings.compactThresholdChars,
      maxHistoryTurns: this.settings.maxHistoryTurns,
    });
    if (!shouldCompact) return historySnapshot;

    onProgress("대화가 길어 세션을 자동 압축(요약)하는 중...");
    try {
      const { summary, compactedCount } = await compactHelperHistory({
        history: historySnapshot,
        modelMode: this.settings.modelMode,
        timeoutSeconds: this.settings.timeoutSeconds,
        abortController: ac,
      });
      const compactionMsg: HelperMessage = {
        id: uuidv4(),
        role: "assistant",
        kind: "compaction",
        compactedCount,
        content: summary,
      };
      const aIdx = session.messages.findIndex((m) => m.id === assistantId);
      const insertAt =
        aIdx > 0 && session.messages[aIdx - 1]?.role === "user" ? aIdx - 1 : Math.max(0, aIdx);
      session.messages = [
        ...session.messages.slice(0, insertAt),
        compactionMsg,
        ...session.messages.slice(insertAt),
      ];
      this.persistSessions();
      this.showToast(`이전 대화 ${compactedCount}개 메시지를 자동 압축했습니다.`);
      return [...historySnapshot, compactionMsg];
    } catch (compactErr) {
      if (ac.signal.aborted) {
        throw compactErr;
      }
      this.showToast("세션 자동 압축에 실패해 기존 최근 대화로 계속 진행합니다.");
      return historySnapshot;
    }
  }

  private async executeAssistantTurn(
    session: HelperChatSession,
    assistantId: string,
    historySnapshot: HelperMessage[],
    userInput: string,
  ): Promise<void> {
    this.busy = true;
    const ac = new AbortController();
    this.abortController = ac;

    const updateAssistant = (patch: Partial<HelperMessage>) => {
      const idx = session.messages.findIndex((m) => m.id === assistantId);
      if (idx !== -1) {
        session.messages[idx] = { ...session.messages[idx], ...patch };
      }
    };

    try {
      const effectiveHistory = await this.maybeAutoCompactHistory(
        session,
        assistantId,
        historySnapshot,
        ac,
        (label) => updateAssistant({ progressLabel: label }),
      );

      const extraContext = await this.adapter.buildExtraContext(this.context, this.settings, {
        referenceChatIndex: this.referenceChatIndex,
        attachedFetchLog: this.attachedFetchLog,
      });
      if (this.attachedFetchLog) {
        this.attachedFetchLog = null;
      }

      const result = await runHelperAgentLoop({
        adapter: this.adapter,
        context: this.context,
        snapshot: this.snapshot,
        extraContext,
        history: effectiveHistory,
        userInput,
        modelMode: this.settings.modelMode,
        timeoutSeconds: this.settings.timeoutSeconds,
        maxCalls: this.settings.maxLlmCalls,
        maxHistoryTurns: this.settings.maxHistoryTurns,
        maxContentChars: this.settings.maxContentChars,
        allowFetchLog: this.settings.allowFetchLogTool,
        abortController: ac,
        onProgress: (label) => updateAssistant({ progressLabel: label }),
        onChunk: (chunkText) => updateAssistant({ content: chunkText }),
        onToolRunsChange: (runs) => updateAssistant({ activeToolRuns: runs }),
      });

      updateAssistant({
        streaming: false,
        activeToolRuns: undefined,
        content: result.prose || (result.proposals.length > 0 ? "아래 제안 카드를 검토한 뒤 적용해 주세요." : result.rawText),
        rawText: result.rawText,
        proposals: result.proposals,
        parseErrors: result.parseErrors,
        loopMeta: result.loopMeta,
      });
    } catch (err) {
      updateAssistant({
        streaming: false,
        activeToolRuns: undefined,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.busy = false;
      this.abortController = null;
      session.updatedAt = Date.now();
      this.persistSessions();
      this.undoCount = this.adapter.undoStack.length;
    }
  }

  async applyProposal(msgId: string, itemId: string): Promise<void> {
    const msg = this.messages.find((m) => m.id === msgId);
    const item = msg?.proposals?.find((p) => p.id === itemId);
    if (!msg || !item) return;

    const res = await this.adapter.applyProposal(item.proposal, item.pinnedTarget, {
      maxContentChars: this.settings.maxContentChars,
    });
    if (res.ok) {
      item.status = "applied";
      item.undoId = res.undoId;
      item.statusMessage = res.summary;
      this.showToast(res.summary);
      await this.refreshContext();
    } else {
      item.status = "error";
      item.statusMessage = res.error || "적용 실패";
      this.showToast(`적용 실패: ${item.statusMessage}`);
    }
    this.persistSessions();
    this.undoCount = this.adapter.undoStack.length;
  }

  async undoProposal(msgId: string, itemId: string): Promise<void> {
    const msg = this.messages.find((m) => m.id === msgId);
    const item = msg?.proposals?.find((p) => p.id === itemId);
    if (!msg || !item?.undoId) return;

    const res = await this.adapter.undoById(item.undoId);
    if (res.ok) {
      item.status = "undone";
      item.undoId = undefined;
      item.statusMessage = `되돌림 완료 (${res.label || ""})`;
      this.showToast("변경 사항을 되돌렸습니다.");
      await this.refreshContext();
    } else {
      this.showToast(res.error || "되돌리기 실패");
    }
    this.persistSessions();
    this.undoCount = this.adapter.undoStack.length;
  }

  async applyAllProposals(msgId: string): Promise<void> {
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg?.proposals?.length || this.applyingGroup) return;

    this.applyingGroup = true;
    const groupId = uuidv4();
    let appliedCount = 0;

    try {
      for (const item of msg.proposals) {
        if (item.status !== "pending" || !item.preview.ok || item.preview.noOp) continue;
        if (item.preview.destructive && !item.confirmed) continue;
        const res = await this.adapter.applyProposal(item.proposal, item.pinnedTarget, {
          groupId,
          maxContentChars: this.settings.maxContentChars,
        });
        if (res.ok) {
          item.status = "applied";
          item.undoId = res.undoId;
          item.statusMessage = res.summary;
          appliedCount++;
        } else {
          item.status = "error";
          item.statusMessage = res.error || "적용 실패";
        }
      }
      if (appliedCount > 0) {
        msg.groupId = groupId;
        this.showToast(`제안 ${appliedCount}건을 일괄 적용했습니다.`);
        await this.refreshContext();
      }
    } finally {
      this.applyingGroup = false;
      this.persistSessions();
      this.undoCount = this.adapter.undoStack.length;
    }
  }

  async undoProposalGroup(msgId: string): Promise<void> {
    const msg = this.messages.find((m) => m.id === msgId);
    if (!msg?.groupId) return;
    const res = await this.adapter.undoGroup(msg.groupId);
    if (res.ok) {
      for (const item of msg.proposals ?? []) {
        if (item.status === "applied") {
          item.status = "undone";
          item.undoId = undefined;
        }
      }
      msg.groupId = undefined;
      this.showToast(`묶음 적용 ${res.count}건을 모두 되돌렸습니다.`);
      await this.refreshContext();
    } else {
      this.showToast(res.error || "묶음 되돌리기 실패");
    }
    this.persistSessions();
    this.undoCount = this.adapter.undoStack.length;
  }

  async undoLatest(): Promise<void> {
    const latest = this.adapter.undoStack[0];
    if (!latest) {
      this.showToast("되돌릴 변경 기록이 없습니다.");
      return;
    }
    const res = await this.adapter.undoById(latest.id);
    if (res.ok) {
      this.showToast(`되돌림: ${res.label}`);
      await this.refreshContext();
    } else {
      this.showToast(res.error || "되돌리기 실패");
    }
    this.undoCount = this.adapter.undoStack.length;
  }

  async runWorkspaceAudit(): Promise<void> {
    const res = await this.adapter.auditWorkspace();
    if (!res.ok) {
      this.showToast(res.error || "건강검진 실행 실패");
      return;
    }
    const session = this.activeSession;
    if (session.messages.length === 0 && session.title === DEFAULT_CHAT_TITLE) {
      session.title = "워크스페이스 건강검진";
    }
    if (res.healthy) {
      this.messages = [
        ...this.messages,
        {
          id: uuidv4(),
          role: "assistant",
          content: "🩺 **워크스페이스 건강검진 완료**: 이상 항목이 발견되지 않았습니다 (오류 0건 · 경고 0건).",
          proposals: [],
        },
      ];
      this.showToast("건강검진 완료: 이상 없음");
    } else {
      const lines = res.findings.map(
        (f) => `- [${f.severity === "error" ? "오류" : "경고"}] **${f.location}**: ${f.message}`,
      );
      this.messages = [
        ...this.messages,
        {
          id: uuidv4(),
          role: "assistant",
          content:
            `🩺 **워크스페이스 건강검진 결과** (오류 ${res.errorCount}건 · 경고 ${res.warnCount}건)\n\n` +
            lines.join("\n") +
            '\n\n자동 수리가 필요하면 `"워크스페이스 수리 카드로 고쳐 줘"`라고 요청하세요.',
          proposals: [],
        },
      ];
      this.showToast(`건강검진 완료: 오류 ${res.errorCount} · 경고 ${res.warnCount}`);
    }
    this.persistSessions();
  }

  async recoverOrphanedLorebooks(): Promise<void> {
    const target = this.snapshot?.orphanedLoreTarget || this.snapshot?.target;
    if (!target) return;
    try {
      const res = await this.adapter.recoverOrphanedLorebooks(target);
      this.showToast(res.summary);
      await this.refreshContext();
    } catch (err) {
      this.showToast(`복구 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export const risuHelperStore = new RisuHelperStore();
export type { ProposalItemState };
