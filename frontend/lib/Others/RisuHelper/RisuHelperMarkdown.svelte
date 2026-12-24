<script lang="ts">
    import { renderHelperMarkdown } from "src/ts/risuHelper/markdown";

    let {
        content,
        onCopy,
    }: {
        content: string;
        onCopy?: (text: string) => void;
    } = $props();

    const html = $derived(renderHelperMarkdown(content));

    function handleClick(e: MouseEvent) {
        const target = e.target as HTMLElement | null;
        const btn = target?.closest("[data-rh-copy-code]") as HTMLElement | null;
        if (!btn) return;
        const card = btn.closest(".rh-code-card");
        const codeEl = card?.querySelector("pre code");
        const text = codeEl?.textContent ?? "";
        if (text && onCopy) {
            onCopy(text);
        }
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="rh-md text-xs leading-relaxed text-textcolor break-words" onclick={handleClick}>
    {@html html}
</div>

<style>
    .rh-md :global(*:first-child) {
        margin-top: 0;
    }
    .rh-md :global(*:last-child) {
        margin-bottom: 0;
    }
    .rh-md :global(p) {
        margin: 0.45em 0;
    }
    .rh-md :global(h1),
    .rh-md :global(h2),
    .rh-md :global(h3),
    .rh-md :global(h4) {
        font-weight: 700;
        line-height: 1.35;
        margin: 0.75em 0 0.35em;
    }
    .rh-md :global(h1) { font-size: 1.15em; }
    .rh-md :global(h2) { font-size: 1.08em; }
    .rh-md :global(h3) { font-size: 1.02em; }

    .rh-md :global(ul),
    .rh-md :global(ol) {
        margin: 0.4em 0;
        padding-left: 1.35em;
    }
    .rh-md :global(ul) { list-style-type: disc; }
    .rh-md :global(ol) { list-style-type: decimal; }
    .rh-md :global(li) {
        margin: 0.2em 0;
    }

    .rh-md :global(blockquote) {
        margin: 0.5em 0;
        padding: 0.3em 0.75em;
        border-left: 3px solid var(--color-borderc, currentColor);
        background-color: color-mix(in srgb, var(--color-bgcolor, transparent) 60%, transparent);
        opacity: 0.92;
        border-radius: 0 0.375rem 0.375rem 0;
    }

    .rh-md :global(hr) {
        border: none;
        border-top: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        margin: 0.75em 0;
    }

    .rh-md :global(a) {
        text-decoration: underline;
        text-underline-offset: 2px;
        opacity: 0.92;
        overflow-wrap: anywhere;
    }
    .rh-md :global(a:hover) {
        opacity: 1;
    }

    .rh-md :global(:not(pre) > code) {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 0.92em;
        padding: 0.1em 0.35em;
        border-radius: 0.25rem;
        background-color: var(--color-bgcolor, rgba(128, 128, 128, 0.15));
        border: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.25));
        overflow-wrap: anywhere;
    }

    .rh-md :global(table) {
        width: 100%;
        border-collapse: collapse;
        margin: 0.55em 0;
        font-size: 0.95em;
        display: block;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior-x: contain;
    }
    .rh-md :global(th),
    .rh-md :global(td) {
        border: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        padding: 0.3em 0.55em;
        text-align: left;
    }
    .rh-md :global(th) {
        background-color: var(--color-bgcolor, rgba(128, 128, 128, 0.12));
        font-weight: 600;
    }

    .rh-md :global(.rh-code-card) {
        margin: 0.55em 0;
        border-radius: 0.5rem;
        border: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        background-color: var(--color-bgcolor, rgba(0, 0, 0, 0.2));
        overflow: hidden;
    }
    .rh-md :global(.rh-code-head) {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0.25rem 0.6rem;
        background-color: var(--color-darkbg, rgba(0, 0, 0, 0.25));
        border-bottom: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        font-size: 10px;
        color: var(--color-textcolor2, inherit);
    }
    .rh-md :global(.rh-code-lang) {
        font-weight: 700;
        letter-spacing: 0.03em;
    }
    .rh-md :global(.rh-code-copy) {
        padding: 0.1rem 0.45rem;
        border-radius: 0.25rem;
        border: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        background-color: transparent;
        color: inherit;
        cursor: pointer;
        font-size: 10px;
    }
    .rh-md :global(.rh-code-copy:hover) {
        background-color: var(--color-selected, rgba(128, 128, 128, 0.2));
        color: var(--color-textcolor, inherit);
    }
    .rh-md :global(.rh-code-pre) {
        margin: 0;
        padding: 0.6rem 0.7rem;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior-x: contain;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        line-height: 1.5;
        white-space: pre;
    }
    @media (pointer: coarse) {
        .rh-md :global(.rh-code-copy) {
            padding: 0.25rem 0.6rem;
            font-size: 11px;
        }
    }

    .rh-md :global(.rh-thoughts) {
        margin: 0.45em 0 0.65em;
        border-radius: 0.5rem;
        border: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.3));
        background-color: color-mix(in srgb, var(--color-bgcolor, transparent) 75%, transparent);
        overflow: hidden;
    }
    .rh-md :global(.rh-thoughts-summary) {
        padding: 0.35rem 0.65rem;
        font-size: 11px;
        font-weight: 600;
        color: var(--color-textcolor2, inherit);
        cursor: pointer;
        user-select: none;
        list-style: disclosure-closed inside;
        background-color: color-mix(in srgb, var(--color-darkbg, transparent) 80%, transparent);
    }
    .rh-md :global(.rh-thoughts[open] > .rh-thoughts-summary) {
        list-style: disclosure-open inside;
        border-bottom: 1px solid var(--color-darkborderc, rgba(128, 128, 128, 0.25));
    }
    .rh-md :global(.rh-thoughts-summary:hover) {
        color: var(--color-textcolor, inherit);
    }
    .rh-md :global(.rh-thoughts-body) {
        padding: 0.5rem 0.7rem;
        font-size: 11px;
        line-height: 1.55;
        color: var(--color-textcolor2, inherit);
        max-height: 18rem;
        overflow-y: auto;
        overscroll-behavior: contain;
    }
</style>
