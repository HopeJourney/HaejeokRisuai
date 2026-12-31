<script lang="ts">
    import { XIcon } from "@lucide/svelte";
    import { risuHelperStore } from "src/ts/risuHelper/helperStore.svelte";
    import {
        COMPACT_THRESHOLD_CHAR_OPTIONS,
        MAX_CONTENT_CHAR_OPTIONS,
    } from "src/ts/risuHelper/types";

    const s = $derived(risuHelperStore.settings);
</script>

<div class="border-b border-darkborderc bg-darkbg/95 p-3 space-y-2.5 text-xs shrink-0 max-h-[50%] overflow-y-auto overscroll-contain">
    <div class="flex items-center justify-between">
        <span class="font-semibold text-textcolor">RisuHelper 설정</span>
        <button
            type="button"
            class="p-1.5 rounded hover:bg-selected text-textcolor2 hover:text-textcolor cursor-pointer touch-manipulation"
            aria-label="설정 닫기"
            onclick={() => { risuHelperStore.settingsOpen = false; }}
        >
            <XIcon size={14} />
        </button>
    </div>

    <div class="grid grid-cols-1 min-[380px]:grid-cols-2 gap-2">
        <label class="flex flex-col gap-1 text-[11px] text-textcolor2">
            <span>사용 모델</span>
            <select
                class="rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor text-xs"
                value={s.modelMode}
                onchange={(e) => risuHelperStore.updateSettings({ modelMode: (e.currentTarget as HTMLSelectElement).value as "model" | "submodel" })}
            >
                <option value="model">메인 모델</option>
                <option value="submodel">보조 모델 (Ax)</option>
            </select>
        </label>

        <label class="flex flex-col gap-1 text-[11px] text-textcolor2">
            <span>최대 에이전트 호출</span>
            <select
                class="rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor text-xs"
                value={s.maxLlmCalls}
                onchange={(e) => risuHelperStore.updateSettings({ maxLlmCalls: Number((e.currentTarget as HTMLSelectElement).value) })}
            >
                <option value={1}>1회 (도구 미사용)</option>
                <option value={2}>최대 2회</option>
                <option value={3}>최대 3회 (권장)</option>
                <option value={4}>최대 4회</option>
            </select>
        </label>

        <label class="flex flex-col gap-1 text-[11px] text-textcolor2">
            <span>원문 전송 길이 한도</span>
            <select
                class="rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor text-xs"
                value={s.maxContentChars}
                onchange={(e) => risuHelperStore.updateSettings({ maxContentChars: Number((e.currentTarget as HTMLSelectElement).value) })}
            >
                {#each MAX_CONTENT_CHAR_OPTIONS as opt}
                    <option value={opt}>{opt.toLocaleString()}자</option>
                {/each}
            </select>
        </label>

        <label class="flex flex-col gap-1 text-[11px] text-textcolor2">
            <span>응답 타임아웃 (초)</span>
            <input
                type="number"
                min={15}
                max={600}
                class="rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor text-xs"
                value={s.timeoutSeconds}
                onchange={(e) => risuHelperStore.updateSettings({ timeoutSeconds: Number((e.currentTarget as HTMLInputElement).value) || 120 })}
            />
        </label>

        <label class="flex flex-col gap-1 text-[11px] text-textcolor2">
            <span>자동 세션 압축 기준</span>
            <select
                class="rounded-md bg-bgcolor border border-darkborderc px-2 py-1 text-textcolor text-xs disabled:opacity-45"
                disabled={!s.autoCompact}
                value={s.compactThresholdChars}
                onchange={(e) => risuHelperStore.updateSettings({ compactThresholdChars: Number(e.currentTarget.value) })}
            >
                {#each COMPACT_THRESHOLD_CHAR_OPTIONS as opt (opt)}
                    <option value={opt}>{opt.toLocaleString()}자 이상</option>
                {/each}
            </select>
        </label>
    </div>

    <div class="flex flex-col gap-1 pt-1 text-[11px] text-textcolor2">
        <label class="inline-flex items-center gap-2 min-h-[28px] cursor-pointer touch-manipulation">
            <input
                type="checkbox"
                checked={s.autoCompact}
                onchange={(e) => risuHelperStore.updateSettings({ autoCompact: e.currentTarget.checked })}
            />
            <span>대화 길어지면 자동 세션 압축 (요약 후 이전 대화 생략)</span>
        </label>
        <label class="inline-flex items-center gap-2 min-h-[28px] cursor-pointer touch-manipulation">
            <input
                type="checkbox"
                checked={s.includeCharSummary}
                onchange={(e) => risuHelperStore.updateSettings({ includeCharSummary: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>현재 캐릭터 요약 자동 포함</span>
        </label>
        <label class="inline-flex items-center gap-2 cursor-pointer">
            <input
                type="checkbox"
                checked={s.includeLoreSummary}
                onchange={(e) => risuHelperStore.updateSettings({ includeLoreSummary: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>로어북 · 정규식 목록 요약 자동 포함</span>
        </label>
        <label class="inline-flex items-center gap-2 cursor-pointer">
            <input
                type="checkbox"
                checked={s.includeConfigSummary}
                onchange={(e) => risuHelperStore.updateSettings({ includeConfigSummary: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>허용 RisuAI 설정값 요약 포함</span>
        </label>
        <label class="inline-flex items-center gap-2 cursor-pointer">
            <input
                type="checkbox"
                checked={s.allowFetchLogTool}
                onchange={(e) => risuHelperStore.updateSettings({ allowFetchLogTool: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span>에이전트의 최근 LLM 요청 로그 조회 허용</span>
        </label>
    </div>
</div>
