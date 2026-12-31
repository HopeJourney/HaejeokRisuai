<script lang="ts">
    import { onMount, tick } from "svelte";
    import {
        SparklesIcon,
        SettingsIcon,
        RotateCcwIcon,
        Trash2Icon,
        XIcon,
        StethoscopeIcon,
        RefreshCwIcon,
        SendIcon,
        SquareIcon,
        CopyIcon,
        Maximize2Icon,
        Minimize2Icon,
        FileSearchIcon,
        CheckCheckIcon,
        MessageSquareIcon,
        PlusIcon,
        WrenchIcon,
        LoaderCircleIcon,
        CheckCircle2Icon,
        XCircleIcon,
        MoreVerticalIcon,
        ArchiveIcon,
    } from "@lucide/svelte";
    import { MobileGUI, SizeStore, selectedCharID, settingsOpen } from "src/ts/core/stores.svelte";
    import { CharConfigSubMenu } from "src/ts/character/stores.svelte";
    import { isCapacitor, isIOS, isMobile } from "src/ts/core/platform";
    import { activeSelection } from "src/ts/storage/sql/activeSelection.svelte";
    import { storageVersion } from "src/ts/storage/sql/storageEvents.svelte";
    import { getSqlStorage } from "src/ts/storage/sql/sqlStorageFactory";
    import type { SqlChatListItem } from "@risuai/storage-core/sqlStorage";
    import { shouldUseRisuHelperOverlay } from "src/ts/risuHelper/state.svelte";
    import { risuHelperStore } from "src/ts/risuHelper/helperStore.svelte";
    import { getQuickPromptsForContext } from "src/ts/risuHelper/knowledge";
    import { CHAR_FIELD_META, type HelperTarget } from "src/ts/risuHelper/types";
    import RisuHelperProposalCard from "./RisuHelperProposalCard.svelte";
    import RisuHelperSettings from "./RisuHelperSettings.svelte";
    import RisuHelperMarkdown from "./RisuHelperMarkdown.svelte";
    import RisuHelperChatList from "./RisuHelperChatList.svelte";

    let inputVal = $state("");
    let chatScrollEl = $state<HTMLDivElement | null>(null);
    let dragging = $state(false);
    let moreMenuOpen = $state(false);
    let vvHeight = $state<number | null>(null);
    let vvTop = $state(0);

    const isAppleTouch = isIOS();
    const isTouchDevice =
        isMobile ||
        isAppleTouch ||
        isCapacitor ||
        (typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)")?.matches));

    const viewportWidth = $derived(
        $SizeStore.w > 0 ? $SizeStore.w : typeof window !== "undefined" ? window.innerWidth : 1024,
    );
    const viewportHeight = $derived(
        $SizeStore.h > 0 ? $SizeStore.h : typeof window !== "undefined" ? window.innerHeight : 800,
    );
    const isKeyboardOpen = $derived(
        isTouchDevice && vvHeight !== null && viewportHeight - vvHeight > 120,
    );
    const isMobileOverlay = $derived(
        shouldUseRisuHelperOverlay(viewportWidth, $MobileGUI, $settingsOpen),
    );
    const maxDockWidth = $derived(
        viewportWidth <= 1024
            ? Math.max(300, Math.floor(viewportWidth * 0.46))
            : Math.max(320, Math.min(760, viewportWidth - 360)),
    );
    const panelWidth = $derived.by(() => {
        const desired =
            risuHelperStore.settings.wideMode && viewportWidth > 1024
                ? Math.min(760, Math.max(480, risuHelperStore.settings.dockWidth + 200))
                : Math.min(640, Math.max(300, risuHelperStore.settings.dockWidth));
        return Math.min(desired, maxDockWidth);
    });
    const effectivePanelWidth = $derived(
        isMobileOverlay ? Math.min(viewportWidth, 520) : panelWidth,
    );
    const isCompactHeader = $derived(effectivePanelWidth < 450);
    const inputFontClass = isAppleTouch ? "text-[16px] leading-snug" : isTouchDevice ? "text-sm leading-snug" : "text-xs";

    const quickPrompts = $derived(getQuickPromptsForContext(risuHelperStore.context));
    let chatList = $state<SqlChatListItem[]>([]);
    let moduleList = $state<Array<{ id: string; name: string }>>([]);

    // Keep context fresh when character / screen changes while panel is open
    $effect(() => {
        const chaId = activeSelection.chaId;
        void $selectedCharID;
        void $settingsOpen;
        void $CharConfigSubMenu;
        void storageVersion.chat;
        void storageVersion.module;
        if (risuHelperStore.open) {
            void risuHelperStore.refreshContext();
            void getSqlStorage().then((sql) => {
                if (chaId) {
                    void sql.chat.list(chaId, { offset: 0, limit: 100 }).then((list) => {
                        chatList = list;
                    }).catch(() => {
                        chatList = [];
                    });
                } else {
                    chatList = [];
                }
                void sql.module.list({ offset: 0, limit: 100 }, "name").then((list) => {
                    moduleList = list.map((m) => ({ id: m.id, name: m.name }));
                }).catch(() => {
                    moduleList = [];
                });
            }).catch(() => {
                chatList = [];
                moduleList = [];
            });
        }
    });

    // Auto-scroll chat to bottom on new messages or keyboard resize
    $effect(() => {
        const len = risuHelperStore.messages.length;
        const lastContent = risuHelperStore.messages[len - 1]?.content?.length ?? 0;
        const kb = isKeyboardOpen;
        void len;
        void lastContent;
        void kb;
        void tick().then(() => {
            if (chatScrollEl) {
                chatScrollEl.scrollTop = chatScrollEl.scrollHeight;
            }
        });
    });

    // Close overflow menu when expanding to full header
    $effect(() => {
        if (!isCompactHeader && moreMenuOpen) {
            moreMenuOpen = false;
        }
    });

    function handleTargetSelect(e: Event) {
        const val = (e.currentTarget as HTMLSelectElement).value;
        if (!val || val === "auto") {
            risuHelperStore.setManualTarget(null);
            return;
        }
        const [kind, sub] = val.split(":");
        let target: HelperTarget = { targetKind: "general" };
        if (kind === "char_field") {
            target = { targetKind: "char_field", fieldKey: sub || "desc" };
        } else if (kind === "chat_input") {
            target = { targetKind: "chat_input", fieldKey: "input" };
        } else if (kind === "chat_note") {
            target = { targetKind: "chat_note", fieldKey: "note" };
        } else if (kind === "char_lua") {
            target = { targetKind: "char_lua" };
        } else if (kind === "char_lorebook") {
            target = { targetKind: "char_lorebook", loreScope: "character" };
        } else if (kind === "persona") {
            target = { targetKind: "persona", fieldKey: "personaPrompt" };
        } else if (kind === "config") {
            target = { targetKind: "config", fieldKey: sub || undefined };
        } else if (kind === "module_lua") {
            target = { targetKind: "module_lua", moduleIndex: Number(sub || 0) };
        }
        risuHelperStore.setManualTarget(target);
    }

    const currentSelectValue = $derived.by(() => {
        const m = risuHelperStore.manualTarget;
        if (!m) return "auto";
        if (m.targetKind === "char_field") return `char_field:${m.fieldKey || "desc"}`;
        if (m.targetKind === "config" && m.fieldKey) return `config:${m.fieldKey}`;
        if (m.targetKind === "module_lua") return `module_lua:${m.moduleIndex ?? 0}`;
        return m.targetKind;
    });

    async function submitInput() {
        const val = inputVal.trim();
        if (!val || risuHelperStore.busy) return;
        inputVal = "";
        await risuHelperStore.sendMessage(val);
    }

    function copyText(text: string) {
        if (navigator?.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).then(() => {
                risuHelperStore.showToast("클립보드에 복사했습니다.");
            });
        }
    }

    function startResize(e: PointerEvent) {
        if (isMobileOverlay) return;
        e.preventDefault();
        dragging = true;
        const startX = e.clientX;
        const startW = panelWidth;
        const dragMax = Math.min(640, Math.max(320, Math.floor(viewportWidth * 0.65)));

        const onMove = (ev: PointerEvent) => {
            const delta = startX - ev.clientX;
            const next = Math.max(300, Math.min(dragMax, startW + delta));
            risuHelperStore.updateSettings({ dockWidth: next, wideMode: false });
        };
        const onUp = () => {
            dragging = false;
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }

    onMount(() => {
        void risuHelperStore.refreshContext();

        const vv = isTouchDevice && typeof window !== "undefined" ? window.visualViewport : null;
        if (!vv) return;

        const updateViewport = () => {
            vvHeight = Math.round(vv.height);
            vvTop = Math.round(vv.offsetTop);
        };
        updateViewport();
        vv.addEventListener("resize", updateViewport);
        vv.addEventListener("scroll", updateViewport);

        return () => {
            vv.removeEventListener("resize", updateViewport);
            vv.removeEventListener("scroll", updateViewport);
        };
    });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<aside
    data-risu-helper-panel="true"
    data-no-swipe="true"
    class={isMobileOverlay
        ? "fixed left-0 right-0 z-[920] flex justify-end bg-black/50 backdrop-blur-[1px] no-gesture overscroll-contain"
        : "relative h-full shrink-0 flex border-l border-darkborderc bg-bgcolor text-textcolor no-gesture"}
    style:top={isMobileOverlay ? (vvHeight !== null ? `${vvTop}px` : "0px") : undefined}
    style:height={isMobileOverlay ? (vvHeight !== null ? `${vvHeight}px` : "100dvh") : undefined}
    style:width={isMobileOverlay ? undefined : `${panelWidth}px`}
    onclick={isMobileOverlay ? () => risuHelperStore.setOpen(false) : undefined}
>
    {#if !isMobileOverlay}
        <div
            class="w-2 h-full cursor-col-resize hover:bg-textcolor/20 transition-colors shrink-0 touch-none {dragging ? 'bg-textcolor/30' : ''}"
            title="드래그하여 너비 조절"
            onpointerdown={startResize}
        ></div>
    {/if}

    <div
        class={isMobileOverlay
            ? "w-full max-w-[520px] h-full min-h-0 flex flex-col bg-bgcolor text-textcolor border-l border-darkborderc shadow-2xl"
            : "flex-1 min-w-0 h-full min-h-0 flex flex-col bg-bgcolor text-textcolor"}
        onclick={(e) => {
            e.stopPropagation();
            if (moreMenuOpen) moreMenuOpen = false;
        }}
    >
        <!-- Header -->
        <header
            class="relative flex items-center justify-between gap-1.5 px-2.5 sm:px-3 pb-2 bg-darkbg border-b border-darkborderc shrink-0 {isMobileOverlay
                ? 'pt-[max(0.5rem,env(safe-area-inset-top,0px))] pl-[max(0.625rem,env(safe-area-inset-left,0px))] pr-[max(0.625rem,env(safe-area-inset-right,0px))]'
                : 'pt-2'}"
        >
            <div class="flex items-center gap-2 min-w-0 flex-1">
                <div class="w-6 h-6 rounded-md bg-selected border border-borderc flex items-center justify-center shrink-0">
                    <SparklesIcon size={14} class="text-textcolor" />
                </div>
                <div class="min-w-0">
                    <div class="text-xs font-bold text-textcolor truncate">{risuHelperStore.activeSession.title || "RisuHelper"}</div>
                    <div class="text-[10px] text-textcolor2 truncate">
                        RisuHelper · {risuHelperStore.settings.modelMode === "submodel" ? "보조 모델" : "메인 모델"}
                    </div>
                </div>
            </div>

            <div class="flex items-center gap-0.5 sm:gap-1 shrink-0">
                <button
                    type="button"
                    class="inline-flex items-center justify-center gap-1 min-h-[32px] px-1.5 py-1 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation {risuHelperStore.chatListOpen ? 'bg-selected text-textcolor' : ''}"
                    title={`채팅 목록 (${risuHelperStore.sessions.length})`}
                    onclick={() => {
                        moreMenuOpen = false;
                        risuHelperStore.chatListOpen = !risuHelperStore.chatListOpen;
                        if (risuHelperStore.chatListOpen) risuHelperStore.settingsOpen = false;
                    }}
                >
                    <MessageSquareIcon size={14} />
                    <span class="text-[10px] font-semibold">{risuHelperStore.sessions.length}</span>
                </button>
                <button
                    type="button"
                    class="min-w-[32px] min-h-[32px] flex items-center justify-center p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation"
                    title="새 채팅"
                    onclick={() => {
                        moreMenuOpen = false;
                        risuHelperStore.createNewSession();
                    }}
                >
                    <PlusIcon size={15} />
                </button>
                {#if !isCompactHeader}
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer disabled:opacity-35 touch-manipulation"
                        title="세션 압축 (이전 대화 요약 후 생략)"
                        disabled={risuHelperStore.busy || risuHelperStore.messages.length < 2}
                        onclick={() => void risuHelperStore.compactActiveSession()}
                    >
                        <ArchiveIcon size={14} />
                    </button>
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation"
                        title="워크스페이스 건강검진"
                        onclick={() => void risuHelperStore.runWorkspaceAudit()}
                    >
                        <StethoscopeIcon size={14} />
                    </button>
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer disabled:opacity-40 touch-manipulation"
                        title="최근 LLM 요청 로그 첨부 (1회성)"
                        onclick={() => risuHelperStore.attachLatestFetchLog()}
                    >
                        <FileSearchIcon size={14} />
                    </button>
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer disabled:opacity-35 touch-manipulation"
                        title={`마지막 변경 되돌리기 (${risuHelperStore.undoCount})`}
                        disabled={risuHelperStore.undoCount === 0}
                        onclick={() => void risuHelperStore.undoLatest()}
                    >
                        <RotateCcwIcon size={14} />
                    </button>
                    {#if !isMobileOverlay && viewportWidth > 1024}
                        <button
                            type="button"
                            class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation"
                            title={risuHelperStore.settings.wideMode ? "기본 너비" : "넓게 보기"}
                            onclick={() => risuHelperStore.updateSettings({ wideMode: !risuHelperStore.settings.wideMode })}
                        >
                            {#if risuHelperStore.settings.wideMode}
                                <Minimize2Icon size={14} />
                            {:else}
                                <Maximize2Icon size={14} />
                            {/if}
                        </button>
                    {/if}
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation {risuHelperStore.settingsOpen ? 'bg-selected text-textcolor' : ''}"
                        title="설정"
                        onclick={() => {
                            risuHelperStore.settingsOpen = !risuHelperStore.settingsOpen;
                            if (risuHelperStore.settingsOpen) risuHelperStore.chatListOpen = false;
                        }}
                    >
                        <SettingsIcon size={14} />
                    </button>
                    <button
                        type="button"
                        class="p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation"
                        title="대화 초기화"
                        onclick={() => risuHelperStore.clearConversation()}
                    >
                        <Trash2Icon size={14} />
                    </button>
                {:else}
                    <div class="relative">
                        <button
                            type="button"
                            class="min-w-[32px] min-h-[32px] flex items-center justify-center p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation {moreMenuOpen || risuHelperStore.settingsOpen ? 'bg-selected text-textcolor' : ''}"
                            title="더보기"
                            aria-label="더보기 메뉴"
                            aria-expanded={moreMenuOpen}
                            onclick={(e) => {
                                e.stopPropagation();
                                moreMenuOpen = !moreMenuOpen;
                            }}
                        >
                            <MoreVerticalIcon size={15} />
                        </button>
                        {#if moreMenuOpen}
                            <div
                                class="absolute right-0 top-full mt-1 w-52 max-w-[calc(100vw-1rem)] rounded-lg border border-darkborderc bg-darkbg shadow-xl py-1 z-30 text-xs"
                                onclick={(e) => e.stopPropagation()}
                            >
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-textcolor hover:bg-selected transition-colors cursor-pointer touch-manipulation"
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        risuHelperStore.settingsOpen = !risuHelperStore.settingsOpen;
                                        if (risuHelperStore.settingsOpen) risuHelperStore.chatListOpen = false;
                                    }}
                                >
                                    <SettingsIcon size={14} class="text-textcolor2 shrink-0" />
                                    <span>RisuHelper 설정</span>
                                </button>
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-textcolor hover:bg-selected transition-colors cursor-pointer disabled:opacity-40 touch-manipulation"
                                    disabled={risuHelperStore.busy || risuHelperStore.messages.length < 2}
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        void risuHelperStore.compactActiveSession();
                                    }}
                                >
                                    <ArchiveIcon size={14} class="text-textcolor2 shrink-0" />
                                    <span>세션 압축 (이전 대화 요약)</span>
                                </button>
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-textcolor hover:bg-selected transition-colors cursor-pointer touch-manipulation"
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        void risuHelperStore.runWorkspaceAudit();
                                    }}
                                >
                                    <StethoscopeIcon size={14} class="text-textcolor2 shrink-0" />
                                    <span>워크스페이스 건강검진</span>
                                </button>
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-textcolor hover:bg-selected transition-colors cursor-pointer touch-manipulation"
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        risuHelperStore.attachLatestFetchLog();
                                    }}
                                >
                                    <FileSearchIcon size={14} class="text-textcolor2 shrink-0" />
                                    <span>최근 요청 로그 첨부</span>
                                </button>
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-textcolor hover:bg-selected transition-colors cursor-pointer disabled:opacity-40 touch-manipulation"
                                    disabled={risuHelperStore.undoCount === 0}
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        void risuHelperStore.undoLatest();
                                    }}
                                >
                                    <RotateCcwIcon size={14} class="text-textcolor2 shrink-0" />
                                    <span>마지막 변경 되돌리기 ({risuHelperStore.undoCount})</span>
                                </button>
                                <div class="my-1 border-t border-darkborderc"></div>
                                <button
                                    type="button"
                                    class="w-full flex items-center gap-2.5 px-3 py-2 text-left text-draculared hover:bg-selected transition-colors cursor-pointer touch-manipulation"
                                    onclick={() => {
                                        moreMenuOpen = false;
                                        risuHelperStore.clearConversation();
                                    }}
                                >
                                    <Trash2Icon size={14} class="shrink-0" />
                                    <span>대화 초기화</span>
                                </button>
                            </div>
                        {/if}
                    </div>
                {/if}
                <button
                    type="button"
                    class="min-w-[32px] min-h-[32px] flex items-center justify-center p-1.5 rounded-md hover:bg-selected text-textcolor2 hover:text-textcolor transition-colors cursor-pointer touch-manipulation"
                    title="닫기"
                    aria-label="RisuHelper 닫기"
                    onclick={() => risuHelperStore.setOpen(false)}
                >
                    <XIcon size={16} />
                </button>
            </div>
        </header>

        <!-- Chat List Drawer -->
        {#if risuHelperStore.chatListOpen}
            <RisuHelperChatList />
        {/if}

        <!-- Settings Drawer -->
        {#if risuHelperStore.settingsOpen}
            <RisuHelperSettings />
        {/if}

        <!-- Context Bar -->
        <div class="px-2.5 {isKeyboardOpen ? 'py-1.5' : 'py-2'} bg-darkbg/60 border-b border-darkborderc space-y-1.5 shrink-0 text-xs">
            <div class="flex items-center gap-1.5">
                <select
                    class="flex-1 min-w-0 rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor {isAppleTouch ? 'text-[16px]' : 'text-xs'}"
                    value={currentSelectValue}
                    onchange={handleTargetSelect}
                    aria-label="편집 대상 선택"
                >
                    <option value="auto">자동 감지 · {risuHelperStore.context.labelText}</option>
                    <optgroup label="채팅 · 대필">
                        <option value="chat_input">채팅 입력창 (유저 대필)</option>
                        <option value="chat_note">작가의 노트</option>
                    </optgroup>
                    <optgroup label="캐릭터 설정">
                        {#each Object.entries(CHAR_FIELD_META) as [key, meta]}
                            <option value={`char_field:${key}`}>{meta.label}</option>
                        {/each}
                    </optgroup>
                    <optgroup label="로어북 · 스크립트 · 페르소나">
                        <option value="char_lorebook">캐릭터 로어북</option>
                        <option value="char_lua">캐릭터 Lua 트리거</option>
                        <option value="persona">현재 페르소나</option>
                    </optgroup>
                    {#if moduleList.length > 0}
                        <optgroup label="모듈 Lua">
                            {#each moduleList as mod, idx}
                                <option value={`module_lua:${idx}`}>모듈 · {mod.name}</option>
                            {/each}
                        </optgroup>
                    {/if}
                    <optgroup label="설정">
                        <option value="config">설정 / 컨피그</option>
                        <option value="config:customCSS">커스텀 CSS</option>
                        <option value="config:guiHTML">채팅 HTML (guiHTML)</option>
                    </optgroup>
                </select>

                <button
                    type="button"
                    class="min-w-[30px] min-h-[30px] flex items-center justify-center p-1.5 rounded-md bg-darkbutton hover:bg-selected border border-darkborderc text-textcolor2 hover:text-textcolor cursor-pointer shrink-0 touch-manipulation"
                    title="현재 화면 상태 새로고침"
                    onclick={() => void risuHelperStore.refreshContext()}
                >
                    <RefreshCwIcon size={13} />
                </button>
            </div>

            {#if !isKeyboardOpen}
            {#if chatList.length > 1}
                <div class="flex items-center gap-1.5 text-[11px] text-textcolor2">
                    <span class="shrink-0">참조 채팅:</span>
                    <select
                        class="flex-1 min-w-0 rounded bg-bgcolor border border-darkborderc px-1.5 py-0.5 text-textcolor {isAppleTouch ? 'text-[16px]' : 'text-[11px]'}"
                        value={risuHelperStore.referenceChatIndex === null ? "" : String(risuHelperStore.referenceChatIndex)}
                        onchange={(e) => {
                            const v = (e.currentTarget as HTMLSelectElement).value;
                            risuHelperStore.referenceChatIndex = v === "" ? null : Number(v);
                        }}
                    >
                        <option value="">선택 안 함</option>
                        {#each chatList as ch, idx}
                            <option value={String(idx)}>#{idx + 1} {ch.name || `채팅 #${idx + 1}`}</option>
                        {/each}
                    </select>
                </div>
            {/if}

            {#if risuHelperStore.attachedFetchLog}
                <div class="flex items-center justify-between gap-2 rounded bg-bgcolor border border-darkborderc px-2 py-1 text-[11px] text-textcolor2">
                    <span class="truncate">🔍 요청 로그 첨부됨 (1회 전송 후 해제)</span>
                    <button
                        type="button"
                        class="text-textcolor hover:underline cursor-pointer shrink-0 touch-manipulation"
                        onclick={() => { risuHelperStore.attachedFetchLog = null; }}
                    >해제</button>
                </div>
            {/if}

            {#if risuHelperStore.snapshot?.ok && (risuHelperStore.snapshot.orphanedLoreCount ?? 0) > 0}
                <div class="rounded-md border border-draculared/40 bg-draculared/10 p-2 space-y-1.5 text-[11px] text-draculared">
                    <div>
                        🛟 {risuHelperStore.snapshot.orphanedLoreScopeLabel}에서 잘못된 폴더 연결로 숨겨진 로어북 {risuHelperStore.snapshot.orphanedLoreCount}개를 발견했습니다.
                    </div>
                    <button
                        type="button"
                        class="px-2 py-1 rounded bg-selected hover:bg-textcolor/20 text-textcolor font-semibold cursor-pointer touch-manipulation"
                        onclick={() => void risuHelperStore.recoverOrphanedLorebooks()}
                    >
                        최상위로 복구하기
                    </button>
                </div>
            {/if}

            {#if risuHelperStore.snapshot?.ok && risuHelperStore.snapshot.content}
                {@const content = risuHelperStore.snapshot.content}
                <details class="rounded border border-darkborderc bg-bgcolor/80 px-2 py-1 text-[11px]">
                    <summary class="cursor-pointer text-textcolor2 select-none hover:text-textcolor">
                        현재 원문 미리보기 ({content.length.toLocaleString()}자)
                    </summary>
                    <pre class="mt-1.5 max-h-32 overflow-auto overscroll-contain font-mono text-[11px] text-textcolor/90 whitespace-pre-wrap break-words">{content.slice(0, 3000)}{content.length > 3000 ? "\n…(일부 생략)" : ""}</pre>
                </details>
            {:else if risuHelperStore.snapshot && !risuHelperStore.snapshot.ok}
                <div class="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-300">
                    {risuHelperStore.snapshot.reason}
                </div>
            {/if}
            {/if}
        </div>

        <!-- Chat Area -->
        <div bind:this={chatScrollEl} class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-2.5 sm:p-3 space-y-3">
            {#if risuHelperStore.messages.length === 0}
                <div class="h-full flex flex-col items-center justify-center text-center px-2 sm:px-3 gap-3 text-textcolor2">
                    <div class="w-10 h-10 rounded-xl bg-darkbg border border-darkborderc flex items-center justify-center">
                        <SparklesIcon size={20} class="text-textcolor" />
                    </div>
                    <div class="space-y-1">
                        <div class="text-sm font-semibold text-textcolor">
                            {risuHelperStore.snapshot?.label || risuHelperStore.context.labelText}
                        </div>
                        <p class="text-xs leading-relaxed max-w-[300px]">
                            사용법·설정을 질문하거나, 캐릭터 설명·로어북·Lua·정규식·페르소나 편집 및 대필을 요청해 보세요.
                        </p>
                    </div>
                    <div class="flex flex-wrap justify-center gap-1.5 pt-1">
                        {#each quickPrompts as chip}
                            <button
                                type="button"
                                class="px-2.5 py-1.5 sm:py-1 rounded-full bg-darkbutton hover:bg-selected border border-darkborderc text-xs text-textcolor transition-colors cursor-pointer touch-manipulation"
                                onclick={() => void risuHelperStore.sendMessage(chip.prompt)}
                            >
                                {chip.label}
                            </button>
                        {/each}
                    </div>
                </div>
            {:else}
                {#each risuHelperStore.messages as msg (msg.id)}
                    {#if msg.kind === "compaction"}
                        <div class="rounded-lg border border-borderc/70 bg-darkbg/80 overflow-hidden text-xs">
                            <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-selected/40 border-b border-darkborderc/80 text-[11px] text-textcolor2">
                                <div class="flex items-center gap-1.5 min-w-0 truncate">
                                    {#if msg.streaming}
                                        <LoaderCircleIcon size={12} class="animate-spin text-textcolor shrink-0" />
                                        <span class="font-medium text-textcolor truncate">{msg.progressLabel || "세션 압축 중..."}</span>
                                    {:else}
                                        <ArchiveIcon size={12} class="text-textcolor shrink-0" />
                                        <span class="font-semibold text-textcolor truncate">
                                            세션 압축됨{msg.compactedCount ? ` · 이전 ${msg.compactedCount}개 메시지 요약` : ""}
                                        </span>
                                    {/if}
                                </div>
                                {#if !msg.streaming}
                                    <button
                                        type="button"
                                        class="{isTouchDevice ? 'p-1.5' : 'p-0.5'} rounded hover:bg-selected text-textcolor2 hover:text-draculared cursor-pointer disabled:opacity-40 shrink-0 touch-manipulation"
                                        title="압축 요약 삭제"
                                        aria-label="압축 요약 삭제"
                                        disabled={risuHelperStore.busy}
                                        onclick={() => risuHelperStore.deleteMessage(msg.id)}
                                    >
                                        <Trash2Icon size={12} />
                                    </button>
                                {/if}
                            </div>
                            <details class="px-2.5 py-1.5 text-[11px] text-textcolor2" open={msg.streaming}>
                                <summary class="cursor-pointer select-none hover:text-textcolor">
                                    이 요약 이전의 대화는 모델에 전달되지 않습니다 · 요약 내용 보기
                                </summary>
                                <div class="mt-2 text-xs leading-relaxed text-textcolor">
                                    {#if msg.content}
                                        <RisuHelperMarkdown content={msg.content} onCopy={copyText} />
                                    {:else}
                                        <span class="text-textcolor2">요약 생성 중...</span>
                                    {/if}
                                </div>
                            </details>
                        </div>
                    {:else if msg.role === "user"}
                        <div class="group flex items-end justify-end gap-1">
                            <button
                                type="button"
                                class="{isTouchDevice
                                    ? 'p-1.5 opacity-70'
                                    : 'p-1 opacity-0 group-hover:opacity-100 focus:opacity-100'} rounded-md hover:bg-selected text-textcolor2 hover:text-draculared transition-opacity cursor-pointer disabled:opacity-30 shrink-0 touch-manipulation"
                                title="메시지 삭제"
                                aria-label="메시지 삭제"
                                disabled={risuHelperStore.busy}
                                onclick={() => risuHelperStore.deleteMessage(msg.id)}
                            >
                                <Trash2Icon size={13} />
                            </button>
                            <div class="max-w-[88%] rounded-xl rounded-br-xs bg-selected border border-borderc px-3 py-2 text-xs text-textcolor whitespace-pre-wrap break-words">
                                {msg.content}
                            </div>
                        </div>
                    {:else}
                        <div class="space-y-2">
                            <div class="rounded-xl rounded-bl-xs bg-darkbg border border-darkborderc overflow-hidden">
                                <div class="flex items-center justify-between gap-2 px-2.5 py-1 bg-bgcolor/50 border-b border-darkborderc text-[11px] text-textcolor2">
                                    <div class="flex items-center gap-1.5 min-w-0 truncate">
                                        {#if msg.streaming}
                                            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0"></span>
                                            <span>{msg.progressLabel || "응답 생성 중..."}</span>
                                        {:else if msg.error}
                                            <span class="text-draculared font-semibold">오류</span>
                                        {:else}
                                            <span class="font-semibold text-textcolor/85">RisuHelper</span>
                                            {#if msg.loopMeta}
                                                <span class="text-[10px] text-textcolor2/80 truncate">
                                                    · 호출 {msg.loopMeta.callsUsed}/{msg.loopMeta.maxCalls}
                                                    {#if msg.loopMeta.toolRuns.length > 0}
                                                        · 도구 {msg.loopMeta.toolRuns.length}건
                                                    {/if}
                                                    {#if msg.loopMeta.repairedCount > 0}
                                                        · 자동수정 {msg.loopMeta.repairedCount}회
                                                    {/if}
                                                </span>
                                            {/if}
                                        {/if}
                                    </div>
                                    {#if !msg.streaming}
                                        <div class="flex items-center gap-0.5 sm:gap-1 shrink-0">
                                            <button
                                                type="button"
                                                class="{isTouchDevice ? 'p-1.5' : 'p-0.5'} rounded hover:bg-selected text-textcolor2 hover:text-textcolor cursor-pointer disabled:opacity-40 touch-manipulation"
                                                title="재응답"
                                                aria-label="재응답"
                                                disabled={risuHelperStore.busy}
                                                onclick={() => void risuHelperStore.retryMessage(msg.id)}
                                            >
                                                <RefreshCwIcon size={12} />
                                            </button>
                                            {#if !msg.error && msg.content}
                                                <button
                                                    type="button"
                                                    class="{isTouchDevice ? 'px-2 py-1' : 'px-1.5 py-0.5'} rounded hover:bg-selected text-[10px] cursor-pointer touch-manipulation"
                                                    onclick={() => { msg.rawView = !msg.rawView; }}
                                                >
                                                    {msg.rawView ? "서식" : "원문"}
                                                </button>
                                                <button
                                                    type="button"
                                                    class="{isTouchDevice ? 'p-1.5' : 'p-0.5'} rounded hover:bg-selected cursor-pointer touch-manipulation"
                                                    title="복사"
                                                    aria-label="복사"
                                                    onclick={() => copyText(msg.rawText || msg.content)}
                                                >
                                                    <CopyIcon size={12} />
                                                </button>
                                            {/if}
                                            <button
                                                type="button"
                                                class="{isTouchDevice ? 'p-1.5' : 'p-0.5'} rounded hover:bg-selected text-textcolor2 hover:text-draculared cursor-pointer disabled:opacity-40 touch-manipulation"
                                                title="메시지 삭제"
                                                aria-label="메시지 삭제"
                                                disabled={risuHelperStore.busy}
                                                onclick={() => risuHelperStore.deleteMessage(msg.id)}
                                            >
                                                <Trash2Icon size={12} />
                                            </button>
                                        </div>
                                    {/if}
                                </div>

                                {#if msg.streaming && msg.activeToolRuns?.length}
                                    <div class="px-2.5 pt-2 space-y-1">
                                        {#each msg.activeToolRuns as run}
                                            <div class="flex items-center gap-2 rounded-md border border-darkborderc bg-bgcolor/70 px-2 py-1.5 text-[11px]">
                                                {#if run.status === "running"}
                                                    <LoaderCircleIcon size={13} class="text-textcolor animate-spin shrink-0" />
                                                {:else if run.ok}
                                                    <CheckCircle2Icon size={13} class="text-emerald-400 shrink-0" />
                                                {:else}
                                                    <XCircleIcon size={13} class="text-draculared shrink-0" />
                                                {/if}
                                                <WrenchIcon size={11} class="text-textcolor2 shrink-0" />
                                                <span class="font-medium text-textcolor truncate">{run.label}</span>
                                                {#if run.detail}
                                                    <span class="px-1.5 py-0.5 rounded bg-selected/70 text-[10px] text-textcolor2 truncate max-w-[140px]">
                                                        {run.detail}
                                                    </span>
                                                {/if}
                                                <span class="ml-auto text-[10px] shrink-0 {run.status === 'running' ? 'text-textcolor2' : run.ok ? 'text-emerald-400' : 'text-draculared'}">
                                                    {run.status === "running" ? "조회 중..." : run.ok ? "완료" : "실패"}
                                                </span>
                                            </div>
                                        {/each}
                                    </div>
                                {/if}

                                <div class="p-2.5 text-xs leading-relaxed text-textcolor">
                                    {#if msg.error}
                                        <div class="space-y-2">
                                            <div class="text-draculared whitespace-pre-wrap break-words">{msg.error}</div>
                                            <button
                                                type="button"
                                                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-selected hover:bg-textcolor/20 border border-borderc text-[11px] font-semibold text-textcolor cursor-pointer disabled:opacity-40"
                                                disabled={risuHelperStore.busy}
                                                onclick={() => void risuHelperStore.retryMessage(msg.id)}
                                            >
                                                <RefreshCwIcon size={12} />
                                                <span>다시 시도</span>
                                            </button>
                                        </div>
                                    {:else if msg.rawView}
                                        <pre class="font-mono text-[11px] whitespace-pre-wrap break-words text-textcolor/90">{msg.rawText || msg.content}</pre>
                                    {:else if msg.content}
                                        <RisuHelperMarkdown content={msg.content} onCopy={copyText} />
                                    {:else if msg.streaming}
                                        <div class="flex items-center gap-1.5 text-[11px] text-textcolor2">
                                            <LoaderCircleIcon size={13} class="animate-spin shrink-0" />
                                            <span>{msg.progressLabel || "응답을 준비하고 있습니다..."}</span>
                                        </div>
                                    {/if}
                                </div>

                                {#if !msg.streaming && msg.loopMeta && (msg.loopMeta.toolRuns.length > 0 || msg.loopMeta.repairedCount > 0)}
                                    <details class="border-t border-darkborderc bg-bgcolor/40 px-2.5 py-1.5 text-[11px] text-textcolor2">
                                        <summary class="cursor-pointer select-none hover:text-textcolor flex items-center gap-1.5">
                                            <WrenchIcon size={12} class="shrink-0" />
                                            <span>도구 호출 {msg.loopMeta.toolRuns.length}건{msg.loopMeta.repairedCount > 0 ? ` · 자동 수정 ${msg.loopMeta.repairedCount}회` : ""}</span>
                                        </summary>
                                        <div class="mt-1.5 space-y-1">
                                            {#each msg.loopMeta.toolRuns as run}
                                                <div class="flex items-center gap-1.5 rounded border border-darkborderc/70 bg-darkbg/60 px-2 py-1 text-[11px]">
                                                    {#if run.ok}
                                                        <CheckCircle2Icon size={12} class="text-emerald-400 shrink-0" />
                                                    {:else}
                                                        <XCircleIcon size={12} class="text-draculared shrink-0" />
                                                    {/if}
                                                    <span class="font-medium text-textcolor truncate">{run.label}</span>
                                                    {#if run.detail}
                                                        <span class="px-1.5 py-0.5 rounded bg-selected/60 text-[10px] text-textcolor2 truncate max-w-[140px]">
                                                            {run.detail}
                                                        </span>
                                                    {/if}
                                                    {#if run.error}
                                                        <span class="text-draculared text-[10px] truncate ml-auto">{run.error}</span>
                                                    {:else}
                                                        <span class="text-[10px] text-textcolor2/70 ml-auto shrink-0">#{run.call}</span>
                                                    {/if}
                                                </div>
                                            {/each}
                                            {#each msg.loopMeta.repairHistory as rep}
                                                {#each rep.reasons as reason}
                                                    <div class="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
                                                        ↻ [호출 #{rep.call} 자동 수정] {reason}
                                                    </div>
                                                {/each}
                                            {/each}
                                        </div>
                                    </details>
                                {/if}
                            </div>

                            {#if msg.parseErrors?.length}
                                {#each msg.parseErrors as pe}
                                    <div class="rounded-md border border-draculared/40 bg-draculared/10 px-2.5 py-1.5 text-[11px] text-draculared">
                                        제안 파싱 실패: {pe.error}
                                    </div>
                                {/each}
                            {/if}

                            {#if msg.proposals?.length}
                                {@const pendingCount = msg.proposals.filter((p) => p.status === "pending" && p.preview.ok && !p.preview.noOp && !p.preview.destructive).length}
                                {#if pendingCount >= 2 || msg.groupId}
                                    <div class="flex items-center gap-1.5 flex-wrap">
                                        {#if pendingCount >= 2}
                                            <button
                                                type="button"
                                                class="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-selected hover:bg-textcolor/20 border border-borderc text-textcolor cursor-pointer disabled:opacity-45"
                                                disabled={risuHelperStore.busy || risuHelperStore.applyingGroup}
                                                onclick={() => void risuHelperStore.applyAllProposals(msg.id)}
                                            >
                                                <CheckCheckIcon size={12} />
                                                <span>모두 적용 ({pendingCount})</span>
                                            </button>
                                        {/if}
                                        {#if msg.groupId}
                                            <button
                                                type="button"
                                                class="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] bg-darkbutton hover:bg-selected border border-darkborderc text-draculared cursor-pointer"
                                                onclick={() => void risuHelperStore.undoProposalGroup(msg.id)}
                                            >
                                                <RotateCcwIcon size={12} />
                                                <span>묶음 되돌리기</span>
                                            </button>
                                        {/if}
                                    </div>
                                {/if}

                                {#each msg.proposals as item (item.id)}
                                    <RisuHelperProposalCard
                                        {item}
                                        busy={risuHelperStore.busy || risuHelperStore.applyingGroup}
                                        onApply={() => void risuHelperStore.applyProposal(msg.id, item.id)}
                                        onUndo={() => void risuHelperStore.undoProposal(msg.id, item.id)}
                                    />
                                {/each}
                            {/if}
                        </div>
                    {/if}
                {/each}
            {/if}
        </div>

        <!-- Toast -->
        {#if risuHelperStore.toastText}
            <div class="mx-3 mb-2 rounded-md bg-darkbg border border-borderc px-3 py-1.5 text-[11px] text-textcolor shadow-md">
                {risuHelperStore.toastText}
            </div>
        {/if}

        <!-- Composer -->
        <div
            class="px-2.5 pt-2 bg-darkbg border-t border-darkborderc shrink-0 {isMobileOverlay && !isKeyboardOpen
                ? 'pb-[max(0.625rem,var(--risu-safe-area-inset-bottom,env(safe-area-inset-bottom,0px)))] pl-[max(0.625rem,env(safe-area-inset-left,0px))] pr-[max(0.625rem,env(safe-area-inset-right,0px))]'
                : 'pb-2.5'}"
        >
            <div class="flex items-end gap-2">
                <textarea
                    bind:value={inputVal}
                    rows={isKeyboardOpen ? 1 : 2}
                    placeholder={isTouchDevice
                        ? "질문하거나 편집·생성·대필을 요청하세요"
                        : "질문하거나 편집·생성·대필을 요청하세요 (Ctrl+Enter)"}
                    class="flex-1 min-w-0 resize-none rounded-lg bg-bgcolor border border-darkborderc px-2.5 py-2 {inputFontClass} text-textcolor placeholder:text-textcolor2/60 focus:outline-none focus:border-borderc max-h-36"
                    onkeydown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            void submitInput();
                        }
                    }}
                ></textarea>
                {#if risuHelperStore.busy}
                    <button
                        type="button"
                        class="h-10 sm:h-9 px-3 rounded-lg bg-draculared/20 hover:bg-draculared/30 border border-draculared/50 text-draculared text-xs font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 touch-manipulation"
                        onclick={() => risuHelperStore.stopGeneration()}
                    >
                        <SquareIcon size={13} />
                        <span>중단</span>
                    </button>
                {:else}
                    <button
                        type="button"
                        class="h-10 sm:h-9 px-3 rounded-lg bg-selected hover:bg-textcolor/20 border border-borderc text-textcolor text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 shrink-0 touch-manipulation"
                        disabled={!inputVal.trim()}
                        onclick={() => void submitInput()}
                    >
                        <SendIcon size={13} />
                        <span>전송</span>
                    </button>
                {/if}
            </div>
        </div>
    </div>
</aside>
