import {deriveAccent} from './theme/deriveAccent';

// Refresh the cached boot palette before the cover paints, even if Matugen
// changed the wallpaper while the window was closed.
try {
  if (localStorage.getItem('vice-theme') === 'matugen') {
    const request = new XMLHttpRequest();
    request.open('GET', '/api/matugen-color', false);
    request.send();
    if (request.status === 200) {
      const {color} = JSON.parse(request.responseText) as {color?: string};
      if (color && /^#[0-9a-f]{6}$/i.test(color)) {
        const {ramp} = deriveAccent(color);
        localStorage.setItem('vice-custom-accent', color.toLowerCase());
        localStorage.setItem('vice-custom-bg', ramp.bg);
        localStorage.setItem('vice-custom-base', ramp.base);
      }
    }
  }
} catch {
  // Use the last cached palette if the daemon or storage is unavailable.
}
