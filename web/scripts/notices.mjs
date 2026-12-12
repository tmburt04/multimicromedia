import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../../", import.meta.url));
const web = join(root, "web");
const noticeName =
  /^(LICENSE|LICENCE|COPYING|UNLICENSE|NOTICE|OFL|THIRD[-_]PARTY[-_](?:LICENSES?|NOTICES?))(?:[._-].*)?$/i;

async function licenseTexts(directory) {
  const sections = [];
  for (const name of (await readdir(directory))
    .filter((name) => noticeName.test(name))
    .sort()) {
    const path = join(directory, name);
    if ((await stat(path)).isFile())
      sections.push(
        `--- ${name} ---\n\n${(await readFile(path, "utf8")).trim()}`,
      );
  }
  return sections;
}

/** Publish the notices alongside the exact locked dependencies in this build. */
export async function writeNotices() {
  const project = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const lock = JSON.parse(
    await readFile(join(web, "package-lock.json"), "utf8"),
  );
  if (lock.lockfileVersion < 2 || !lock.packages)
    throw new Error(
      "Website license generation requires a package lock with package records.",
    );
  const sections = [
    "MultiMicroMedia — licenses and third-party notices",
    "",
    "This website includes MultiMicroMedia, its Rust/WebAssembly dependencies, JavaScript runtime dependencies, and self-hosted fonts.",
    "The list conservatively includes Rust build dependencies and browser helpers emitted by Vite/Rolldown. FFmpeg is not bundled in this website.",
    "",
    `=== ${project.name} ${project.version} ===`,
    "",
    (await readFile(join(root, "LICENSE"), "utf8")).trim(),
    "",
    "=== JavaScript and fonts ===",
    "",
  ];
  // Production records include transitive dependencies and fonts. Vite's
  // modulepreload polyfill and Rolldown's interop helpers enter browser bundles.
  const packages = Object.entries(lock.packages).filter(
    ([path, pkg]) =>
      path.startsWith("node_modules/") &&
      (!pkg.dev ||
        ["node_modules/vite", "node_modules/rolldown"].includes(path)),
  );
  let javascriptCount = 0;
  for (const [path, locked] of packages.sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const directory = join(web, path);
    let manifest;
    try {
      manifest = JSON.parse(
        await readFile(join(directory, "package.json"), "utf8"),
      );
    } catch (error) {
      if (locked.optional && error.code === "ENOENT") continue;
      throw error;
    }
    if (manifest.version !== locked.version)
      throw new Error(
        `Installed version differs from the reviewed lockfile: ${manifest.name}`,
      );
    if (!manifest.license)
      throw new Error(`Missing declared license for ${manifest.name}`);
    const texts = await licenseTexts(directory);
    if (!texts.length)
      throw new Error(
        `No license text found for ${manifest.name}; add its notice before publishing.`,
      );
    sections.push(
      `--- ${manifest.name} ${manifest.version} ---`,
      `Declared license: ${manifest.license}`,
      "",
      ...texts,
      "",
    );
    javascriptCount++;
  }

  // This is the same locked/offline metadata source used by the library's npm
  // packaging script. No dependency or license text is fetched during this step.
  const result = spawnSync(
    "cargo",
    [
      "metadata",
      "--locked",
      "--offline",
      "--format-version",
      "1",
      "--filter-platform",
      "wasm32-unknown-unknown",
    ],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      result.stderr || "Could not read locked Rust dependency metadata.",
    );
  const metadata = JSON.parse(result.stdout);
  const crates = metadata.packages
    .filter((pkg) => pkg.source)
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
    );
  sections.push(
    "=== Rust/WebAssembly dependencies ===",
    "Runtime and build dependencies for wasm32-unknown-unknown are listed below.",
    "",
  );
  for (const pkg of crates) {
    if (!pkg.license || /(?:AGPL|LGPL|GPL)-/.test(pkg.license))
      throw new Error(
        `Review dependency license before publication: ${pkg.name}: ${pkg.license}`,
      );
    const directory = dirname(pkg.manifest_path);
    const texts = await licenseTexts(directory);
    if (!texts.length && pkg.name === "color_quant") {
      const source = await readFile(join(directory, "src/lib.rs"), "utf8");
      const start = source.indexOf("/*");
      const end = source.indexOf("*/", start + 2);
      if (start !== -1 && end !== -1)
        texts.push(
          `--- License notice from src/lib.rs ---\n\n${source.slice(start + 2, end).trim()}`,
        );
    }
    if (!texts.length)
      throw new Error(
        `No license text found for ${pkg.name}; add its notice before publishing.`,
      );
    sections.push(
      `--- ${pkg.name} ${pkg.version} ---`,
      `Declared license: ${pkg.license}`,
      "",
      ...texts,
      "",
    );
  }
  await mkdir(join(web, "dist"), { recursive: true });
  await writeFile(
    join(web, "dist", "licenses.txt"),
    `${sections.join("\n")}\n`,
  );
  console.log(
    `Bundled license notices for the project, ${javascriptCount} JavaScript/font packages, and ${crates.length} Rust dependencies.`,
  );
}
