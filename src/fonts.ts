// Tern's standalone catalog. Only versioned Noto font files may cross this proxy.
export const fontOrigin = "https://raw.githubusercontent.com";
export const fontPrefix = "/runtime/fonts";

const cjk =
  /^\/notofonts\/noto-cjk\/[a-f0-9]{40}\/Sans\/OTF\/SimplifiedChinese\/NotoSansCJKsc-Regular\.otf$/;
const noto =
  /^\/google\/fonts\/[a-f0-9]{40}\/ofl\/noto[a-z]+\/Noto[A-Za-z]+%5B(?:wdth,)?wght%5D\.ttf$/;

export function fontType(path: string): string | undefined {
  if (cjk.test(path)) return "font/otf";
  if (noto.test(path)) return "font/ttf";
}
