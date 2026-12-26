import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateSplashScreens } from "./splash";

const root = path.resolve(import.meta.dir, "..");
const webSrc = path.join(root, "src", "web");

const STATIC_FILES = [
  "index.html",
  "manifest.json",
  "sw.js",
  "favicon.svg",
  "favicon.ico",
  "icon.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "apple-touch-icon.png",
];

/** Stands in for the version until everything is built, since the version comes from what was built. */
const UNSTAMPED = "BODO_BUILD_ID";
/** What a phone keeps to open without the network. The service worker looks after itself. */
const SAVED_FILES = [...STATIC_FILES.filter((f) => f !== "sw.js"), "main.js", "styles.css"].sort();

const sha256 = (data: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

/** Names the release after its files and lists them. The list goes in last: it says the rest is there. */
export async function stampRelease(dir: string): Promise<string> {
  const read = async (name: string) => new Uint8Array(await readFile(path.join(dir, name)));
  const all = await Promise.all(SAVED_FILES.map(async (name) => [name, sha256(await read(name))]));
  const version = sha256(JSON.stringify(all)).slice(0, 12);

  const files: Record<string, string> = {};
  for (const name of SAVED_FILES) {
    if (/\.(?:html|js)$/.test(name)) {
      const text = await readFile(path.join(dir, name), "utf8");
      await writeFile(path.join(dir, name), text.replaceAll(UNSTAMPED, version));
    }
    files[`/${name}`] = sha256(await read(name));
  }
  const list = path.join(dir, "version.json");
  await writeFile(`${list}.new`, JSON.stringify({ version, files }) + "\n");
  await rename(`${list}.new`, list);
  return version;
}

export async function buildWeb(outDir: string, opts: { dev?: boolean } = {}): Promise<void> {
  await mkdir(outDir, { recursive: true });

  await Promise.all([
    (async () => {
      const result = await Bun.build({
        entrypoints: [path.join(webSrc, "main.tsx")],
        outdir: outDir,
        target: "browser",
        minify: !opts.dev,
        sourcemap: opts.dev ? "inline" : "none",
        naming: "[name].[ext]",
        define: {
          __BODO_BUILD__: JSON.stringify(opts.dev ? "dev" : UNSTAMPED),
          // React's own build for real use is several times faster, which a long feed needs
          "process.env.NODE_ENV": JSON.stringify(opts.dev ? "development" : "production"),
        },
      });
      if (!result.success) throw new Error(result.logs.map(String).join("\n"));
    })(),
    (async () => {
      const proc = Bun.spawn(
        [
          path.join(root, "node_modules", ".bin", "tailwindcss"),
          "-i",
          path.join(webSrc, "styles.css"),
          "-o",
          path.join(outDir, "styles.css"),
          ...(opts.dev ? [] : ["--minify"]),
        ],
        { cwd: root, stdout: "ignore", stderr: "pipe" }
      );
      const stderr = await new Response(proc.stderr).text();
      if ((await proc.exited) !== 0) throw new Error("Tailwind build failed:\n" + stderr);
    })(),
    ...STATIC_FILES.map((file) =>
      copyFile(path.join(webSrc, file), path.join(outDir, file))
    ),
    ...(opts.dev ? [] : [generateSplashScreens(outDir)]),
  ]);
  if (opts.dev) await writeFile(path.join(outDir, "version.json"), JSON.stringify({ version: "dev" }) + "\n");
  else await stampRelease(outDir);
}

if (import.meta.main) {
  const outDir = path.join(root, "dist", "web");
  try {
    await buildWeb(outDir);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
  console.log(`Built web assets to ${outDir}`);
}
