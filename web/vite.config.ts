import { constants, brotliCompress } from "node:zlib";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const backendTarget = process.env.VITE_SERVERSENTINEL_API_TARGET ?? "http://localhost:8080";
const backendWsTarget = backendTarget.replace(/^http/, "ws");

const compressBrotli = promisify(brotliCompress);

function vendorChunk(id: string) {
  if (!/[\\/]node_modules[\\/]/.test(id)) return undefined;
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react-vendor";
  if (/[\\/]node_modules[\\/](echarts|zrender)[\\/]/.test(id)) return "echarts-vendor";
  // Keep the WebGL addon out of this chunk: it loads on demand.
  if (/[\\/]node_modules[\\/]@xterm[\\/](?!addon-webgl)/.test(id)) return "xterm-vendor";
  if (/[\\/]node_modules[\\/](?:@codemirror[\\/](?:lang-|legacy-modes)|@lezer[\\/](?:javascript|markdown|json|yaml|html|css)[\\/])/.test(id)) {
    return undefined;
  }
  if (/[\\/]node_modules[\\/](@codemirror|@lezer|style-mod|w3c-keyname|crelt)[\\/]/.test(id)) {
    return "codemirror-vendor";
  }
  return undefined;
}

function assertLazyCodeMirror(): Plugin {
  return {
    name: "serversentinel-assert-lazy-codemirror",
    apply: "build",
    enforce: "post",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        for (const [tag] of html.matchAll(/<link\b[^>]*>/g)) {
          if (!/\brel=["']modulepreload["']/.test(tag)) continue;
          const href = /\bhref=["']([^"']+)["']/.exec(tag)?.[1]?.replace(/^\//, "");
          const chunk = href ? ctx.bundle?.[href] : undefined;
          if (chunk?.type === "chunk" && Object.keys(chunk.modules).some((id) => /[\\/]node_modules[\\/](?:@codemirror|@uiw[\\/]react-codemirror)[\\/]/.test(id))) {
            throw new Error(`CodeMirror must remain lazy, but ${href} is modulepreloaded by index.html`);
          }
        }
        return html;
      }
    }
  };
}

function chunkName(moduleIds: readonly string[]) {
  const packages = moduleIds.map((id) => /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(id)?.[1]);
  if (packages.length === 0 || packages.some((name) => name === undefined)) return undefined;
  return packages[0]!.replace("@", "").replace(/[\\/]/g, "-");
}

function precompressAssets(): Plugin {
  const compressible = /\.(?:js|mjs|css|html|json|svg|txt|webmanifest|map)$/;
  return {
    name: "serversentinel-precompress-assets",
    apply: "build",
    enforce: "post",
    async writeBundle(options, bundle) {
      const outputDirectory = options.dir ?? resolve("dist");
      const written = await Promise.all(
        Object.entries(bundle).map(async ([fileName, chunk]) => {
          if (!compressible.test(fileName)) return 0;
          const source = chunk.type === "chunk" ? chunk.code : chunk.source;
          const body = typeof source === "string" ? Buffer.from(source) : Buffer.from(source);
          if (body.byteLength < 512) return 0;
          const target = resolve(outputDirectory, fileName);
          const brotli = await compressBrotli(body, {
            params: {
              [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              [constants.BROTLI_PARAM_QUALITY]: 11,
              [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength
            }
          });
          if (brotli.byteLength >= body.byteLength) return 0;
          await writeFile(`${target}.br`, brotli);
          return 1;
        })
      );
      const count = written.reduce((total, value) => total + value, 0);
      this.info(`precompressed ${count} assets as .br`);
    }
  };
}

function preloadFonts(base: string): Plugin {
  return {
    name: "serversentinel-preload-fonts",
    apply: "build",
    enforce: "post",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const fonts = Object.keys(ctx.bundle ?? {}).filter((fileName) => /(?:^|\/)switzer-[^/]+\.woff2$/i.test(fileName)).sort();
        return {
          html,
          tags: fonts.map((fileName) => ({
            tag: "link",
            attrs: {
              rel: "preload",
              as: "font",
              type: "font/woff2",
              href: `${base}${fileName}`,
              crossorigin: ""
            },
            injectTo: "head-prepend" as const
          }))
        };
      }
    }
  };
}

export default defineConfig(({ command }) => ({
  plugins: [react(), ...(command === "build" ? [preloadFonts("/"), assertLazyCodeMirror(), precompressAssets()] : [])],
  build: {
    rollupOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: (id) => vendorChunk(id) ?? null },
            // Everything the first paint needs, instead of a dozen tiny files the browser queues for.
            { name: "shell", tags: ["$initial"] }
          ]
        },
        chunkFileNames(chunk) {
          const readableName = /^(?:dist|index|index\.esm|src)$/.test(chunk.name)
            ? chunkName(chunk.moduleIds) ?? chunk.name
            : chunk.name;
          return `assets/${readableName}-[hash].js`;
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: backendTarget,
        changeOrigin: false
      },
      "/ws": {
        target: backendWsTarget,
        changeOrigin: false,
        ws: true
      }
    }
  }
}));
