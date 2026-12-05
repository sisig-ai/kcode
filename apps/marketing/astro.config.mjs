import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://kcode.local",
  server: {
    port: Number(process.env.PORT ?? 4173),
  },
});
