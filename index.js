#!/usr/bin/env node

import { program, Option } from "commander";
import axios from "axios";
import path from "node:path";
import os from "os";
import fs from "fs";
import * as stream from "stream";
import { promisify } from "util";
import decompress from "decompress";

const { version: WBVM_VERSION } = JSON.parse(
  fs.readFileSync(new URL("./package.json", import.meta.url)),
);

const HOME_DIR = os.homedir();
const ROOT_DIR = path.join(HOME_DIR, ".wbvm");

const EDITIONS = ["standard", "embedded", "commercial", "embedded-commercial"];

const finished = promisify(stream.finished);

async function downloadFile(fileUrl, outputLocationPath) {
  const writer = fs.createWriteStream(outputLocationPath);
  return axios({
    method: "get",
    url: fileUrl,
    responseType: "stream",
  }).then((response) => {
    response.data.pipe(writer);
    return finished(writer);
  });
}

async function fetchVersions() {
  try {
    // GitHub pages the release list (at most 100 per page), so read all pages
    const releases = [];
    for (let page = 1; ; page++) {
      const batch = (
        await axios.get(
          "https://api.github.com/repos/babymotte/worterbuch/releases",
          { params: { per_page: 100, page } },
        )
      ).data;
      // keep only what wbvm uses, the full API response is several MB
      for (const r of batch) {
        releases.push({
          name: r.name,
          prerelease: r.prerelease,
          assets: r.assets.map((a) => ({
            name: a.name,
            browser_download_url: a.browser_download_url,
          })),
        });
      }
      if (batch.length < 100) {
        break;
      }
    }

    // the release marked as "latest" on GitHub; a 404 means there is none
    try {
      const latest = (
        await axios.get(
          "https://api.github.com/repos/babymotte/worterbuch/releases/latest",
        )
      ).data;
      const release = releases.find((r) => r.name === latest.name);
      if (release) {
        release.latest = true;
      }
    } catch (err) {
      if (err.response?.status !== 404) {
        throw err;
      }
    }
    const file = path.join(ROOT_DIR, "releases.json");
    try {
      fs.writeFileSync(file, JSON.stringify(releases, null, 2));
    } catch (err) {
      console.error("Could not write releases file:", err.message);
    }
  } catch (err) {
    console.error("Could not fetch available releases:", err.message);
  }
}

async function listVersions(options = {}) {
  try {
    await fetchVersions();
    for (const release of loadReleases()) {
      const version = release.name.substring(1);
      if (!options.all && release.prerelease) {
        continue;
      }
      const installed = installedEditions(version);
      console.log(
        installed.length
          ? `${version} (installed: ${installed.join(", ")})`
          : version,
      );
    }
  } catch (err) {
    console.error("Could not fetch available releases:", err.message);
  }
}

