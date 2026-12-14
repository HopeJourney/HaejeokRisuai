<script lang="ts">
    import { SparklesIcon, ChevronRightIcon } from "@lucide/svelte";
    import { risuHelperBridge } from "src/ts/risuHelper/state.svelte";
</script>

{#if !risuHelperBridge.open}
    <button
        type="button"
        class="fixed right-0 top-1/2 -translate-y-1/2 z-40 flex flex-col items-center justify-center gap-1.5 py-3 px-1.5 rounded-l-lg bg-darkbg/95 hover:bg-selected text-textcolor2 hover:text-textcolor border border-r-0 border-darkborderc shadow-md transition-colors cursor-pointer select-none"
        title="RisuHelper 열기"
        aria-label="RisuHelper 열기"
        onclick={() => { risuHelperBridge.open = true; }}
    >
        <SparklesIcon size={15} class="shrink-0" />
        <span class="text-[10px] font-semibold tracking-tight [writing-mode:vertical-rl]">Helper</span>
    </button>
{:else}
    <button
        type="button"
        class="hidden lg:flex items-center justify-center w-4 h-12 my-auto -mr-px z-30 rounded-l-md bg-darkbg hover:bg-selected text-textcolor2 hover:text-textcolor border border-r-0 border-darkborderc transition-colors cursor-pointer shrink-0"
        title="RisuHelper 닫기"
        aria-label="RisuHelper 닫기"
        onclick={() => { risuHelperBridge.open = false; }}
    >
        <ChevronRightIcon size={14} />
    </button>
{/if}
