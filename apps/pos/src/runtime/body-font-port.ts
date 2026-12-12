import { Directory, File, Paths } from "expo-file-system";
import { loadAsync } from "expo-font";
import { Platform } from "react-native";

import type { BodyFontPort, FontFormat } from "../ui/body-font.ts";

/** iOS and Android: the font file lives in the app's documents, so a restart offline still shows it. */
const nativePort = (): BodyFontPort => {
  const dir = new Directory(Paths.document, "fonts");
  return {
    formats: ["ttf", "otf"],
    cached: (name) => {
      const file = new File(dir, name);
      return Promise.resolve(file.exists ? file.uri : undefined);
    },
    store: async (name, _format, bytes) => {
      dir.create({ intermediates: true, idempotent: true });
      // Only the current upload is kept: older versions and removed fonts would only fill the disk.
      for (const entry of dir.list()) if (entry.name !== name) entry.delete();
      const file = new File(dir, name);
      file.create({ overwrite: true });
      await file.write(bytes);
      return file.uri;
    },
    register: (family, source) => loadAsync({ [family]: source as string }),
  };
};

/**
 * Web and desktop register the bytes through the FontFace API: no blob: URL, so the desktop CSP (`font-src 'self'
 * data:`) still holds. shortcut: no offline copy here, so a till that starts offline shows the curated font; upgrade
 * by keeping the bytes in the local SQLite store if web tills need it offline.
 */
const webPort = (): BodyFontPort => ({
  formats: ["woff2", "ttf", "otf"] satisfies FontFormat[],
  cached: () => Promise.resolve(undefined),
  store: (_name, _format, bytes) => Promise.resolve(bytes),
  register: async (family, source) => {
    const face = new FontFace(family, source as Uint8Array<ArrayBuffer>);
    await face.load();
    document.fonts.add(face);
  },
});

export const bodyFontPort = (): BodyFontPort => (Platform.OS === "web" ? webPort() : nativePort());
