export const state = {
    activeTool: null,
    files: [],
    pdfDoc: null,
    pdfPages: [],
};

// Resets the state when switching views or completing an operation.
export function resetState() {
    state.activeTool = null;
    state.files = [];
    state.pdfDoc = null;
    state.pdfPages = [];
    document.getElementById('tool-content').innerHTML = '';
}