import { defineConfig } from "vite";

/** Makes one file that runs anywhere with Node, next to the site, so that people can download it. */
export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: "src/main.ts", outDir: "../web/dist", emptyOutDir: false, target: "node22", minify: false,
    rolldownOptions: { output: { entryFileNames: "duets-agent.mjs", codeSplitting: false } },
  },
});
