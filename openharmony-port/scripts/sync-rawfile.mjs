import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const portRoot = resolve(here, "..");
const repoRoot = resolve(portRoot, "..");
const sourceApp = resolve(repoRoot, "app");
const rawApp = resolve(portRoot, "entry", "src", "main", "resources", "rawfile", "app");
const rawSrc = join(rawApp, "src");
const stubPath = join(here, "templates", "datapath-openharmony-stub.js");

function assertInside(child, parent) {
  const normalizedChild = resolve(child).toLowerCase();
  const normalizedParent = resolve(parent).toLowerCase();
  if (!normalizedChild.startsWith(normalizedParent)) {
    throw new Error(`Refusing to write outside expected directory: ${child}`);
  }
}

function injectOnce(content, marker, injection) {
  if (content.includes(injection.trim())) return content;
  if (!content.includes(marker)) {
    throw new Error(`Cannot inject OpenHarmony marker before missing text: ${marker}`);
  }
  return content.replace(marker, `${injection}${marker}`);
}

async function contentHash(path) {
  const hash = createHash("sha256");
  hash.update(await readFile(path));
  return hash.digest("hex").slice(0, 10);
}

/*
 * ArkWeb 会缓存 resource://rawfile 下的样式与脚本。只改文件内容而不改 URL 时，
 * 板子上仍然执行旧缓存（曾导致视觉对话框布局修复不生效）。
 * 这里给 index.html 里每个本地 css/js 引用按文件内容哈希重写 ?v=...，
 * 文件变化时会自动打破缓存，同时保持产物可复现。
 */
async function stampAssetVersions(indexHtml) {
  const assets = [];
  const styleTag = indexHtml.match(/href="\.\/(styles\.css)[^"]*"/);
  if (styleTag) assets.push("styles.css");
  for (const match of indexHtml.matchAll(/src="\.\/(src\/[^"?]+)[^"]*"/g)) {
    assets.push(match[1]);
  }
  const hashes = new Map();
  for (const asset of assets) {
    const sourcePath = asset.startsWith("src/") ? join(sourceApp, asset) : join(sourceApp, asset);
    try {
      await stat(sourcePath);
    } catch {
      continue;
    }
    hashes.set(asset, await contentHash(sourcePath));
  }
  let stamped = indexHtml.replace(/href="\.\/(styles\.css)(\?v=[^"]*)?"/g, (full, asset) => {
    const version = hashes.get(asset);
    return version ? `href="./${asset}?v=${version}"` : full;
  });
  stamped = stamped.replace(/src="\.\/(src\/[^"?]+)(\?v=[^"]*)?"/g, (full, asset) => {
    const version = hashes.get(asset);
    return version ? `src="./${asset}?v=${version}"` : full;
  });
  return stamped;
}

assertInside(rawApp, portRoot);
assertInside(rawSrc, portRoot);

await mkdir(rawApp, { recursive: true });
await rm(rawSrc, { recursive: true, force: true });
await cp(join(sourceApp, "src"), rawSrc, {
  recursive: true,
  filter(source) {
    return !source.replaceAll("\\", "/").endsWith("/datapath.js");
  }
});

await cp(join(sourceApp, "styles.css"), join(rawApp, "styles.css"));

// 只镜像识别自检需要的 samples/ 目录；README、测试脚本等不应进 HAP。
const optionalDirs = ["samples"];
for (const entry of optionalDirs) {
  try {
    await stat(join(sourceApp, entry));
    await cp(join(sourceApp, entry), join(rawApp, entry), { recursive: true });
  } catch {
    // 目录不存在时跳过
  }
  try {
    await stat(join(rawApp, entry));
    if (!(await stat(join(sourceApp, entry)).catch(() => null))) {
      await rm(join(rawApp, entry), { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
}

// 清理历史同步遗留的多余文件（旧版本曾整体镜像 app/ 目录）。
const staleEntries = [
  "README.md",
  "server.mjs",
  "smoke-http.mjs",
  "test-camera-source.mjs",
  "test-core.mjs",
  "test-printed-labels.mjs",
  "test-vision-browser.mjs"
];
for (const entry of staleEntries) {
  await rm(join(rawApp, entry), { recursive: true, force: true });
}

const sourceIndex = await readFile(join(sourceApp, "index.html"), "utf8");
let index = injectOnce(
  sourceIndex,
  "  </head>",
  '    <link rel="stylesheet" href="./openharmony-port.css" />\n'
);
index = injectOnce(
  index,
  '    <script src="./src/app.js"></script>',
  '    <script src="./openharmony-bridge.js"></script>\n'
);
index = await stampAssetVersions(index);
await writeFile(join(rawApp, "index.html"), index, "utf8");
await cp(stubPath, join(rawSrc, "datapath.js"));

console.log("OpenHarmony rawfile assets synchronized from app/ (asset versions stamped by content hash).");
