<div 
    bind:this={textareaInput}
    bind:this={highlightDom}
    class={[
        "rs-textareainput border border-darkborderc relative n-scroll focus-within:border-borderc rounded-md shadow-xs text-textcolor bg-transparent focus-within:ring-borderc focus-within:ring-2 focus-within:outline-hidden transition-colors duration-200 z-20 focus-within:z-40",
        sizeClass,
        fullwidth ? "w-full" : "",
        heightClass,
        marginClass,
        settingsStore.state.resizeTextarea ? "shrink-0 overflow-visible" : "",
        className
    ].filter(Boolean).join(" ")}
    onfocusout={() => {
        hideAutoComplete()
    }}
>
    {#if !highlight || $disableHighlight}
        <textarea
            class="w-full h-full bg-transparent focus-within:outline-hidden resize-none absolute inset-0 z-50 overflow-y-auto"
            class:pl-4={padding}
            class:pr-4={padding && !showPopupEditorButton}
            class:pr-10={padding && showPopupEditorButton}
            class:py-2={padding}
            {autocomplete}
            {placeholder}
            id={id}
            bind:value={value}
            oninput={(e) => {
                if(optimaizedInput){
                    if(inpa++ > 10){
                        value = e.currentTarget.value
                        inpa = 0
                        onInput()
                    }
                }
                else{
                    value = e.currentTarget.value
                    onInput()
                }
            }}
            onchange={(e) => {
                if(optimaizedInput){
                    value = e.currentTarget.value
                    onInput()
                }
                onchange(e)
            }}
            onkeydown={(e) => {
                handlePopupEditorHotkey(e)
            }}
            oncontextmenu={(e) => {
                handlePopupEditorContextMenu(e)
            }}
            ontouchstart={(e) => {
                handleTouchStart(e)
            }}
            ontouchmove={(e) => {
                handleTouchMove(e)
            }}
            ontouchend={clearLongPressTimer}
            ontouchcancel={clearLongPressTimer}
></textarea>
{:else}
    <div
        class="w-full h-full bg-transparent focus-within:outline-hidden resize-none absolute inset-0 z-50 overflow-y-auto pl-4 py-2 wrap-break-word whitespace-pre-wrap"
        class:pr-4={!showPopupEditorButton}
        class:pr-10={showPopupEditorButton}
        contenteditable="true"
        bind:textContent={value}
        onkeydown={(e) => {
            if (handlePopupEditorHotkey(e)) {
                return
            }
            handleKeyDown(e)
            onInput()
        }}
        oncontextmenu={(e) => {
            handlePopupEditorContextMenu(e)
        }}
        ontouchstart={(e) => {
            handleTouchStart(e)
        }}
        ontouchmove={(e) => {
            handleTouchMove(e)
        }}
        ontouchend={clearLongPressTimer}
        ontouchcancel={clearLongPressTimer}
        role="textbox"
        tabindex="0"
        oninput={(e) => {
            autoComplete()
        }}
        onchange={(e) => {
            onchange(e)
        }}
        bind:this={inputDom}
        translate="no"
    >{value ?? ''}</div>
{/if}
    {#if showPopupEditorButton}
        <button
            type="button"
            class="absolute top-1.5 right-1.5 z-60 flex items-center justify-center w-7 h-7 rounded-md bg-darkbg/80 border border-darkborderc/70 text-textcolor2 hover:text-textcolor active:scale-95 backdrop-blur-xs opacity-70 focus:opacity-100 hover:opacity-100 transition-opacity touch-manipulation"
            title={language.hotkeyDesc.popupEditor}
            aria-label={language.hotkeyDesc.popupEditor}
            onpointerdown={(e) => e.stopPropagation()}
            onclick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                openPopupEditor()
            }}
        >
            <Maximize2 size={14} />
        </button>
    {/if}
    <div class="hidden absolute z-100 bg-bgcolor border border-darkborderc p-2 flex-col" bind:this={autoCompleteDom}>
        {#each autocompleteContents as content, i}
            <button class="w-full text-left py-1 px-2 bg-bgcolor" class:text-blue-500={selectingAutoComplete === i} onclick={() => {
                insertContent(content)
            }}>{content}</button>
        {/each}
    </div>
    {#if settingsStore.state.resizeTextarea}
    <div id="resize-handle" class="resize-handle  absolute -right-3 -bottom-3 w-10 h-10 pt-2 pl-2 pb-4 pr-4 z-1000 cursor-ns-resize touch-none [&>svg]:size-full" style:color="var(--risu-theme-darkborderc)" role="separator" bind:this={resizeHandle} onpointerdown={startResize}>
        {@html resizeIcon}
    </div>
    {/if}
</div>
<script lang="ts">
    import { Maximize2 } from '@lucide/svelte';
    import { textAreaSize, textAreaTextSize } from 'src/ts/gui/guisize'
    import { highlighter, getNewHighlightId, removeHighlight, AllCBS } from 'src/ts/gui/highlight'
    import { sleep } from 'src/ts/util';
    import { onDestroy, onMount } from 'svelte';
    import { disableHighlight, MobileGUI, popUpEditorStore } from 'src/ts/stores.svelte';
    import { settingsStore } from 'src/ts/stores/domain';
    import { isMobile, isMobileOrTablet } from 'src/ts/platform'
    import { hotkeyMatches } from 'src/ts/hotkey';
    import { language } from 'src/lang';
  import resizeIcon from 'src/etc/resizeIcon.svg?raw'
    interface Props {
        size?: 'xs'|'sm'|'md'|'lg'|'xl'|'default';
        autocomplete?: 'on'|'off';
        placeholder?: string;
        value: string;
        id?: string;
        padding?: boolean;
        margin?: "none"|"top"|"bottom"|"both";
        onInput?: any;
        fullwidth?: boolean;
        height?: '20'|'24'|'28'|'32'|'36'|'full'|'default'|'auto';
        className?: string;
        optimaizedInput?: boolean;
        highlight?: boolean;
        onchange?: (e: { currentTarget: HTMLTextAreaElement|HTMLDivElement }) => void;
        popupLanguage?: string;
    }

    let {
        size = 'default',
        autocomplete = 'off',
        placeholder = '',
        value = $bindable(),
        id = undefined,
        padding = true,
        margin = "none",
        onInput = () => {},
        fullwidth = false,
        height = 'default',
        className = '',
        optimaizedInput = true,
        highlight = false,
        onchange = () => {},
        popupLanguage = 'markdown'
    }: Props = $props();

    let sizeClass = $derived.by(() => {
        if (size === 'xs' || (size === 'default' && $textAreaTextSize === 0)) return 'text-xs'
        if (size === 'sm' || (size === 'default' && $textAreaTextSize === 1)) return 'text-sm'
        if (size === 'md' || (size === 'default' && $textAreaTextSize === 2)) return 'text-md'
        if (size === 'lg' || (size === 'default' && $textAreaTextSize === 3)) return 'text-lg'
        if (size === 'xl') return 'text-xl'
        return ''
    })

    let heightClass = $derived.by(() => {
        switch (height) {
            case '20': return 'h-20 min-h-20'
            case '24': return 'h-24 min-h-24'
            case '28': return 'h-28 min-h-28'
            case '32': return 'h-32 min-h-32'
            case '36': return 'h-36 min-h-36'
            case 'full': return 'h-full'
            case 'auto': return ''
            case 'default':
            default:
                switch ($textAreaSize) {
                    case -5: return 'h-20 min-h-20'
                    case -4: return 'h-24 min-h-24'
                    case -3: return 'h-28 min-h-28'
                    case -2: return 'h-32 min-h-32'
                    case -1: return 'h-36 min-h-36'
                    case 1: return 'h-44 min-h-48'
                    case 2: return 'h-48 min-h-56'
                    case 3: return 'h-52 min-h-64'
                    case 4: return 'h-56 min-h-72'
                    case 5: return 'h-60 min-h-80'
                    case 0:
                    default: return 'h-40 min-h-40'
                }
        }
    })

    let marginClass = $derived.by(() => {
        if (margin === 'bottom') return 'mb-4'
        if (margin === 'top') return 'mt-4'
        if (margin === 'both') return 'mb-2 mt-2'
        return ''
    })
    let selectingAutoComplete = $state(0)
    // TODO: Review if highlight prop can change dynamically - if so, this needs to be reactive
    // svelte-ignore state_referenced_locally
    let highlightId = highlight ? getNewHighlightId() : 0
    let inpa = $state(0)
    let highlightDom: HTMLDivElement = $state()
    let optiValue = $state(value)
    let autoCompleteDom: HTMLDivElement = $state()
    let autocompleteContents:string[] = $state([])
    let inputDom: HTMLDivElement = $state()
    let textareaInput = $state<HTMLDivElement>()
    let resizeHandle = $state<HTMLDivElement>()
    let isPopupEditing = $state(false)
    let longPressTimer: ReturnType<typeof setTimeout> | null = null
    let touchStartX = 0
    let touchStartY = 0
    const showPopupEditorButton = $derived(isMobileOrTablet() || $MobileGUI)

    function openPopupEditor() {
        if (isPopupEditing) return
        clearLongPressTimer()
        if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur()
        }
        isPopupEditing = true
        popUpEditorStore.value = value ?? ''
        popUpEditorStore.mode = 'default'
        popUpEditorStore.language = popupLanguage
        popUpEditorStore.open = true
    }

    function handlePopupEditorHotkey(e: KeyboardEvent): boolean {
        if (
            (e.ctrlKey || e.shiftKey || e.altKey)
            && hotkeyMatches(settingsStore.state.hotkeys?.find(hk => hk.action === 'popupEditor'), e)
        ) {
            e.preventDefault()
            openPopupEditor()
            return true
        }
        return false
    }

    function handlePopupEditorContextMenu(e: MouseEvent) {
        if (settingsStore.state.longPressToPopupEditor) {
            e.preventDefault()
            openPopupEditor()
        }
    }

    function clearLongPressTimer() {
        if (longPressTimer !== null) {
            clearTimeout(longPressTimer)
            longPressTimer = null
        }
    }

    function handleTouchStart(e: TouchEvent) {
        if (!settingsStore.state.longPressToPopupEditor || e.touches.length !== 1) {
            clearLongPressTimer()
            return
        }
        const touch = e.touches[0]
        touchStartX = touch.clientX
        touchStartY = touch.clientY
        clearLongPressTimer()
        longPressTimer = setTimeout(() => {
            longPressTimer = null
            openPopupEditor()
        }, 550)
    }

    function handleTouchMove(e: TouchEvent) {
        if (longPressTimer === null || e.touches.length !== 1) {
            clearLongPressTimer()
            return
        }
        const touch = e.touches[0]
        if (Math.abs(touch.clientX - touchStartX) > 10 || Math.abs(touch.clientY - touchStartY) > 10) {
            clearLongPressTimer()
        }
    }

    $effect(() => {
        if (isPopupEditing && !popUpEditorStore.open) {
            isPopupEditing = false
            value = popUpEditorStore.value
            onInput()
        }
    })

    const autoComplete = () => {
        if(isMobile){
            return
        }
        //autocomplete
        selectingAutoComplete = 0
        const sel = window.getSelection()
        if(!sel){
            return
        }

        const range = sel.getRangeAt(0)

        if(range){
            const qValue = (range.startContainer).textContent
            const splited = qValue.substring(0, range.startOffset).split('{{')
            if(splited.length === 1){
                hideAutoComplete()
                return
            }
            const qText = splited.pop()
            let filtered = AllCBS.filter((cb) => cb.startsWith(qText))
            if(filtered.length === 0){
                hideAutoComplete()
                return
            }
            filtered = filtered.slice(0, 10)
            autocompleteContents = filtered
        }

        const hlRect = highlightDom.getBoundingClientRect()
        const rect = range.getBoundingClientRect()
        if(rect.top === 0 && rect.left === 0){
            hideAutoComplete()
            return
        }
        const top = rect.top - hlRect.top + 15
        const left = rect.left - hlRect.left
        autoCompleteDom.style.top = top + 'px'
        autoCompleteDom.style.left = left + 'px'
        autoCompleteDom.style.display = 'flex'
    }

    const insertContent = (insertContent:string, type:'autoComplete'|'paste' = 'autoComplete') => {
        console.log(insertContent)
        const sel = window.getSelection()
        if(sel){
            const range = sel.getRangeAt(0)
            let content = (range.startContainer).textContent
            let contentStart = content.substring(0, range.startOffset)
            let contentEnd = content.substring(range.startOffset)
            if(type === 'autoComplete'){
                contentStart = contentStart.substring(0, contentStart.lastIndexOf('{{'))
                if(insertContent.endsWith(':')){
                    insertContent = `{{${insertContent}:`
                }
                else if(insertContent.startsWith('#')){
                    insertContent = `{{${insertContent} `
                }
                else{
                    insertContent = `{{${insertContent}}}`
                }
            }

            const cons = contentStart + insertContent + contentEnd
            range.startContainer.textContent = cons
            hideAutoComplete()

            try {
                sel.collapse(range.startContainer, contentStart.length + insertContent.length)                
            } catch (error) {}
            //invoke onInput
            
            try {
                inputDom.dispatchEvent(new Event('input'))
                inputDom.dispatchEvent(new Event('change'))
            } catch (error) {}
        }
    }

    const hideAutoComplete = () => {
        autoCompleteDom.style.display = 'none'
        selectingAutoComplete = 0
        autocompleteContents = []
    }

    onMount(() => {
        highlighter(highlightDom, highlightId)
    })

    onDestroy(() => {
        clearLongPressTimer()
        removeHighlight(highlightId)
    })

    const highlightChange = async (value:string, highlightId:number) => {
        await sleep(1)
        highlighter(highlightDom, highlightId)
    }

    const handleKeyDown = (e:KeyboardEvent) => {
        if(autocompleteContents.length >= 1){
            switch(e.key){
                case 'ArrowDown':
                    selectingAutoComplete = Math.min(selectingAutoComplete + 1, autocompleteContents.length - 1)
                    e.preventDefault()
                    return
                case 'ArrowUp':
                    selectingAutoComplete = Math.max(selectingAutoComplete - 1, 0)
                    e.preventDefault()
                    return
                case 'Enter':
                case 'Tab':
                    e.preventDefault()
                    insertContent(autocompleteContents[selectingAutoComplete])
                    return
                case 'Escape':
                    hideAutoComplete()
                    return
            }
        }
        if(e.key === 'Enter'){
            e.stopPropagation()
            e.preventDefault()
            insertTextAtSelection('\n')
        }
    }

    function insertTextAtSelection(txt:string) {

        txt = txt.replace(/\r/g, '')

        let div = inputDom;
        let sel = window.getSelection();
        let text = div.textContent;
        let before = Math.min(sel.focusOffset, sel.anchorOffset);
        let after = Math.max(sel.focusOffset, sel.anchorOffset);
        let afterStr = text.substring(after);
        if (afterStr == "") afterStr = "\n";
        div.textContent = text.substring(0, before) + txt + afterStr;
        sel.removeAllRanges();
        let range = document.createRange();
        range.setStart(div.childNodes[0], before + txt.length);
        range.setEnd(div.childNodes[0], before + txt.length);
        sel.addRange(range);
        try {
            inputDom.dispatchEvent(new Event('input'))
            inputDom.dispatchEvent(new Event('change'))
        } catch (error) {}
    }
        
    $effect.pre(() => {
        optiValue = value
    });
    $effect.pre(() => {
        highlightChange(value, highlightId)
    });

    function startResize(event: PointerEvent) {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        event.preventDefault();
        const startY = event.clientY;
        const startHeight = textareaInput.offsetHeight;

        resizeHandle.setPointerCapture(event.pointerId);

        function resize(event: PointerEvent) {
            const deltaY = event.clientY - startY;
            textareaInput.style.height = `${startHeight + deltaY}px`;
        }

         function stopResize() {
      resizeHandle.removeEventListener('pointermove', resize);
      resizeHandle.removeEventListener('pointerup', stopResize);
      resizeHandle.removeEventListener('pointercancel', stopResize);
    }

    resizeHandle.addEventListener('pointermove', resize);
    resizeHandle.addEventListener('pointerup', stopResize);
    resizeHandle.addEventListener('pointercancel', stopResize);
    }

</script>