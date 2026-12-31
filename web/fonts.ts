import { fontOrigin, fontPrefix, fontType } from "../src/fonts";

// Tern uses window.fetch for standalone fonts. Its fontUrl option would send
// missing codepoints to a daemon instead (stencil-hq/tern#2147). Keep Tern's
// own script selection, digest checks and cache keys intact.
export function routeFonts(browser: Window) {
  const fetch = browser.fetch.bind(browser);
  browser.fetch = (input, init) => {
    if (input instanceof Request && input.method === "GET" && input.url.startsWith(fontOrigin)) {
      const path = input.url.slice(fontOrigin.length);
      if (fontType(path)) return fetch(new Request(fontPrefix + path, input), init);
    }
    return fetch(input, init);
  };
}
