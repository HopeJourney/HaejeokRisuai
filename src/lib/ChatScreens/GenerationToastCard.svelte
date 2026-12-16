<script lang="ts">
    import { language } from '../../lang'

    interface Props {
        title: string
        complete: boolean
        failed?: boolean
        tokens: number | null
        totalSeconds: number
        generationSeconds: number | null
        tokensPerSecond: number | null
        testId?: string
    }

    let { title, complete, failed = false, tokens, totalSeconds, generationSeconds, tokensPerSecond, testId }: Props = $props()

    let statusLabel = $derived(
        failed
            ? language.error
            : complete
              ? language.generationStatsComplete
              : language.generationStatsGenerating
    )

    let phaseHint = $derived(
        failed
            ? 'Failed'
            : complete
              ? 'Done'
              : tokens !== null && tokens > 0
                ? 'Responding'
                : 'Waiting for response'
    )

    function formatSeconds(seconds: number) {
        return `${seconds.toFixed(1)}${language.generationStatsSeconds}`
    }

    function formatSpeed(value: number | null) {
        if (value === null) return '– t/s'
        return `${Math.round(value).toLocaleString()} t/s`
    }
</script>

<aside
    class="rs-card pointer-events-none min-w-44 max-w-[min(16rem,calc(100vw-2rem))] rounded-lg border border-darkborderc bg-darkbg/95 px-3 py-2 text-sm text-textcolor shadow-lg backdrop-blur-sm"
    role="status"
    aria-live="polite"
    data-testid={testId}
>
    <div class="rs-body">
        <div class="rs-model rs-detail truncate font-medium" {title}>{title}</div>
        <div class="rs-row1">
            <div class="mt-1 text-textcolor2" class:text-draculared={failed}>
                <span class="rs-phase"><span class="hidden">{phaseHint}</span>{statusLabel}</span>
                <span class="rs-detail"> · {tokens === null ? '…' : tokens.toLocaleString()} {language.tokens}</span>
            </div>
            <div class="rs-elapsed mt-0.5 whitespace-nowrap text-textcolor/90">
                {formatSeconds(totalSeconds)}{#if generationSeconds !== null} ({formatSeconds(generationSeconds)}){/if} · {formatSpeed(tokensPerSecond)}
            </div>
        </div>
        {#if tokens !== null}
            <span class="rs-right hidden" aria-hidden="true">out <b>{tokens.toLocaleString()}</b></span>
        {/if}
    </div>
</aside>
