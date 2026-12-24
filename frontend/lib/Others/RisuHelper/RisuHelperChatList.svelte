<script lang="ts">
    import { PlusIcon, PencilIcon, Trash2Icon, CheckIcon, XIcon, MessageSquareIcon } from "@lucide/svelte";
    import { risuHelperStore } from "src/ts/risuHelper/helperStore.svelte";

    let editingId = $state<string | null>(null);
    let editingTitle = $state("");

    function formatTime(ts: number): string {
        try {
            const d = new Date(ts);
            const now = new Date();
            const sameDay =
                d.getFullYear() === now.getFullYear() &&
                d.getMonth() === now.getMonth() &&
                d.getDate() === now.getDate();
            if (sameDay) {
                return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            }
            return `${d.getMonth() + 1}/${d.getDate()}`;
        } catch {
            return "";
        }
    }

    function startEdit(id: string, title: string, e: MouseEvent) {
        e.stopPropagation();
        editingId = id;
        editingTitle = title;
    }

    function commitEdit(id: string) {
        if (editingTitle.trim()) {
            risuHelperStore.renameSession(id, editingTitle);
        }
        editingId = null;
        editingTitle = "";
    }
</script>

<div class="border-b border-darkborderc bg-darkbg/95 p-2.5 space-y-2 text-xs shrink-0 max-h-[48%] flex flex-col">
    <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 font-semibold text-textcolor">
            <MessageSquareIcon size={13} />
            <span>채팅 목록 ({risuHelperStore.sessions.length})</span>
        </div>
        <div class="flex items-center gap-1">
            <button
                type="button"
                class="inline-flex items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-1 rounded-md bg-selected hover:bg-textcolor/20 border border-borderc text-[11px] font-semibold text-textcolor cursor-pointer touch-manipulation"
                onclick={() => risuHelperStore.createNewSession()}
            >
                <PlusIcon size={12} />
                <span>새 채팅</span>
            </button>
            <button
                type="button"
                class="p-1.5 sm:p-1 rounded hover:bg-selected text-textcolor2 hover:text-textcolor cursor-pointer touch-manipulation"
                aria-label="채팅 목록 닫기"
                onclick={() => { risuHelperStore.chatListOpen = false; }}
            >
                <XIcon size={14} />
            </button>
        </div>
    </div>

    <div class="overflow-y-auto overscroll-contain space-y-1 pr-0.5">
        {#each risuHelperStore.sessions as session (session.id)}
            {@const isActive = session.id === risuHelperStore.activeSessionId}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
                class="group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border transition-colors cursor-pointer {isActive
                    ? 'bg-selected border-borderc text-textcolor'
                    : 'bg-bgcolor/60 hover:bg-selected/60 border-darkborderc/70 text-textcolor/90'}"
                onclick={() => {
                    if (editingId !== session.id) {
                        risuHelperStore.selectSession(session.id);
                    }
                }}
            >
                {#if editingId === session.id}
                    <div class="flex-1 flex items-center gap-1 min-w-0" onclick={(e) => e.stopPropagation()}>
                        <input
                            type="text"
                            bind:value={editingTitle}
                            class="flex-1 min-w-0 rounded bg-bgcolor border border-borderc px-1.5 py-0.5 text-xs text-textcolor focus:outline-none"
                            onkeydown={(e) => {
                                if (e.key === "Enter") commitEdit(session.id);
                                if (e.key === "Escape") editingId = null;
                            }}
                        />
                        <button
                            type="button"
                            class="p-1 rounded hover:bg-darkbutton text-emerald-400 cursor-pointer"
                            title="저장"
                            onclick={() => commitEdit(session.id)}
                        >
                            <CheckIcon size={12} />
                        </button>
                        <button
                            type="button"
                            class="p-1 rounded hover:bg-darkbutton text-textcolor2 cursor-pointer"
                            title="취소"
                            onclick={() => { editingId = null; }}
                        >
                            <XIcon size={12} />
                        </button>
                    </div>
                {:else}
                    <div class="min-w-0 flex-1">
                        <div class="truncate font-medium text-xs">{session.title || "새 채팅"}</div>
                        <div class="text-[10px] text-textcolor2 flex items-center gap-1.5">
                            <span>메시지 {session.messages.length}개</span>
                            <span>·</span>
                            <span>{formatTime(session.updatedAt)}</span>
                        </div>
                    </div>
                    <div class="flex items-center gap-0.5 shrink-0 opacity-90 sm:opacity-80 sm:group-hover:opacity-100">
                        <button
                            type="button"
                            class="p-1.5 sm:p-1 rounded hover:bg-darkbutton text-textcolor2 hover:text-textcolor cursor-pointer touch-manipulation"
                            title="이름 변경"
                            aria-label="이름 변경"
                            onclick={(e) => startEdit(session.id, session.title, e)}
                        >
                            <PencilIcon size={13} />
                        </button>
                        <button
                            type="button"
                            class="p-1.5 sm:p-1 rounded hover:bg-darkbutton text-textcolor2 hover:text-draculared cursor-pointer touch-manipulation"
                            title="삭제"
                            aria-label="삭제"
                            onclick={(e) => {
                                e.stopPropagation();
                                risuHelperStore.deleteSession(session.id);
                            }}
                        >
                            <Trash2Icon size={13} />
                        </button>
                    </div>
                {/if}
            </div>
        {/each}
    </div>
</div>
