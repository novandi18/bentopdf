import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// -------------------- MOCKS --------------------
const reloadIfOutdated = vi.hoisted(() => vi.fn());
vi.mock('@/js/pwa', () => ({ reloadIfOutdated }));

// -------------------- HELPERS --------------------
const SHELL = [
  'grid-view', 'tool-interface', 'tool-content', 'loader-modal', 'alert-modal', 'hero-section', 'features-section',
  'tools-header',
];
const byId = (id: string) => document.getElementById(id);
const isToolOpen = () => !byId('tool-interface').classList.contains('hidden');

let popstate: EventListener;
let state: typeof import('@/js/state').state;
let closed: ReturnType<typeof vi.fn>;

// Does what main.ts does when a tool card is clicked.
function openTool(id: string) {
  state.activeTool = id;
  byId('tool-interface').classList.remove('hidden');
  history.pushState({ tool: id }, '');
}

/** Runs the action, and waits until the history has moved that many times. */
async function move(action: () => void, times = 1) {
  const moved = vi.fn();
  window.addEventListener('popstate', moved);
  action();
  await vi.waitFor(() => expect(moved).toHaveBeenCalledTimes(times));
  window.removeEventListener('popstate', moved);
}

const goBack = () => move(() => history.back());

/** Goes back while something keeps the tool open, which returns to its history entry. */
async function goBackInTool(id: string) {
  await move(() => history.back(), 2);
  expect(history.state).toEqual({ tool: id });
}

async function start() {
  vi.resetModules();
  ({ state } = await import('@/js/state'));
  const { closeToolOnBack } = await import('@/js/navigation');
  const add = vi.spyOn(window, 'addEventListener');
  closeToolOnBack();
  popstate = add.mock.calls.find(([type]) => type === 'popstate')[1] as EventListener;
  byId('back-to-grid').addEventListener('click', closed);
}

// -------------------- TESTS --------------------
describe('Back button', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    reloadIfOutdated.mockReturnValue(false);
    closed = vi.fn();
    document.body.innerHTML =
      `<button id="back-to-grid"></button><button id="extended-mode"><span></span></button>${SHELL.map((id) => `<div id="${id}"></div>`).join('')}`;
    byId('loader-modal').classList.add('hidden');
    byId('alert-modal').classList.add('hidden');
    byId('tool-interface').classList.add('hidden');
    history.pushState({ page: 'home' }, ''); // The entry that a tool returns to.
    await start();
  });

  afterEach(() => {
    window.removeEventListener('popstate', popstate);
    vi.restoreAllMocks();
  });

  it('should close the open tool like the button in the page does', async () => {
    openTool('merge');
    await goBack();

    expect(isToolOpen()).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1); // Tools use this click to clean up.
    expect(state.activeTool).toBeNull();
    expect(history.state).toEqual({ page: 'home' });
  });

  it('should drop the entry when the tool is closed in the page', async () => {
    openTool('merge');
    await move(() => byId('back-to-grid').click());

    expect(isToolOpen()).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(history.state).toEqual({ page: 'home' }); // The next Back leaves, instead of doing nothing.
  });

  it('should not go back further when a tool fails before it has an entry', async () => {
    const back = vi.spyOn(history, 'back');
    state.activeTool = 'merge';
    byId('back-to-grid').click();
    expect(back).not.toHaveBeenCalled();
  });

  it('should not close the tool while it is working', async () => {
    openTool('word-to-pdf');
    byId('loader-modal').classList.remove('hidden');
    const push = vi.spyOn(history, 'pushState');
    await goBackInTool('word-to-pdf');
    await goBackInTool('word-to-pdf');
    expect(isToolOpen()).toBe(true);
    expect(closed).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled(); // Chrome would skip such an entry, and leave the site.

    byId('loader-modal').classList.add('hidden');
    await goBack();
    expect(isToolOpen()).toBe(false);
    expect(history.state).toEqual({ page: 'home' });
  });

  it('should first close an alert that covers the tool', async () => {
    openTool('merge');
    byId('alert-modal').classList.remove('hidden');
    await goBackInTool('merge');
    expect(byId('alert-modal').classList.contains('hidden')).toBe(true);
    expect(isToolOpen()).toBe(true);

    await goBack();
    expect(isToolOpen()).toBe(false);
  });

  it('should first close a dialog that covers the tool', async () => {
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    openTool('merge');
    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    await goBackInTool('merge');
    expect(dialog.open).toBe(false);
    expect(isToolOpen()).toBe(true);

    await goBack();
    expect(isToolOpen()).toBe(false);
  });

  it('should ignore links to a section of the page', async () => {
    const changed = new Promise((resolve) => window.addEventListener('hashchange', resolve, { once: true }));
    location.hash = '#tools-header';
    await changed;
    expect(closed).not.toHaveBeenCalled();
    await goBack();
    expect(closed).not.toHaveBeenCalled();
  });

  it('should not reopen a closed tool with Forward', async () => {
    openTool('merge');
    await goBack();
    await move(() => history.forward(), 2);

    expect(history.state).toEqual({ page: 'home' });
    expect(isToolOpen()).toBe(false);
  });

  it('should clear the entry that is left after a reload', async () => {
    history.pushState({ tool: 'merge' }, '');
    window.removeEventListener('popstate', popstate);
    await start();
    expect(history.state).toBeNull();
  });

  it('should reload instead when a new version is waiting for the tool to close', () => {
    const back = vi.spyOn(history, 'back');
    openTool('merge');
    reloadIfOutdated.mockReturnValue(true);
    byId('back-to-grid').click();

    expect(isToolOpen()).toBe(false);
    expect(back).not.toHaveBeenCalled();
  });
});
