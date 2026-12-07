import { defineConfig } from "vite";
import { gui } from "@opencode/plugin/gui/vite";

// Official preset: compiles Solid JSX into one CommonJS file, inlines dynamic
// imports and keeps the app-provided modules (Solid, Effect, OpenCode) external.
export default defineConfig({
  plugins: [gui({ entry: "src/gui.tsx", outFile: "dist/gui-experimental.cjs" })],
});
