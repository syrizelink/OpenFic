import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite-plus";

const srcPath = fileURLToPath(new URL("./src", import.meta.url));
const frontendVersion = (
  JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

interface ReleaseChangelogEntry {
  version: string;
  date: string | null;
  compareUrl: string | null;
  markdown: string;
}

function loadReleaseChangelog(targetVersion: string): ReleaseChangelogEntry | null {
  const changelogUrl = new URL("../CHANGELOG.md", import.meta.url);
  if (!existsSync(changelogUrl)) return null;

  const content = readFileSync(changelogUrl, "utf8");
  const normalizedTarget = targetVersion.replace(/^v/, "");
  const lines = content.split(/\r?\n/);
  const headingPattern =
    /^##\s+(?:\[([^\]\s]+)\](?:\(([^)]+)\))?|([^\s(]+))(?:\s*\((\d{4}-\d{2}-\d{2})\))?\s*$/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = headingPattern.exec(lines[i]);
    if (!match) continue;

    const headingVersion = (match[1] ?? match[3] ?? "").replace(/^v/, "");
    if (headingVersion !== normalizedTarget) continue;

    const bodyLines: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^##\s+/.test(lines[j])) break;
      bodyLines.push(lines[j]);
    }

    const markdown = bodyLines.join("\n").trim();
    if (!markdown) return null;

    return {
      version: normalizedTarget,
      date: match[4] ?? null,
      compareUrl: match[2] ?? null,
      markdown,
    };
  }

  return null;
}

const currentChangelog = loadReleaseChangelog(frontendVersion);

function cacheFontResponseHeaders(): Plugin {
  return {
    name: "cache-font-response-headers",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (/\.(woff2?|ttf|otf|eot)(?:\?.*)?$/i.test(request.url ?? "")) {
          response.setHeader("Cache-Control", "public, max-age=3600");
        }
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const backendTarget = (env.VITE_BACKEND_URL || "http://127.0.0.1:8000").replace(/\/+$/, "");

  return {
    define: {
      __OPENFIC_FRONTEND_VERSION__: JSON.stringify(frontendVersion),
      __OPENFIC_CHANGELOG__: JSON.stringify(currentChangelog),
    },
    plugins: [...(react() as unknown as Plugin[]), cacheFontResponseHeaders()],
    resolve: {
      alias: {
        "@": srcPath,
      },
    },
    build: {
      outDir: "dist",
      target: "esnext",
      rolldownOptions: {
        output: {
          assetFileNames: (assetInfo) => {
            const name = assetInfo.name ?? "";
            return /\.(?:woff2?|ttf|otf|eot)$/i.test(name)
              ? "fonts/[name][extname]"
              : "assets/[name]-[hash][extname]";
          },
        },
      },
    },
    server: {
      host: "127.0.0.1",
      port: 9000,
      cors: true,
      proxy: {
        "/plugin-assets": {
          target: backendTarget,
          changeOrigin: true,
        },
        "/api": {
          target: backendTarget,
          changeOrigin: true,
          ws: true,
        },
        "/icons": {
          target: backendTarget,
          changeOrigin: true,
        },
        "/socket.io": {
          target: backendTarget,
          changeOrigin: true,
          ws: true,
        },
        "/covers": {
          target: backendTarget,
          changeOrigin: true,
        },
        "/character-images": {
          target: backendTarget,
          changeOrigin: true,
        },
        "/agent-attachments": {
          target: backendTarget,
          changeOrigin: true,
        },
      },
    },
  };
});
