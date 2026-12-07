import { defineConfig } from "vite";

export default defineConfig({
  build: {
    lib: {
      entry: { index: "src/index.ts", compile: "src/compile.ts", cli: "src/cli.ts" },
      formats: ["es"],
    },
    rollupOptions: { external: /^[^./]/ },
    minify: false,
    target: "es2022",
  },
});
