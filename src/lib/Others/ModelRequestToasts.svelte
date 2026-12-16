<script lang="ts">
    import ModelRequestNoticeStack from '../ChatScreens/ModelRequestNoticeStack.svelte';
    import { modelRequestNoticeHosts, modelRequestNotices } from 'src/ts/process/request/modelRequestNotices';
    import { settingsStore } from 'src/ts/stores/domain/settingsStore.svelte';

    let position = $derived(settingsStore.state.generationStatsPosition ?? 'bottom-right');

    let positionClass = $derived.by(() => {
        switch (position) {
            case 'bottom-left':
                return 'left-4 bottom-[max(1rem,env(safe-area-inset-bottom))] items-start';
            case 'top-left':
                return 'left-4 top-[max(1rem,env(safe-area-inset-top))] items-start';
            case 'top-right':
                return 'right-4 top-[max(1rem,env(safe-area-inset-top))] items-end';
            case 'bottom-right':
            default:
                return 'right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] items-end';
        }
    });
</script>

{#if position !== 'off' && $modelRequestNoticeHosts === 0 && $modelRequestNotices.length > 0}
    <div
        class="pointer-events-none fixed {positionClass} z-[10000] flex max-w-[calc(100vw-2rem)] flex-col gap-2"
        data-position={position}
    >
        <ModelRequestNoticeStack />
    </div>
{/if}
