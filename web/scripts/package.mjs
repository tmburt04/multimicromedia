import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Assemble the same prebuilt npm artifact the library's release path uses. */
export async function writePackage() {
  const { name, version } = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  if (
    name !== "multimicromedia" ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
  )
    throw new Error("Unexpected package identity.");
  const downloads = new URL("../dist/downloads/", import.meta.url);
  await mkdir(downloads, { recursive: true });
  for (const [program, args] of [
    [process.execPath, ["scripts/prepare-package.mjs"]],
    [
      process.platform === "win32" ? "npm.cmd" : "npm",
      [
        "pack",
        "--ignore-scripts",
        "--pack-destination",
        fileURLToPath(downloads),
      ],
    ],
  ]) {
    const result = spawnSync(program, args, {
      cwd: root,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error || result.status !== 0)
      throw (
        result.error ||
        new Error(
          "Package assembly failed. Build all three WASM targets before building the website.",
        )
      );
  }
  const filename = `${name}-${version}.tgz`;
  const artifact = new URL(filename, downloads);
  if ((await stat(artifact)).size < 1)
    throw new Error("Package archive is empty.");
  const sha256 = createHash("sha256")
    .update(await readFile(artifact))
    .digest("hex");
  await writeFile(
    new URL(`${filename}.sha256.txt`, downloads),
    `${sha256}  ${filename}\n`,
  );
  console.log(`Bundled installable ${filename} and SHA-256 checksum.`);
}