async function installVersion(version, options = {}) {
  const release = await resolveRelease(version);

  if (!release) {
    console.error(`No release found for version ${version}.`);
    return;
  }

  version = release.name.substring(1);

  const targets = getTargets();
  if (!targets) {
    console.error(
      `Platform ${process.platform}/${process.arch} is not supported.`
    );
    return;
  }

  // ARMv6 boards only get current releases as embedded builds, so default to
  // those there, falling back to standard for older releases that lack them.
  // An edition given explicitly is used as is.
  const editions = options.edition
    ? [options.edition]
    : isArmV6()
      ? ["embedded", "standard"]
      : ["standard"];

  // in order of preference: requested edition first, native target first
  const candidates = editions.flatMap((edition) =>
    targets.map((target) => ({
      edition,
      label: `${edition} ${target}`,
      file:
        edition === "standard"
          ? `worterbuch-${target}.zip`
          : `worterbuch-${edition}-${target}.zip`,
    }))
  );

  let asset;
  let edition;
  for (const candidate of candidates) {
    asset = release.assets.find((a) => a.name === candidate.file);
    if (asset) {
      edition = candidate.edition;
      if (candidate !== candidates[0]) {
        console.log(
          `No ${candidates[0].label} build in this release, using ${candidate.label}.`
        );
      }
      break;
    }
  }

  if (!asset) {
    console.error(
      `Release ${release.name} has no ${candidates[0].label} build.`
    );
    return;
  }

  const zipFileName = asset.name;
  const zipFilePath = path.join(ROOT_DIR, zipFileName);
  const versionDir = installDir(version, edition);
  // unpack next to the target first, so a failed (re)install leaves any
  // existing installation of this version untouched
  const tmpDir = versionDir + ".tmp";

  try {
    await downloadFile(asset.browser_download_url, zipFilePath);

    fs.rmSync(tmpDir, { recursive: true, force: true });
    const files = await decompress(zipFilePath, tmpDir);
    if (!files.length) {
      throw new Error("downloaded archive is empty or not a valid zip file");
    }

    for (const file of fs.readdirSync(tmpDir)) {
      const filePath = path.join(tmpDir, file);
      if (fs.statSync(filePath).isFile()) {
        fs.chmodSync(filePath, 0o755);
      }
    }

    // replace as a whole, so a reinstall leaves no stale files behind
    fs.rmSync(versionDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, versionDir);

    console.log(`Installed ${version} (${edition}).`);
  } catch (err) {
    console.error("Failed to install:", err.message);
    return;
  } finally {
    // the zip is only needed for unpacking, also drop a partial download
    fs.rmSync(zipFilePath, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (options.default) {
    try {
      await setDefaultVersion(version, { edition });
    } catch (err) {
      console.error("Failed to set default version:", err.message);
    }
  }
}

// Build targets for the current platform, native first, followed by
// targets the OS can run through emulation (Rosetta 2 on Apple Silicon,
// x64 emulation on Windows on ARM). Returns null if unsupported.
function getTargets() {
  const { platform, arch } = process;
  if (platform === "linux") {
    switch (arch) {
      case "x64":
        return ["x86_64-unknown-linux-gnu"];
      case "arm64":
        return ["aarch64-unknown-linux-gnu"];
      case "arm":
        // ARMv7 can also run ARMv6 builds, but not the other way round
        return isArmV6()
          ? ["arm-unknown-linux-gnueabihf"]
          : ["armv7-unknown-linux-gnueabihf", "arm-unknown-linux-gnueabihf"];
    }
  } else if (platform === "darwin") {
    switch (arch) {
      case "x64":
        return ["x86_64-apple-darwin"];
      case "arm64":
        return ["aarch64-apple-darwin", "x86_64-apple-darwin"];
    }
  } else if (platform === "win32") {
    switch (arch) {
      case "x64":
      case "arm64":
        return ["x86_64-pc-windows-msvc"];
    }
  }
  return null;
}

function isArmV6() {
  return (
    process.platform === "linux" &&
    process.arch === "arm" &&
    // missing means unknown: assume v6, whose builds also run on v7+
    parseInt(process.config.variables.arm_version ?? "6", 10) < 7
  );
}

function useVersion(version) {
  console.log("use", version);
}

function showDefaultVersion() {
  const current = getDefaultVersion();
  if (!current) {
    console.log("No default version set.");
    console.log("To set one, run: wbvm default <version>");
    return;
  } else {
    const missing = isInstalled(current.version, current.edition)
      ? ""
      : ", no longer installed";
    console.log(
      `Default version: ${current.version} (${current.edition}${missing})`,
    );
  }
  console.log("To change it, run: wbvm default <version>");
}

// Reads the bin link and maps the dir it points to back to version and
// edition (see installDir). Returns null if no default is set.
function getDefaultVersion() {
  let target;
  try {
    target = fs.readlinkSync(path.join(ROOT_DIR, "bin"));
  } catch {
    return null;
  }
  // junctions on Windows may come back with a trailing separator
  const dirName = path.basename(target.replace(/[\\/]+$/, ""));
  // longest suffix first, "-commercial" also ends "-embedded-commercial"
  const editions = EDITIONS.filter((e) => e !== "standard").sort(
    (a, b) => b.length - a.length,
  );
  for (const edition of editions) {
    if (dirName.endsWith(`-${edition}`)) {
      return {
        version: dirName.slice(0, -edition.length - 1),
        edition,
      };
    }
  }
  return { version: dirName, edition: "standard" };
}

async function setDefaultVersion(version, options = {}) {
  // a specific version only needs to be installed; just "latest" needs the release list
  if (version === "latest") {
    const release = await resolveRelease(version);
    if (!release) {
      console.error("Could not determine the latest release.");
      return false;
    }
    version = release.name.substring(1);
  }

  const installed = installedEditions(version);
  let edition = options.edition;

  if (!installed.length) {
    console.error(
      "Version",
      version,
      "is not installed, please install it first!",
    );
    return false;
  }

  if (!edition) {
    // the only installed edition, or else the platform's default edition
    const preferred = isArmV6() ? "embedded" : "standard";
    if (installed.length === 1) {
      edition = installed[0];
    } else if (installed.includes(preferred)) {
      edition = preferred;
    } else {
      console.error(
        `Version ${version} is installed in several editions (${installed.join(", ")}), please pick one with --edition.`,
      );
      return false;
    }
  } else if (!installed.includes(edition)) {
    console.error(
      `Version ${version} is not installed in the ${edition} edition (installed: ${installed.join(", ")}).`,
    );
    return false;
  }

  const binPath = path.join(ROOT_DIR, "bin");
  const dirPath = installDir(version, edition);

  // no existsSync check: it follows symlinks and would miss a dangling link
  fs.rmSync(binPath, { recursive: true, force: true });

  // junctions don't require admin rights / developer mode on Windows
  fs.symlinkSync(
    dirPath,
    binPath,
    process.platform === "win32" ? "junction" : "dir",
  );
  console.log(`Default is now ${version} (${edition}).`);
  return true;
}

function loadReleases() {
  const file = path.join(ROOT_DIR, "releases.json");
  if (!fs.existsSync(file)) {
    return [];
  }
  try {
    return JSON.parse(fs.readFileSync(file));
  } catch (err) {
    console.error("Could not read releases file:", err.message);
    return [];
  }
}

function findRelease(releases, version) {
  if (version === "latest") {
    return releases.find((r) => r.latest);
  }
  return releases.find((r) => r.name === "v" + version);
}

// Uses the cached releases.json if it already contains the requested version,
// otherwise refreshes it from GitHub first. "latest" always triggers a refresh,
// since the cache can't tell whether a newer release exists; if the refresh
// fails, the cached latest is used.
async function resolveRelease(version) {
  if (version !== "latest") {
    const cached = findRelease(loadReleases(), version);
    if (cached) {
      return cached;
    }
  }
  await fetchVersions();
  return findRelease(loadReleases(), version);
}

// The standard edition keeps the bare version as dir name, so installs made
// before editions were supported are still found.
function installDir(version, edition) {
  return path.join(
    ROOT_DIR,
    edition === "standard" ? version : `${version}-${edition}`,
  );
}

function isInstalled(version, edition) {
  const dir = installDir(version, edition);
  return ["worterbuch", "worterbuch.exe"].some((name) => {
    try {
      return fs.statSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

function installedEditions(version) {
  return EDITIONS.filter((edition) => isInstalled(version, edition));
}

function editionOption(description) {
  return new Option("-e, --edition <edition>", description).choices(EDITIONS);
}

function main() {
  try {
    // recursive: no error if the dir already exists
    fs.mkdirSync(ROOT_DIR, { recursive: true });
  } catch (err) {
    console.error("Error creating app dir:", err.message);
    process.exit(1);
  }

  program.version(WBVM_VERSION).description("Manage Wörterbuch versions");

  program
    .command("list")
    .alias("l")
    .description("List available versions")
    .option("-a, --all", "Also show pre-release versions (alpha, rc, ...)")
    .action(listVersions);

  program
    .command("install <version>")
    .alias("i")
    .description("Install specified version")
    .option("-d, --default", "Set the installed version as the default version")
    .addOption(
      editionOption(
        "Edition to install (default: embedded on ARMv6, otherwise standard)",
      ),
    )
    .action(installVersion);

  program
    .command("use <version>")
    .description("Use specified version for this session")
    .action(useVersion);

  program
    .command("default [version]")
    .alias("d")
    .description(
      "Set the specified version as the default version to use, or show the current default",
    )
    .addOption(
      editionOption(
        "Edition to use, needed only if several editions of the version are installed",
      ),
    )
    .action((version, options) =>
      version ? setDefaultVersion(version, options) : showDefaultVersion(),
    );

  program.parse(process.argv);
}

main();
