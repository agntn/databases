import { join } from "node:path";
import oxfmt from "@agntn/ox/oxfmt";
import oxlint from "@agntn/ox/oxlint";
import { defineConfig } from "vite-plus";

const [severity, options] = oxlint.rules["typescript/prefer-readonly-parameter-types"];

export default defineConfig({
  /** The site in docs/ is formatted by its own rules. */
  fmt: { ...oxfmt, ignorePatterns: ["dist", "docs"] },
  lint: {
    ...oxlint,
    rules: {
      ...oxlint.rules,
      "typescript/prefer-readonly-parameter-types": [
        severity,
        {
          ...options,
          allow: [
            ...options.allow,
            { from: "lib", name: ["Error", "RegExp"] },
            /* A budget exists to be marked; a provider and a child result are only read. */
            { from: "file", name: ["CellBudget", "ChildResult", "Provider"] },
            /* The SQLite connection and statement are handles; the guard installs a callback. */
            { from: "package", name: ["DatabaseSync", "StatementSync"], package: "node:sqlite" },
          ],
        },
      ],
    },
    overrides: [
      {
        /** Tests build mutable fixtures and need no API docs. */
        files: ["test/**/*.ts"],
        rules: {
          "jsdoc/require-param": "off",
          "jsdoc/require-returns": "off",
          "typescript/prefer-readonly-parameter-types": "off",
        },
      },
    ],
    ignorePatterns: ["dist", "docs"],
  },
  test: {
    alias: {
      "@agntn/databases/d1/binding": join(import.meta.dirname, "src/providers/d1/binding.ts"),
    },
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 30_000,
  },
});
