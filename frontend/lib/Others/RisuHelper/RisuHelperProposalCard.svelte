<script lang="ts">
    import { CheckIcon, RotateCcwIcon, AlertTriangleIcon, FileDiffIcon } from "@lucide/svelte";
    import { ACTION_LABELS, type ProposalItemState } from "src/ts/risuHelper/types";
    import { requiresConfirmation } from "src/ts/risuHelper/parser";

    let {
        item,
        busy = false,
        onApply,
        onUndo,
    }: {
        item: ProposalItemState;
        busy?: boolean;
        onApply: () => void;
        onUndo: () => void;
    } = $props();

    const actionLabel = $derived(ACTION_LABELS[item.proposal.action] || item.proposal.action);
    const needsConfirm = $derived(
        Boolean(item.preview.destructive || requiresConfirmation(item.proposal)),
    );
    const canApply = $derived(
        item.status === "pending" &&
            item.preview.ok &&
            !item.preview.noOp &&
            !busy &&
            (!needsConfirm || Boolean(item.confirmed)),
    );
</script>

<div class="rounded-lg border border-darkborderc bg-bgcolor/90 overflow-hidden text-xs">
    <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-darkbg/80 border-b border-darkborderc">
        <div class="flex items-center gap-1.5 min-w-0">
            <FileDiffIcon size={13} class="text-textcolor2 shrink-0" />
            <span class="px-1.5 py-0.5 rounded bg-selected text-textcolor font-semibold text-[11px] shrink-0">
                {actionLabel}
            </span>
            <span class="truncate text-textcolor/90 font-medium">
                {item.proposal.title || item.preview.targetLabel || ""}
            </span>
        </div>
        {#if item.preview.ok && (item.preview.addedLines || item.preview.removedLines)}
            <div class="flex items-center gap-1.5 shrink-0 font-mono text-[11px]">
                {#if item.preview.addedLines}
                    <span class="text-emerald-400">+{item.preview.addedLines}</span>
                {/if}
                {#if item.preview.removedLines}
                    <span class="text-draculared">-{item.preview.removedLines}</span>
                {/if}
            </div>
        {/if}
    </div>

    <div class="p-2.5 space-y-2">
        {#if item.preview.targetLabel && item.proposal.title && item.preview.targetLabel !== item.proposal.title}
            <div class="text-[11px] text-textcolor2">대상: {item.preview.targetLabel}</div>
        {/if}

        {#if !item.preview.ok}
            <div class="rounded-md border border-draculared/40 bg-draculared/10 px-2.5 py-1.5 text-draculared">
                미리보기 오류: {item.preview.error || "적용할 수 없는 제안입니다."}
            </div>
        {:else}
            {#if item.preview.warnings?.length}
                {#each item.preview.warnings as warn}
                    <div class="flex items-start gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-300">
                        <AlertTriangleIcon size={13} class="shrink-0 mt-0.5" />
                        <span>{warn}</span>
                    </div>
                {/each}
            {/if}

            {#if item.preview.metaChanges?.length}
                <div class="rounded border border-darkborderc/80 divide-y divide-darkborderc/60 bg-darkbg/40">
                    {#each item.preview.metaChanges as row}
                        <div class="grid grid-cols-1 min-[340px]:grid-cols-[minmax(68px,auto)_1fr] gap-1 min-[340px]:gap-2 px-2 py-1 text-[11px]">
                            <span class="text-textcolor2 font-medium">{row.label}</span>
                            <div class="min-w-0 break-all">
                                {#if row.before && row.before !== "-"}
                                    <span class="line-through text-textcolor2/70 mr-1.5">{row.before}</span>
                                    <span class="text-textcolor2 mr-1.5">→</span>
                                {/if}
                                <span class="text-textcolor">{row.after}</span>
                            </div>
                        </div>
                    {/each}
                </div>
            {/if}

            {#if item.preview.diffLines?.length}
                <details class="rounded border border-darkborderc bg-darkbg/60" open={item.preview.diffLines.length <= 24}>
                    <summary class="px-2 py-1 cursor-pointer text-[11px] text-textcolor2 select-none hover:text-textcolor">
                        변경 내용 Diff 보기 ({item.preview.diffLines.length}줄)
                    </summary>
                    <pre class="max-h-44 sm:max-h-56 overflow-auto overscroll-contain border-t border-darkborderc/70 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words">{#each item.preview.diffLines as line}<span class="block px-1 rounded-xs {line.type === 'add' ? 'bg-emerald-500/15 text-emerald-300' : line.type === 'del' ? 'bg-draculared/15 text-draculared' : 'text-textcolor2'}">{line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '}{line.text}</span>{/each}</pre>
                </details>
            {/if}

            {#if item.preview.noOp}
                <div class="text-[11px] text-textcolor2">원문과 변경 사항이 동일합니다.</div>
            {/if}
        {/if}

        {#if needsConfirm && item.status === "pending" && item.preview.ok}
            <label class="flex items-center gap-2 min-h-[28px] text-[11px] text-draculared cursor-pointer select-none touch-manipulation">
                <input
                    type="checkbox"
                    class="accent-current"
                    checked={Boolean(item.confirmed)}
                    onchange={(e) => {
                        item.confirmed = (e.currentTarget as HTMLInputElement).checked;
                    }}
                />
                <span>삭제 또는 덮어쓰기 변경임을 확인했습니다.</span>
            </label>
        {/if}

        {#if item.statusMessage}
            <div class="text-[11px] {item.status === 'error' ? 'text-draculared' : 'text-textcolor2'}">
                {item.statusMessage}
            </div>
        {/if}

        <div class="flex items-center justify-end gap-1.5 pt-0.5">
            {#if item.status === "pending" || item.status === "undone" || item.status === "error"}
                <button
                    type="button"
                    class="inline-flex items-center gap-1 px-3 py-1.5 sm:px-2.5 sm:py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed bg-selected hover:bg-textcolor/20 text-textcolor border border-borderc touch-manipulation"
                    disabled={!canApply}
                    onclick={onApply}
                >
                    <CheckIcon size={12} />
                    <span>{item.pinnedTarget.targetKind === "chat_input" ? "입력창에 채우기" : "적용"}</span>
                </button>
            {:else if item.status === "applied"}
                <span class="text-[11px] text-emerald-400 font-semibold mr-auto">✓ 적용됨</span>
                {#if item.undoId}
                    <button
                        type="button"
                        class="inline-flex items-center gap-1 px-2.5 py-1.5 sm:px-2 sm:py-1 rounded-md text-[11px] font-medium bg-darkbutton hover:bg-selected text-textcolor border border-darkborderc cursor-pointer touch-manipulation"
                        onclick={onUndo}
                    >
                        <RotateCcwIcon size={12} />
                        <span>되돌리기</span>
                    </button>
                {/if}
            {/if}
        </div>
    </div>
</div>
