import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";
import globals from "globals";

export default defineConfig([
  globalIgnores([".next/**", "next-env.d.ts"]),
  js.configs.recommended,
  ...nextVitals,
  ...nextTypescript,
  { files: ["public/sw.js"], languageOptions: { globals: globals.serviceworker } },
  { files: ["*.config.{ts,mjs}"], languageOptions: { globals: globals.node } },
  {
    // The one image is a 28-pixel SVG from /public; next/image has nothing to optimise.
    rules: { "@next/next/no-img-element": "off" },
  },
]);
