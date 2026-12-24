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

/**
 * Minimum viewport width (px) at which RisuHelper can dock side-by-side
 * (covers Galaxy Fold unfolded ~673-904px, tablets, and desktops).
 */
export const RISU_HELPER_DOCK_MIN_WIDTH = 680;

export function shouldUseRisuHelperOverlay(
  viewportWidth: number,
  mobileGUI: boolean,
  settingsOpen: boolean,
): boolean {
  if (mobileGUI || settingsOpen) return true;
  if (viewportWidth > 0 && viewportWidth < RISU_HELPER_DOCK_MIN_WIDTH) {
    return true;
  }
  return false;
}
