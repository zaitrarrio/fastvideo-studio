// The player's icons, drawn here: a typed symbol (a skip or full-screen sign) depends on the viewer's fonts.
const svg = (d) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">${d}</svg>`;
const line = (d) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
const SPEAKER = '<path d="M2 6h2.5L8 3v10L4.5 10H2z"/>';
export const ICONS = {
  play: svg('<path d="M4 2.5v11l9-5.5z"/>'),
  pause: svg('<path d="M4 3h3v10H4zM9 3h3v10H9z"/>'),
  prev: svg('<path d="M3 3h2v10H3zM13 3v10L6 8z"/>'),
  next: svg('<path d="M11 3h2v10h-2zM3 3v10l7-5z"/>'),
  full: svg(line("M6 2H2v4M10 2h4v4M14 10v4h-4M2 10v4h4")),
  sound: svg(SPEAKER + line("M10.5 6a3 3 0 0 1 0 4M12.5 4a6 6 0 0 1 0 8")),
  muted: svg(SPEAKER + line("M10.5 6l4 4M14.5 6l-4 4")),
};
