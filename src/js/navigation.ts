import { dom, hideAlert, switchView } from './ui.js';
import { state } from './state.js';
import { reloadIfOutdated } from './pwa.js';

/** Closes an alert or dialog that covers the tool. Returns whether there was one. */
function closeMessage() {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
    const isAlertOpen = !dom.alertModal.classList.contains('hidden');
    dialog?.close();
    hideAlert();
    return isAlertOpen || dialog !== null;
}

/**
 * Lets the browser's Back button close a tool instead of leaving the site, which
 * would lose the open files. main.ts adds a history entry each time a tool opens.
 */
export function closeToolOnBack() {
    // Left over when the page was reloaded with a tool open.
    if (history.state?.tool) history.replaceState(null, '');

    dom.backToGridBtn.addEventListener('click', () => {
        switchView('grid');
        if (reloadIfOutdated()) return;
        if (history.state?.tool) history.back();
    });

    window.addEventListener('popstate', () => {
        const isToolEntry = Boolean(history.state?.tool);
        if (!state.activeTool) {
            if (isToolEntry) history.back(); // Its files are gone, so there is nothing to show.
            return;
        }
        if (isToolEntry) return;

        const isWorking = !dom.loaderModal.classList.contains('hidden');
        if (isWorking || closeMessage()) {
            // Stay in the tool. This has to be its existing entry: Chrome skips entries
            // that were added without a click, so the next Back would leave the site.
            history.forward();
        } else {
            dom.backToGridBtn.click();
        }
    });
}
