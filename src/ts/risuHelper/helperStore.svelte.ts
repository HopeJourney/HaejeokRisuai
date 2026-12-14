/**
 * RisuHelper Native Integration — Reactive Svelte 5 Store & Controller
 * Manages panel open/dock state, settings persistence, conversation messages,
 * proposal application, Undo history, and chat input fill bridge.
 */

import { v4 as uuidv4 } from "uuid";
import { risuHelperBridge } from "./state.svelte";
import { detectNativeContext } from "./contextDetector";
import { runHelperAgentLoop } from "./llm";
import { NativeHelperAdapter } from "./nativeAdapter";
import {
  DEFAULT_HELPER_SETTINGS,
  HELPER_SETTINGS_STORAGE_KEY,
  type HelperContext,
  type HelperMessage,
  type HelperSettings,
  type HelperSnapshot,
  type HelperTarget,
  type ProposalItemState,
} from "./types";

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

class RisuHelperStore {
  get open(): boolean {
    return risuHelperBridge.open;
  }
  set open(value: boolean) {
    risuHelperBridge.open = value;
  }
  settingsOpen = $state(false);
  settings = $state<HelperSettings>(loadSavedSettings());
  messages = $state<HelperMessage[]>([]);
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
    this.adapter.onChatInputFill = (text: string) => {
      risuHelperBridge.pendingChatInput = { nonce: Date.now() + Math.random(), text };
    };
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
    const ctx = detectNativeContext(this.manualTarget);
    this.context = ctx;
    this.snapshot = await this.adapter.readSnapshot(ctx);
    this.undoCount = this.adapter.undoStack.length;
  }

  clearConversation(): void {
    if (this.busy) this.stopGeneration();
    this.messages = [];
    this.showToast("대화를 초기화했습니다.");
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
      proposals: [],
      parseErrors: [],
    };

    const historySnapshot = [...this.messages];
    this.messages = [...this.messages, userMsg, assistantMsg];
    this.busy = true;

    const ac = new AbortController();
    this.abortController = ac;

    const updateAssistant = (patch: Partial<HelperMessage>) => {
      const idx = this.messages.findIndex((m) => m.id === assistantId);
      if (idx !== -1) {
        this.messages[idx] = { ...this.messages[idx], ...patch };
      }
    };

    try {
      const extraContext = await this.adapter.buildExtraContext(this.context, this.settings, {
        referenceChatIndex: this.referenceChatIndex,
        attachedFetchLog: this.attachedFetchLog,
      });
      // One-shot fetch log attachment clears after sending
      if (this.attachedFetchLog) {
        this.attachedFetchLog = null;
      }

      const result = await runHelperAgentLoop({
        adapter: this.adapter,
        context: this.context,
        snapshot: this.snapshot,
        extraContext,
        history: historySnapshot,
        userInput: text,
        modelMode: this.settings.modelMode,
        timeoutSeconds: this.settings.timeoutSeconds,
        maxCalls: this.settings.maxLlmCalls,
        maxHistoryTurns: this.settings.maxHistoryTurns,
        maxContentChars: this.settings.maxContentChars,
        allowFetchLog: this.settings.allowFetchLogTool,
        abortController: ac,
        onProgress: (label) => updateAssistant({ progressLabel: label }),
        onChunk: (chunkText) => updateAssistant({ content: chunkText }),
      });

      updateAssistant({
        streaming: false,
        content: result.prose || (result.proposals.length > 0 ? "아래 제안 카드를 검토한 뒤 적용해 주세요." : result.rawText),
        rawText: result.rawText,
        proposals: result.proposals,
        parseErrors: result.parseErrors,
        loopMeta: result.loopMeta,
      });
    } catch (err) {
      updateAssistant({
        streaming: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.busy = false;
      this.abortController = null;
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
