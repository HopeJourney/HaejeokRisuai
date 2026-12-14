/**
 * Ultra-lightweight reactive bridge for RisuHelper so App.svelte, DefaultChatScreen.svelte,
 * and RisuHelperDockButton.svelte never pull the full RisuHelper chunk into the initial bundle.
 */

export const risuHelperBridge = $state<{
  open: boolean;
  pendingChatInput: { nonce: number; text: string } | null;
}>({
  open: false,
  pendingChatInput: null,
});
