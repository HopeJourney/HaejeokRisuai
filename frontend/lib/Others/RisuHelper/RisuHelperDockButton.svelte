<script lang="ts">
    import { SparklesIcon, ChevronRightIcon } from "@lucide/svelte";
    import { MobileGUI, SizeStore, settingsOpen } from "src/ts/core/stores.svelte";
    import { risuHelperBridge, shouldUseRisuHelperOverlay } from "src/ts/risuHelper/state.svelte";

    const DOCK_Y_STORAGE_KEY = "risu_helper_dock_y_v1";

    function loadDockTopPercent(): number {
        if (typeof localStorage === "undefined") return 50;
        try {
            const raw = Number(localStorage.getItem(DOCK_Y_STORAGE_KEY));
            if (Number.isFinite(raw) && raw >= 15 && raw <= 85) return raw;
        } catch {
            // ignore storage errors
        }
        return 50;
    }

    let topPercent = $state(loadDockTopPercent());
    let suppressClick = false;

    const viewportWidth = $derived(
        $SizeStore.w > 0 ? $SizeStore.w : typeof window !== "undefined" ? window.innerWidth : 1024,
    );
    const isDockedMode = $derived(
        !shouldUseRisuHelperOverlay(viewportWidth, $MobileGUI, $settingsOpen),
    );

    function handlePointerDown(e: PointerEvent) {
        const startY = e.clientY;
        const startPercent = topPercent;
        const vh = Math.max(200, window.innerHeight || 800);
        let moved = false;

        const onMove = (ev: PointerEvent) => {
            const dy = ev.clientY - startY;
            if (!moved && Math.abs(dy) < 6) return;
            moved = true;
            const next = Math.max(15, Math.min(85, startPercent + (dy / vh) * 100));
            topPercent = Math.round(next * 10) / 10;
        };

        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
            if (moved) {
                suppressClick = true;
                try {
                    localStorage.setItem(DOCK_Y_STORAGE_KEY, String(topPercent));
                } catch {
                    // ignore storage errors
                }
                setTimeout(() => {
                    suppressClick = false;
                }, 0);
            }
        };

        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }
</script>

{#if !risuHelperBridge.open}
    <button
        type="button"
        data-no-swipe="true"
        class="fixed z-[910] -translate-y-1/2 flex flex-col items-center justify-center gap-1.5 py-2.5 sm:py-3 px-1.5 rounded-l-lg bg-darkbg/95 hover:bg-selected text-textcolor2 hover:text-textcolor border border-r-0 border-darkborderc shadow-md transition-colors cursor-pointer select-none touch-none no-gesture"
        style:top={`${topPercent}%`}
        style:right="env(safe-area-inset-right, 0px)"
        title="RisuHelper 열기 (위아래 드래그로 위치 이동)"
        aria-label="RisuHelper 열기"
        onpointerdown={handlePointerDown}
        onclick={() => {
            if (suppressClick) return;
            risuHelperBridge.open = true;
        }}
    >
        <SparklesIcon size={15} class="shrink-0" />
        <span class="text-[10px] font-semibold tracking-tight [writing-mode:vertical-rl]">Helper</span>
    </button>
{:else if isDockedMode}
    <button
        type="button"
        data-no-swipe="true"
        class="flex items-center justify-center w-4 h-12 my-auto -mr-px z-30 rounded-l-md bg-darkbg hover:bg-selected text-textcolor2 hover:text-textcolor border border-r-0 border-darkborderc transition-colors cursor-pointer shrink-0 touch-manipulation no-gesture"
        title="RisuHelper 닫기"
        aria-label="RisuHelper 닫기"
        onclick={() => { risuHelperBridge.open = false; }}
    >
        <ChevronRightIcon size={14} />
    </button>
{/if}
