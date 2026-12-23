/// <reference types="vitest" />
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

// Shared configuration for all test workspaces
const sharedConfig = ({ mode }: { mode: string }) => {
    const env = loadEnv(mode, process.cwd(), "");

    return {
        plugins: [react()],
        resolve: {
            alias: {
                "@": path.resolve(__dirname, "./"),
            },
            conditions: ["node", "default"],
            extensionAlias: {
                ".js": [".js", ".ts", ".tsx"],
                ".mjs": [".mjs", ".mts"],
                ".cjs": [".cjs", ".cts"],
            },
        },
        define: {
            "process.env": env,
        },
    };
};

export default defineConfig(({ mode }) => ({
    ...sharedConfig({ mode }),
    test: {
        // Project configuration for separating unit and integration tests
        projects: [
            {
                extends: true,
                test: {
                    name: "unit",
                    environment: "happy-dom",
                    globals: true,
                    setupFiles: ["__tests__/setup.ts"],
                    include: ["__tests__/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
                    exclude: [
                        "node_modules",
                        "dist",
                        ".next",
                        "__tests__/**/*.integration.test.{js,mjs,cjs,ts,mts,cts,jsx,tsx}",
                    ],
                    server: {
                        deps: {
                            inline: ["next-auth", "next/server", "@auth/core"],
                        },
                    },
                },
            },
            {
                extends: true,
                test: {
                    name: "integration",
                    environment: "node",
                    globals: true,
                    setupFiles: ["__tests__/integration/setup.ts"],
                    include: ["__tests__/**/*.integration.test.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
                    exclude: ["node_modules", "dist", ".next"],
                    // Each file gets its own process, and with it its own in-memory PGlite
                    // (see __tests__/db/test-db.ts), so files can run in parallel.
                    pool: "forks",
                    // One per vCPU on a GitHub runner. Vitest's default, cores - 1, would take
                    // nearly the whole laptop while the pre-push hook also runs validate.
                    maxWorkers: 4,
                    // Vitest rejects projects with different maxWorkers in the same group.
                    sequence: { groupOrder: 1 },
                    server: {
                        deps: {
                            inline: ["next-auth", "next/server", "@auth/core"],
                        },
                    },
                },
            },
        ],
    },
}));
