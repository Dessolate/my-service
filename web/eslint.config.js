import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Dune-style guardrails: keep UI code deterministic and easy for agents to maintain.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.name='useEffect'], CallExpression[callee.property.name='useEffect']",
          message:
            "Avoid useEffect in UI code. Use TanStack Query for async data or derive state during render.",
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "Place all network calls inside src/api/ instead of calling fetch directly in UI components.",
        },
      ],
    },
  },
  {
    // Network boundary: only src/api/** may call fetch directly.
    files: ["src/api/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-globals": "off",
    },
  },
);
