// Fetches the prebuilt PDFium shared library that `document/pdf.rs` loads at
// runtime. PDFium is a C++ library (Chromium's PDF engine), so unlike the
// Rust-only pdf-extract it replaces, it cannot be compiled into the app by
// cargo: the binary is downloaded once and bundled as a Tauri resource.
//
// The release tag and every tarball's SHA-256 are pinned. Bump both together
// when upgrading; the checksum is what keeps a changed upstream artefact from
// silently shipping. The macOS build fetches both architectures because the
// release workflow cross-builds x86_64 on an arm64 runner.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RELEASE = "chromium/8230";

/** platform key → tarball name, expected SHA-256, and member inside it. */
const ASSETS = {
  "mac-arm64": {
    asset: "pdfium-mac-arm64.tgz",
    sha256: "ff40366e606f1e8fc60a1bc263794f386ec6ce0c891f714d87f2e7c38e324110",
    member: "lib/libpdfium.dylib",
    output: "libpdfium.dylib",
  },
  "mac-x64": {
    asset: "pdfium-mac-x64.tgz",
    sha256: "2904d29403216a75542c0aa4e3a93854962f46d1ec5cbbc1dac4dd5a4c817a0d",
    member: "lib/libpdfium.dylib",
    output: "libpdfium.dylib",
  },
  "win-x64": {
    asset: "pdfium-win-x64.tgz",
    sha256: "87e9e231c61305fb571cd18e2fa19f9d95a2f3604bd2214a82153da9bfaebdfa",
    member: "bin/pdfium.dll",
    output: "pdfium.dll",
  },
  "linux-x64": {
    asset: "pdfium-linux-x64.tgz",
    sha256: "c6574db9540041abed514ec5ab51a764a281b9c36bee764b81397ac39ead63a8",
    member: "lib/libpdfium.so",
    output: "libpdfium.so",
  },
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vendor = join(root, "src-tauri", "vendor", "pdfium");
const force = process.argv.includes("--force");

const hostKey = () => {
  const platform = { darwin: "mac", win32: "win", linux: "linux" }[process.platform];
  const arch = { arm64: "arm64", x64: "x64" }[process.arch];
  if (!platform || !arch) throw new Error(`不支持的平台：${process.platform}/${process.arch}`);
  return `${platform}-${arch}`;
};

/** Which platforms to fetch: macOS needs both because release cross-builds. */
const wanted = () => {
  const host = hostKey();
  if (process.argv.includes("--all")) return Object.keys(ASSETS);
  return host.startsWith("mac-") ? ["mac-arm64", "mac-x64"] : [host];
};

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

const download = async (key) => {
  const spec = ASSETS[key];
  if (!spec) throw new Error(`没有 ${key} 的 PDFium 预编译包`);
  const dir = join(vendor, key);
  const target = join(dir, spec.output);
  if (!force && existsSync(target) && readFileSync(target).length > 0) {
    console.log(`✓ pdfium ${key} 已存在：${target}`);
    return;
  }
  const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${encodeURIComponent(RELEASE)}/${spec.asset}`;
  console.log(`↓ 下载 pdfium ${key} (${RELEASE})…`);
  const response = await fetch(url, { headers: { "User-Agent": "fangce-fetch-pdfium" } });
  if (!response.ok) throw new Error(`下载失败 ${url}：HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = sha256(archive);
  if (actual !== spec.sha256) {
    throw new Error(`SHA-256 不匹配 ${spec.asset}\n  期望 ${spec.sha256}\n  实际 ${actual}`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "pdfium-"));
  try {
    const tgz = join(scratch, spec.asset);
    writeFileSync(tgz, archive);
    const tar = spawnSync("tar", ["-xzf", tgz, "-C", scratch], { stdio: "inherit" });
    if (tar.status !== 0) throw new Error(`解压 ${spec.asset} 失败`);
    const extracted = join(scratch, spec.member);
    if (!existsSync(extracted)) throw new Error(`${spec.asset} 里没有 ${spec.member}`);
    mkdirSync(dir, { recursive: true });
    // Copy rather than rename: the scratch directory is on another filesystem.
    writeFileSync(target, readFileSync(extracted));
    const license = join(scratch, "LICENSE");
    if (existsSync(license)) writeFileSync(join(dir, "LICENSE"), readFileSync(license));
    console.log(`✓ pdfium ${key} → ${target}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

await Promise.all(wanted().map(download));
