#!/usr/bin/env node
/**
 * 从 ghrah-monorepo 当前工作树独立构建 Windows x64 便携 zip（Ability 工坊）。
 *
 * 仓库与依赖边界：
 *   - 只使用 ghrah-monorepo 本仓库的源码与配置，不需要 ghrah-workbench-desktop，
 *     也不需要 ghrah-toolchain。不修改本仓库任何现有源码文件。
 *   - 脚本自身只 import Node 内置模块，无需在本仓库安装 Node 依赖即可执行本脚本。
 *   - 构建过程需要的标准命令行工具（打包机上）：node、python3（>=3.11）、git、uv、pnpm、curl。
 *     首次构建若缓存缺失会从 python.org 下载官方免安装 Python（可用 --proxy 指定代理）。
 *
 * zip 内包含：
 *   - runtime/：python.org 官方 Windows x64 embeddable Python + 按本仓库 uv.lock 导出的全部依赖 +
 *     本仓库后端各包 src（含 shipped_abilities 能力包、shipped_agent_templates 模板与提示词）；
 *   - web/：本仓库 ghrah-observer-webui/packages/observer-web 经 vite build 编译后的前端；
 *   - launcher.py / start-workshop.cmd / stop-workshop.cmd / README.txt。
 *
 * 对方电脑体验（无需安装 Python / Node / 任何仓库）：
 *   1. 完整解压 zip，双击 start-workshop.cmd；
 *   2. launcher.py 在数据目录（默认 %LOCALAPPDATA%\ghrah-ability-workshop\，可用环境变量
 *      GHRAH_PORTABLE_HOME 覆盖）首次启动时自动生成 distro.toml（按包内 shipped_abilities
 *      各 ability.yaml 的实际名称和版本），随后启动后端与本机 HTTP 网页服务，并打开 Edge 应用窗口；
 *   3. 后端原生 CORS 规则放行 http://127.0.0.1:<任意端口>，页面通过 URL 参数 ?ws= 连接后端；
 *      出厂能力包由后端按 distro.toml 自动安装，出厂模板由后端启动自动种入；
 *   4. 模型端点密钥不打入 zip，对方首次在界面「模型端点」中添加自己的模型端点并在模板/建 Agent 时选用。
 *
 * 内置校对（任一不过立即报错退出，不产出 zip）：
 *   - 打包前：shipped_abilities 命名与版本合法性、registry.py 与 builder_template.py 中的版本常量、
 *     模板引用的操作与 skill 成员键是否与 ability.yaml 完全一致；
 *   - 压 zip 前：staged 的能力包与模板源码/提示词与源快照逐文件哈希一致、前端入口引用的资源齐全、
 *     launcher.py 实际生成的 distro.toml 经 tomllib 解析后与预期完全一致、zip 内所有路径均为纯 ASCII。
 *
 * 用法：
 *   node scripts/build-portable-zip.mjs
 *   node scripts/build-portable-zip.mjs --output=/path/to/out.zip
 *
 * 可选参数：
 *   --monorepo-dir=<path>   默认本脚本所在仓库根目录
 *   --output=<path>         默认 <repo>/dist/portable-zip/ghrah-ability-workshop-win-x64.zip
 *   --top-dir=<name>        zip 内顶层目录名，默认 ghrah-ability-workshop-win-x64（仅允许 ASCII）
 *   --cache-dir=<path>      Python embed 缓存目录，默认系统临时目录下 ghrah-portable-zip-cache
 *   --proxy=<url>           下载 Python 与拉取依赖使用的 HTTP 代理（默认沿用 HTTPS_PROXY/HTTP_PROXY）
 *   --keep-work             保留临时构建目录（用于排查）
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRootDefault = path.resolve(here, "..");
const monorepoDir = path.resolve(argValue("--monorepo-dir") ?? repoRootDefault);
const topDirName = argValue("--top-dir") ?? "ghrah-ability-workshop-win-x64";
const outputZip = path.resolve(
  argValue("--output") ??
    path.join(monorepoDir, "dist", "portable-zip", "ghrah-ability-workshop-win-x64.zip"),
);
const cacheDir = path.resolve(
  argValue("--cache-dir") ?? path.join(os.tmpdir(), "ghrah-portable-zip-cache"),
);
const proxyUrl = argValue("--proxy") ?? "";
const keepWork = hasFlag("--keep-work");

const pythonVersion = "3.15.1";
const pyMajorMinor = pythonVersion.split(".").slice(0, 2).join(".");
const pyTag = pyMajorMinor.replace(".", "");
const pythonTargetPlatform = "x86_64-pc-windows-msvc";
const RUNTIME_PACKAGES = [
  "ghrah-core",
  "ghrah-protocol",
  "ghrah-subject",
  "ghrah-plugin",
  "ghrah-taskstore",
];

function hasFlag(name) {
  return process.argv.slice(2).includes(name);
}

function argValue(name) {
  const argv = process.argv.slice(2);
  const prefix = `${name}=`;
  const inline = argv.find((item) => item.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function log(message) {
  console.log(`[portable-zip] ${message}`);
}

function toolEnv(extra = {}) {
  const env = { ...process.env };
  if (proxyUrl) {
    env.HTTPS_PROXY = proxyUrl;
    env.HTTP_PROXY = proxyUrl;
    env.https_proxy = proxyUrl;
    env.http_proxy = proxyUrl;
  }
  return { ...env, ...extra };
}

function run(command, args, { cwd = monorepoDir, capture = false, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: toolEnv(),
      stdio:
        capture || input !== undefined
          ? ["pipe", "pipe", capture ? "pipe" : "inherit"]
          : "inherit",
      shell: process.platform === "win32" && (command === "pnpm" || command === "npm"),
    });
    let stdout = "";
    let stderr = "";
    if (child.stdout) child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    if (child.stderr) child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (error) => reject(new Error(`无法执行 ${command}：${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else
        reject(
          new Error(
            `${command} ${args.join(" ")} 失败（exit ${code}）${stderr ? `\n${stderr.slice(-2000)}` : ""}`,
          ),
        );
    });
    if (child.stdin) {
      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    }
  });
}

function assertToolAvailable(command, hint) {
  const probe = spawnSync(command, ["--version"], {
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  if (probe.error || probe.status !== 0) {
    throw new Error(`打包机缺少命令行工具 ${command}：${hint}`);
  }
}

function findPython3() {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(candidate, ["-c", "import sys, tomllib; assert sys.version_info >= (3, 11)"], {
      stdio: "ignore",
    });
    if (!probe.error && probe.status === 0) return candidate;
  }
  throw new Error("打包机需要 Python >= 3.11（命令 python3 或 python，用于解压、tomllib 校验与打 zip）");
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function listFilesRel(rootDir, prefix = "") {
  const result = [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) result.push(...(await listFilesRel(full, rel)));
    else if (entry.isFile()) result.push(rel);
  }
  return result.sort();
}

async function snapshotWorkingTree(srcDir, destDir) {
  await run("git", ["clone", "--no-hardlinks", "--quiet", srcDir, destDir]);
  const listOut = await run("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: srcDir,
    capture: true,
  });
  for (const rel of listOut.split("\0").filter(Boolean)) {
    const from = path.join(srcDir, rel);
    const to = path.join(destDir, rel);
    if (!existsSync(from)) continue;
    const stat = await lstat(from);
    if (stat.isDirectory()) continue;
    await mkdir(path.dirname(to), { recursive: true });
    await rm(to, { force: true });
    await cp(from, to, { recursive: false, verbatimSymlinks: true });
  }
  const deletedOut = await run("git", ["ls-files", "-d", "-z"], { cwd: srcDir, capture: true });
  for (const rel of deletedOut.split("\0").filter(Boolean)) {
    await rm(path.join(destDir, rel), { force: true });
  }
  await run("git", ["add", "-A"], { cwd: destDir });
  await run(
    "git",
    [
      "-c",
      "user.name=Portable Zip Snapshot",
      "-c",
      "user.email=snapshot@local",
      "commit",
      "--no-verify",
      "--quiet",
      "--allow-empty",
      "-m",
      "working tree snapshot for portable zip",
    ],
    { cwd: destDir },
  );
  return run("git", ["rev-parse", "HEAD"], { cwd: destDir, capture: true });
}

function parseAbilityYamlText(yamlText, label) {
  const text = yamlText.replace(/\r\n/g, "\n");
  const idMatch = /^identity:\n((?:[ \t]+[^\n]*\n)+)/m.exec(text);
  if (!idMatch) throw new Error(`${label} 缺少 identity 段`);
  const block = idMatch[1];
  const namespace = /^[ \t]+namespace:\s*(\S+)/m.exec(block)?.[1];
  const name = /^[ \t]+name:\s*(\S+)/m.exec(block)?.[1];
  const version = /^[ \t]+version:\s*(\S+)/m.exec(block)?.[1];
  if (!namespace || !name || !version) throw new Error(`${label} identity 缺少 namespace/name/version`);
  const memberIds = [
    ...new Set(
      [...text.matchAll(/^[ \t]+member:[ \t]+(\S+)\s*$/gm)]
        .map((m) => m[1])
        .filter((value) => value.includes(".")),
    ),
  ];
  return { namespace, name, version: String(version), memberIds };
}

function readPyAssign(text, name) {
  const match = new RegExp(`^${name}\\s*=\\s*["']([^"']+)["']`, "m").exec(text.replace(/\r\n/g, "\n"));
  if (!match) throw new Error(`无法从源码解析常量 ${name}，请确认其定义未改名`);
  return match[1];
}

function readPyTupleStrings(text, name) {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = new RegExp(`${name}[\\s\\S]*?=\\s*\\(([\\s\\S]*?)\\n\\)`).exec(normalized);
  if (!match) throw new Error(`无法从源码解析元组 ${name}，请确认其定义格式未大改`);
  return [...match[1].matchAll(/["']([^"'\n]+)["']/g)].map((m) => m[1]);
}

async function loadShippedPackages(monoDir) {
  const shippedRoot = path.join(
    monoDir,
    "ghrah-subject",
    "src",
    "ghrah",
    "subject",
    "shipped_abilities",
  );
  const entries = await readdir(shippedRoot, { withFileTypes: true });
  const packages = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name === "__pycache__") continue;
    const yamlPath = path.join(shippedRoot, entry.name, "ability.yaml");
    if (!existsSync(yamlPath)) continue;
    const parsed = parseAbilityYamlText(await readFile(yamlPath, "utf8"), yamlPath);
    if (parsed.namespace !== "ghrah" || parsed.name !== entry.name) {
      throw new Error(
        `预装包命名不符合后端规则：目录 ${entry.name} 声明的是 ${parsed.namespace}.${parsed.name}。` +
          `后端 ShippedAbilityUnit 只支持 ghrah.<目录名>（目录名须等于 name），否则新电脑会跳过安装。`,
      );
    }
    if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(parsed.version)) {
      throw new Error(`预装包版本号不是合法 semver：${entry.name} version=${parsed.version}`);
    }
    packages.push({
      dirName: entry.name,
      namespace: parsed.namespace,
      name: parsed.name,
      fullName: `${parsed.namespace}.${parsed.name}`,
      version: parsed.version,
      memberIds: parsed.memberIds,
    });
  }
  if (!packages.length) throw new Error(`shipped_abilities 目录为空：${shippedRoot}`);
  return { shippedRoot, packages };
}

async function verifyShippedContracts(monoDir) {
  const { packages } = await loadShippedPackages(monoDir);
  const byFullName = new Map(packages.map((pkg) => [pkg.fullName, pkg]));
  const abilityCreator = byFullName.get("ghrah.ability_creator");
  const workbenchCreator = byFullName.get("ghrah.workbench_agent_creator");
  if (!abilityCreator || !workbenchCreator) {
    throw new Error(
      "shipped_abilities 必须包含 ability_creator 和 workbench_agent_creator（出厂构造模板硬依赖它们）",
    );
  }

  const registryPath = path.join(
    monoDir,
    "ghrah-subject",
    "src",
    "ghrah",
    "subject",
    "core_cluster",
    "registry.py",
  );
  const builderTemplatePath = path.join(
    monoDir,
    "ghrah-subject",
    "src",
    "ghrah",
    "subject",
    "shipped_agent_templates",
    "builder_template.py",
  );
  const registryText = await readFile(registryPath, "utf8");
  const builderText = await readFile(builderTemplatePath, "utf8");

  const creatorPackage = readPyAssign(registryText, "ABILITY_CREATOR_PACKAGE");
  const creatorVersion = readPyAssign(registryText, "ABILITY_CREATOR_VERSION");
  if (creatorPackage !== "ghrah.ability_creator" || creatorVersion !== abilityCreator.version) {
    throw new Error(
      `版本常量不一致：registry.py 写 ${creatorPackage}@${creatorVersion}，但 ability_creator/ability.yaml 是 ` +
        `${abilityCreator.fullName}@${abilityCreator.version}。模板会按旧版本查包导致全新电脑报 version_not_installed，` +
        `请先同步 ${registryPath} 再打包。`,
    );
  }

  const workbenchCreatorVersion = readPyAssign(builderText, "_WORKBENCH_AGENT_CREATOR_VERSION");
  if (workbenchCreatorVersion !== workbenchCreator.version) {
    throw new Error(
      `版本常量不一致：builder_template.py 写 workbench_agent_creator@${workbenchCreatorVersion}，` +
        `但 ability.yaml 是 ${workbenchCreator.version}。请先同步 ${builderTemplatePath} 再打包。`,
    );
  }

  const operationKeys = readPyTupleStrings(builderText, "_BUILDER_OPERATION_KEYS");
  if (!operationKeys.length) throw new Error("_BUILDER_OPERATION_KEYS 解析为空");
  const missingOps = operationKeys
    .map((key) => `ghrah.ability_creator.${key}`)
    .filter((memberId) => !abilityCreator.memberIds.includes(memberId));
  if (missingOps.length) {
    throw new Error(
      `构造模板引用了 ability.yaml 中不存在的操作成员：${missingOps.join(", ")}（请同步 builder_template.py 与 ability_creator/ability.yaml）`,
    );
  }

  const skillIds = readPyTupleStrings(builderText, "_WORKBENCH_SKILL_MEMBERS").filter((value) =>
    value.startsWith("ghrah."),
  );
  const missingSkills = skillIds.filter((memberId) => !workbenchCreator.memberIds.includes(memberId));
  if (missingSkills.length) {
    throw new Error(
      `构造模板引用了 workbench_agent_creator 包中不存在的 skill 成员：${missingSkills.join(", ")}`,
    );
  }

  log(
    `源码契约校对通过：${packages.map((p) => `${p.fullName}@${p.version}`).join(", ")}；` +
      `构造模板 ${operationKeys.length} 个操作与 ${skillIds.length} 个 skill 引用全部在包内存在。`,
  );
  return packages;
}

async function downloadPythonEmbed(targetZip) {
  await mkdir(path.dirname(targetZip), { recursive: true });
  if (existsSync(targetZip)) return targetZip;
  const url = `https://www.python.org/ftp/python/${pythonVersion}/python-${pythonVersion}-embed-amd64.zip`;
  const tmp = `${targetZip}.${process.pid}.part`;
  log(`下载 ${url}（如超时可加 --proxy=http://127.0.0.1:7897）`);
  const curlArgs = [
    "--fail",
    "--location",
    "--retry",
    "3",
    "--connect-timeout",
    "20",
    "--max-time",
    "300",
  ];
  if (proxyUrl) curlArgs.push("--proxy", proxyUrl);
  curlArgs.push("--output", tmp, url);
  try {
    await run("curl", curlArgs);
    await rename(tmp, targetZip);
  } finally {
    await rm(tmp, { force: true });
  }
  return targetZip;
}

async function buildPythonRuntime(monoSnapshot, stagingDir) {
  const lockText = await run(
    "uv",
    ["export", "--frozen", "--offline", "--no-dev", "--no-emit-workspace", "--format", "requirements-txt"],
    { cwd: monoSnapshot, capture: true },
  ).catch(() =>
    run(
      "uv",
      ["export", "--frozen", "--no-dev", "--no-emit-workspace", "--format", "requirements-txt"],
      { cwd: monoSnapshot, capture: true },
    ),
  );
  if (!lockText.includes("tqdm==") || !lockText.includes("mcp==")) {
    throw new Error("uv export 导出的依赖锁缺少 tqdm 或 mcp，请检查 monorepo uv.lock 与工作树 pyproject.toml");
  }
  const lockPath = path.join(stagingDir, "requirements.lock");
  await mkdir(stagingDir, { recursive: true });
  await writeFile(lockPath, lockText + "\n");

  const embedZip = await downloadPythonEmbed(
    path.join(cacheDir, `python-${pythonVersion}-embed-amd64.zip`),
  );
  const pythonDir = path.join(stagingDir, "runtime", "python");
  await mkdir(pythonDir, { recursive: true });
  await run(findPython3(), ["-m", "zipfile", "-e", embedZip, pythonDir]);

  log("安装 Windows x64 第三方依赖到隔离 site-packages（按 uv.lock 哈希锁定）...");
  await run(
    "uv",
    [
      "pip",
      "install",
      "--target",
      path.join(stagingDir, "runtime", "site-packages"),
      "--python-platform",
      pythonTargetPlatform,
      "--python-version",
      pyMajorMinor,
      "--only-binary",
      ":all:",
      "--require-hashes",
      "-r",
      lockPath,
    ],
    { cwd: stagingDir },
  );

  const srcPackages = [];
  for (const pkgName of RUNTIME_PACKAGES) {
    const srcDir = path.join(monoSnapshot, pkgName, "src");
    if (!existsSync(srcDir)) continue;
    await cp(srcDir, path.join(stagingDir, "runtime", "app", pkgName, "src"), {
      recursive: true,
      filter: (source) =>
        !source.includes("__pycache__") && !source.endsWith(".pyc") && !source.endsWith(".pyo"),
    });
    srcPackages.push(pkgName);
  }

  const pthLines = [
    `python${pyTag}.zip`,
    ".",
    "..\\site-packages",
    ...srcPackages.map((name) => `..\\app\\${name}\\src`),
    "import site",
    "",
  ];
  await writeFile(path.join(pythonDir, `python${pyTag}._pth`), pthLines.join("\r\n"), "utf8");
  await writeFile(path.join(stagingDir, "runtime", "requirements.lock"), lockText + "\n", "utf8");
  await rm(lockPath, { force: true });
  log(`Python 运行时组装完成（运行时包目录：${srcPackages.join(", ")}）。`);
}

async function buildFrontend(monoSnapshot, stagingDir) {
  log("安装并构建 observer-web 前端（在临时工作树快照中执行，不污染源仓库）...");
  await run(
    "pnpm",
    ["install", "--frozen-lockfile", "--prefer-offline", "--filter", "./ghrah-observer-webui/packages/*"],
    { cwd: monoSnapshot },
  );
  const webuiDir = path.join(monoSnapshot, "ghrah-observer-webui");
  const observerWebDir = path.join(webuiDir, "packages", "observer-web");
  await run("pnpm", ["--filter", "@ghrah/protocol", "build"], { cwd: webuiDir });
  await run("pnpm", ["--filter", "@ghrah/plugin-registry", "build"], { cwd: webuiDir });
  await run("pnpm", ["--filter", "@ghrah/observer-core", "exec", "tsup", "--no-dts"], { cwd: webuiDir });
  await run("node", [path.join(webuiDir, "scripts", "assemble-plugins.mjs")], { cwd: observerWebDir });
  await run("pnpm", ["exec", "vite", "build"], { cwd: observerWebDir });
  await cp(path.join(observerWebDir, "dist"), path.join(stagingDir, "web"), { recursive: true });
}

const LAUNCHER_PY = String.raw`#!/usr/bin/env python3
"""Ability 工坊便携版启动器（仅使用 Python 标准库，随 zip 一起分发，无需安装 Python）。"""
from __future__ import annotations

import atexit
import ctypes
import functools
import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import tomllib
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
RUNTIME_DIR = BASE_DIR / "runtime"
PYTHON_EXE = RUNTIME_DIR / "python" / "python.exe"
WEB_DIR = BASE_DIR / "web"
SHIPPED_DIR = RUNTIME_DIR / "app" / "ghrah-subject" / "src" / "ghrah" / "subject" / "shipped_abilities"
LOG_LOCK = threading.Lock()
LOG_FILE = None


def home_dir() -> Path:
    override = os.environ.get("GHRAH_PORTABLE_HOME", "").strip()
    if override:
        return Path(override).resolve()
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA") or str(Path.home())
    return (Path(base) / "ghrah-ability-workshop").resolve()


def log(message: str) -> None:
    line = time.strftime("%Y-%m-%d %H:%M:%S") + " " + message
    with LOG_LOCK:
        if LOG_FILE is not None:
            try:
                LOG_FILE.write((line + "\n").encode("utf-8", errors="replace"))
                LOG_FILE.flush()
            except Exception:
                pass
    if sys.stdout is not None:
        try:
            print(line, flush=True)
        except Exception:
            pass


def show_error(title: str, message: str) -> None:
    if os.name == "nt":
        try:
            ctypes.windll.user32.MessageBoxW(None, message, title, 0x10)
            return
        except Exception:
            pass
    log("[ERROR] " + title + ": " + message)


def parse_identity(yaml_text: str) -> tuple[str, str, str]:
    m = re.search(r"^identity:\r?\n((?:[ \t]+[^\r\n]+\r?\n)+)", yaml_text, re.M)
    if not m:
        raise ValueError("ability.yaml 缺少 identity 段")
    block = m.group(1)
    ns = re.search(r"^[ \t]+namespace:\s*(\S+)", block, re.M)
    name = re.search(r"^[ \t]+name:\s*(\S+)", block, re.M)
    ver = re.search(r"^[ \t]+version:\s*(\S+)", block, re.M)
    if not (ns and name and ver):
        raise ValueError("ability.yaml identity 缺少 namespace/name/version")
    return ns.group(1), name.group(1), ver.group(1)


def render_distro_toml(shipped_root: Path) -> str:
    entries = []
    if shipped_root.is_dir():
        for entry in sorted(shipped_root.iterdir(), key=lambda p: p.name):
            if not entry.is_dir() or entry.name == "__pycache__":
                continue
            yaml_path = entry / "ability.yaml"
            if not yaml_path.is_file():
                continue
            ns, name, ver = parse_identity(yaml_path.read_text(encoding="utf-8"))
            entries.append((f"{ns}.{name}", ver))
    if not entries:
        raise RuntimeError(f"未在 {shipped_root} 找到任何能力包 ability.yaml")
    lines = [
        "[distro]",
        'name = "workbench-embedded"',
        'scenario = ""',
        "",
        "[distro.abilities]",
        "required = [",
    ]
    for full_name, ver in entries:
        lines.append(f'  {{ name = "{full_name}", version = "{ver}" }},')
    lines.extend(["]", ""])
    text = "\n".join(lines)
    tomllib.loads(text)
    return text


def ensure_distro_toml(data_dir: Path) -> None:
    distro_path = data_dir / "distro.toml"
    if not distro_path.is_file():
        data_dir.mkdir(parents=True, exist_ok=True)
        distro_path.write_text(render_distro_toml(SHIPPED_DIR), encoding="utf-8")
        log(f"已生成预装清单: {distro_path}")
    else:
        log(f"预装清单已存在，沿用: {distro_path}")


def pick_port(preferred: int, exclude: set[int]) -> int:
    if preferred not in exclude:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind(("127.0.0.1", preferred))
                return preferred
        except OSError:
            pass
    while True:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0))
            port = int(sock.getsockname()[1])
        if port not in exclude:
            return port


class WebHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".css": "text/css",
        ".json": "application/json",
        ".svg": "image/svg+xml",
        ".wasm": "application/wasm",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".ttf": "font/ttf",
    }

    def log_message(self, fmt: str, *args) -> None:
        log("HTTP " + (fmt % args))


def open_workshop_window(url: str) -> None:
    edge_candidates = []
    for key in ("ProgramFiles(x86)", "ProgramFiles"):
        root = os.environ.get(key)
        if root:
            edge_candidates.append(Path(root) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
    which_edge = shutil.which("msedge")
    if which_edge:
        edge_candidates.append(Path(which_edge))
    for edge in edge_candidates:
        if edge and Path(edge).is_file():
            try:
                subprocess.Popen([str(edge), f"--app={url}", "--no-first-run", "--no-default-browser-check"])
                log(f"已打开 Edge 应用窗口: {url}")
                return
            except Exception as exc:
                log(f"Edge 启动失败，改用默认浏览器: {exc}")
    try:
        webbrowser.open(url)
        log(f"已调用默认浏览器打开: {url}")
    except Exception as exc:
        log(f"自动打开浏览器失败（请手动复制网址访问）: {exc}; url={url}")


def run_stop() -> int:
    home = home_dir()
    launcher_pid = None
    backend_pid = None
    try:
        if (home / "launcher.pid").is_file():
            launcher_pid = int((home / "launcher.pid").read_text(encoding="ascii").strip())
    except Exception:
        pass
    try:
        if (home / "backend.pid").is_file():
            backend_pid = int((home / "backend.pid").read_text(encoding="ascii").strip())
    except Exception:
        pass
    for pid in (launcher_pid, backend_pid):
        if not pid or pid <= 0 or pid == os.getpid():
            continue
        try:
            if os.name == "nt":
                out = subprocess.run(
                    ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
                    capture_output=True, text=True, timeout=10,
                ).stdout.lower()
                if "python.exe" not in out and "pythonw.exe" not in out:
                    continue
                subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=15)
            else:
                os.kill(pid, 15)
        except Exception:
            pass
    for stale in ("ports.json", "backend.pid", "launcher.pid"):
        try:
            (home / stale).unlink(missing_ok=True)
        except Exception:
            pass
    if sys.stdout is not None:
        try:
            print("Ability 工坊后台服务已停止。")
        except Exception:
            pass
    return 0


def build_backend_env(data_dir: Path, workspace_dir: Path, subject_port: int) -> dict[str, str]:
    grant_policy = {
        "mode": "merge",
        "rules": [
            {"package": "ghrah.core", "operation": "load_skill"},
            {"package": "ghrah.core", "operation": "search_tools"},
        ],
    }
    env = dict(os.environ)
    env.update({
        "GHRAH_DATA_ROOT": str(data_dir),
        "GHRAH_SUBJECT_SERVER_HOST": "127.0.0.1",
        "GHRAH_SUBJECT_SERVER_PORT": str(subject_port),
        "GHRAH_SUBJECT_DB_PATH": str(data_dir / "subject.db"),
        "GHRAH_SUBJECT_TASKSTORE_DB": str(data_dir / "taskstore.sqlite3"),
        "GHRAH_SUBJECT_MANIFEST_ROOT": str(data_dir / "manifests"),
        "GHRAH_SUBJECT_WORKSPACE_ROOT": str(workspace_dir),
        "GHRAH_SUBJECT_PROJECT_DEFAULT_ROOT_LOCATOR_TEMPLATE": str(data_dir / "projects" / "{project_id}"),
        "GHRAH_SUBJECT_ABILITY_INSTALL_ROOT": str(data_dir / "ability"),
        "GHRAH_SUBJECT_ABILITY_SOURCE": "builtin",
        "GHRAH_SUBJECT_AGENTCONF_DB_PATH": str(data_dir / "agentconf.db"),
        "GHRAH_SUBJECT_ABILITY_GRANT_POLICY": json.dumps(grant_policy),
        "GHRAH_SUBJECT_CORE_COMMAND_TIMEOUT": "315360000",
        "GHRAH_SUBJECT_SANDBOX_DEFAULT_TIMEOUT": "300",
    })
    return env


def run_server() -> int:
    global LOG_FILE
    home = home_dir()
    data_dir = home / "subject"
    workspace_dir = home / "workspace"
    log_dir = home / "logs"
    for directory in (data_dir, workspace_dir, log_dir):
        directory.mkdir(parents=True, exist_ok=True)
    LOG_FILE = open(log_dir / "launcher.log", "ab", buffering=0)
    (home / "launcher.pid").write_text(str(os.getpid()), encoding="ascii")

    backend_proc = None
    httpd = None

    def cleanup_backend():
        if backend_proc is not None and backend_proc.poll() is None:
            try:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(backend_proc.pid), "/T", "/F"], capture_output=True, timeout=15)
                else:
                    backend_proc.terminate()
            except Exception:
                pass

    atexit.register(cleanup_backend)

    try:
        if not PYTHON_EXE.is_file():
            raise RuntimeError(f"缺少内置 Python: {PYTHON_EXE}（请先把整个 zip 完整解压再运行）")
        ensure_distro_toml(data_dir)
        subject_port = pick_port(4112, set())
        web_port = pick_port(5173, {subject_port})
        log(f"端口分配：后端 {subject_port}，网页 {web_port}；数据目录 {data_dir}")

        subject_log_path = log_dir / f"subject-{int(time.time() * 1000)}.log"
        subject_log_handle = open(subject_log_path, "ab", buffering=0)
        creation_flags = 0x08000000 if os.name == "nt" else 0
        env = build_backend_env(data_dir, workspace_dir, subject_port)
        backend_proc = subprocess.Popen(
            [str(PYTHON_EXE), "-c", "from ghrah.subject.server.app import main; raise SystemExit(main())"],
            cwd=str(RUNTIME_DIR / "python"),
            env=env,
            stdout=subject_log_handle,
            stderr=subject_log_handle,
            creationflags=creation_flags,
        )
        (home / "backend.pid").write_text(str(backend_proc.pid), encoding="ascii")
        log(f"后端已拉起 pid={backend_proc.pid}，日志 {subject_log_path}")

        handler = functools.partial(WebHandler, directory=str(WEB_DIR))
        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", web_port), handler)
        httpd.daemon_threads = True
        threading.Thread(target=httpd.serve_forever, daemon=True).start()

        health_url = f"http://127.0.0.1:{subject_port}/health"
        deadline = time.monotonic() + 120
        healthy = False
        while time.monotonic() < deadline:
            if backend_proc.poll() is not None:
                tail = subject_log_path.read_text(encoding="utf-8", errors="replace")[-3000:]
                raise RuntimeError(f"后端进程提前退出（code={backend_proc.returncode}），日志尾部：\n{tail}")
            try:
                with urllib.request.urlopen(health_url, timeout=2) as resp:
                    if resp.status == 200:
                        healthy = True
                        break
            except Exception:
                pass
            time.sleep(0.5)
        if not healthy:
            raise RuntimeError(f"后端健康检查 120 秒内未通过：{health_url}，请查看 {subject_log_path}")

        ws_url = f"ws://127.0.0.1:{subject_port}/ws"
        page_url = f"http://127.0.0.1:{web_port}/?ws=" + urllib.parse.quote(ws_url, safe="")
        state = {
            "ready": True,
            "subject_port": subject_port,
            "web_port": web_port,
            "url": page_url,
            "health_url": health_url,
            "launcher_pid": os.getpid(),
            "backend_pid": backend_proc.pid,
        }
        (home / "ports.json").write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        log(f"后端健康检查通过，入口地址：{page_url}")

        if os.environ.get("GHRAH_PORTABLE_NO_BROWSER", "").strip() not in ("1", "true", "yes"):
            open_workshop_window(page_url)

        while True:
            time.sleep(2)
            if backend_proc.poll() is not None:
                raise RuntimeError(
                    f"运行期间后端进程退出（code={backend_proc.returncode}），详情见 {subject_log_path}"
                )
    except KeyboardInterrupt:
        return 0
    except Exception as exc:
        log(f"[FATAL] {exc}")
        show_error("Ability 工坊启动失败", f"{exc}\n\n日志目录：{log_dir}")
        return 1
    finally:
        if httpd is not None:
            try:
                httpd.shutdown()
            except Exception:
                pass
        cleanup_backend()
        try:
            (home / "ports.json").unlink(missing_ok=True)
        except Exception:
            pass


def main() -> int:
    args = sys.argv[1:]
    if args and args[0] == "--print-distro":
        target = Path(args[1]) if len(args) > 1 else SHIPPED_DIR
        sys.stdout.write(render_distro_toml(target))
        return 0
    if args and args[0] == "--stop":
        return run_stop()
    return run_server()


if __name__ == "__main__":
    raise SystemExit(main())
`;

const START_CMD = [
  "@echo off",
  'cd /d "%~dp0"',
  'if not exist "%~dp0runtime\\python\\pythonw.exe" (',
  "  echo [ERROR] Missing runtime\\python\\pythonw.exe. Please extract the ENTIRE zip first, then run start-workshop.cmd.",
  "  pause",
  "  exit /b 1",
  ")",
  'start "" "%~dp0runtime\\python\\pythonw.exe" "%~dp0launcher.py"',
  "exit /b 0",
  "",
].join("\r\n");

const STOP_CMD = [
  "@echo off",
  'cd /d "%~dp0"',
  '"%~dp0runtime\\python\\python.exe" "%~dp0launcher.py" --stop',
  "exit /b 0",
  "",
].join("\r\n");

function buildReadme(topName) {
  return [
    "Ability 工坊 Windows 便携版使用说明",
    "",
    "一、最简单的启动方式（不需要安装 Python / Node / 任何开发环境）",
    "1. 请先把整个 zip 完整解压到一个文件夹（不要直接在压缩软件里双击运行）。",
    `2. 进入解压后的 ${topName} 文件夹，双击 start-workshop.cmd。`,
    "3. 启动器会自动初始化并打开 Ability 工坊窗口（优先用系统 Edge 的独立应用窗口打开，外观就是独立窗口；",
    "   如果没有 Edge 就用默认浏览器打开）。首次启动约需 15～40 秒，请稍候。",
    "4. 如果窗口没有自动弹出：打开数据目录下的 ports.json，把里面的 url 复制到浏览器地址栏即可打开。",
    "",
    "二、第一次使用：先配置你的模型端点（模型密钥不随包分发）",
    "1. 打开界面后，先到「模型端点 / 模型与 MCP」设置里添加你自己的模型端点（API 地址和密钥）。",
    "2. 使用出厂「能力构造器（ability_builder）」或「能力测试（ability_tester）」模板建 Agent 时，",
    "   在模板或创建界面里选用你刚配好的模型端点即可。",
    "",
    "三、如何完全停止后台服务",
    "- 只关闭网页/应用窗口不会结束后台后端进程。",
    "- 要彻底退出，请双击本目录下的 stop-workshop.cmd。",
    "",
    "四、数据保存在哪里（删除解压目录不会删除你的数据）",
    "- 默认数据目录：C:\\Users\\<你的用户名>\\AppData\\Local\\ghrah-ability-workshop\\",
    "  （其中 subject\\ 下是数据库、distro.toml 预装清单和 ability\\ 已安装能力包；logs\\ 下是启动器和后端日志。）",
    "- 想恢复到「全新电脑第一次打开」的状态：先用 stop-workshop.cmd 停止服务，再删除上面这个数据目录，重新启动即可。",
    "",
    "五、本包内容说明",
    "- 后端代码、Ability 预装包（shipped_abilities）与出厂 Agent 模板（shipped_agent_templates）均来自打包时源码工作树。",
    "- 首次启动时会根据包内 shipped_abilities 自动写出 subject\\distro.toml，并由后端自动安装预装能力包、种入出厂模板。",
    "",
  ].join("\r\n");
}

async function writeStagingMetadata(stagingDir, packages, snapshotCommit) {
  await writeFile(path.join(stagingDir, "launcher.py"), LAUNCHER_PY, "utf8");
  await writeFile(path.join(stagingDir, "start-workshop.cmd"), START_CMD, "utf8");
  await writeFile(path.join(stagingDir, "stop-workshop.cmd"), STOP_CMD, "utf8");
  await writeFile(path.join(stagingDir, "README.txt"), "\uFEFF" + buildReadme(topDirName), "utf8");
  await writeFile(
    path.join(stagingDir, "build-info.json"),
    JSON.stringify(
      {
        product: "ghrah-ability-workshop",
        platform: "win32-x64",
        pythonVersion,
        monorepoSnapshotCommit: snapshotCommit,
        builtAt: new Date().toISOString(),
        shippedPackages: packages.map((p) => ({ name: p.fullName, version: p.version })),
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

async function verifyStaging(stagingDir, monoSnapshot, packages) {
  log("开始压包前校对（产物与源码一致性、前端资源完整性、launcher 预装清单生成实测）...");
  const allFiles = await listFilesRel(stagingDir);
  for (const rel of allFiles) {
    if (rel.split("/").some((seg) => seg !== seg.trim() || !seg)) {
      throw new Error(`产物包含首尾含空格的异常路径：${rel}`);
    }
    const isBackendData = rel.startsWith("runtime/app/");
    if (!isBackendData && !/^[\x20-\x7e]+$/.test(rel)) {
      throw new Error(`入口或运行库路径包含非 ASCII 字符（可能导致解压异常）：${rel}`);
    }
  }
  for (const exe of ["python.exe", "pythonw.exe"]) {
    const p = path.join(stagingDir, "runtime", "python", exe);
    if (!existsSync(p)) throw new Error(`缺少内置 Python 可执行文件：${p}`);
  }

  const subjectRel = path.join("ghrah-subject", "src", "ghrah", "subject");
  for (const sub of ["shipped_abilities", "shipped_agent_templates"]) {
    const srcDir = path.join(monoSnapshot, subjectRel, sub);
    const dstDir = path.join(stagingDir, "runtime", "app", subjectRel, sub);
    const srcFiles = (await listFilesRel(srcDir)).filter(
      (f) => !f.includes("__pycache__") && !f.endsWith(".pyc"),
    );
    const dstFiles = (await listFilesRel(dstDir)).filter(
      (f) => !f.includes("__pycache__") && !f.endsWith(".pyc"),
    );
    if (srcFiles.join("\n") !== dstFiles.join("\n")) {
      throw new Error(`打包后 ${sub} 文件列表与当前源码不一致`);
    }
    for (const rel of srcFiles) {
      const a = await sha256File(path.join(srcDir, rel));
      const b = await sha256File(path.join(dstDir, rel));
      if (a !== b) throw new Error(`打包后 ${sub}/${rel} 内容与当前源码不一致`);
    }
  }

  const indexHtml = await readFile(path.join(stagingDir, "web", "index.html"), "utf8");
  const assetRefs = [...indexHtml.matchAll(/<(script|link)\b[^>]*?(?:src|href)=["']([^"']+)["'][^>]*>/gi)]
    .map((m) => m[2]);
  const requiredAssets = assetRefs.filter((ref) => /\.(m?js|css)(\?|#|$)/i.test(ref));
  for (const ref of assetRefs) {
    if (/^(https?:|data:|\/\/|#)/i.test(ref)) continue;
    const clean = decodeURIComponent(ref.split("?")[0].split("#")[0]).replace(/^\.?\//, "");
    if (!clean) continue;
    if (!existsSync(path.join(stagingDir, "web", clean))) {
      if (!requiredAssets.includes(ref)) {
        log(`提示：可选图标资源未提供（浏览器显示默认图标，不影响功能）：${ref}`);
        continue;
      }
      throw new Error(`前端入口引用的资源未打进包：${ref}（期望 web/${clean}）`);
    }
  }
  if (!requiredAssets.length) throw new Error("web/index.html 未找到任何 JS/CSS 资源引用，前端构建异常");

  const python3 = findPython3();
  const printedToml = await run(
    python3,
    [
      path.join(stagingDir, "launcher.py"),
      "--print-distro",
      path.join(stagingDir, "runtime", "app", subjectRel, "shipped_abilities"),
    ],
    { capture: true },
  );
  const canonical = (value) =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]))
        : value;
  const parsedJson = await run(
    python3,
    [
      "-c",
      "import sys, tomllib, json; d=tomllib.loads(sys.stdin.read()); print(json.dumps(d['distro']['abilities']['required']))",
    ],
    { capture: true, input: printedToml },
  );
  const actualSorted = JSON.parse(parsedJson).sort((a, b) => a.name.localeCompare(b.name));
  const expectedSorted = packages
    .map((p) => ({ name: p.fullName, version: p.version }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (JSON.stringify(canonical(actualSorted)) !== JSON.stringify(canonical(expectedSorted))) {
    throw new Error(
      `launcher.py 生成的 distro.toml 清单与当前源码预装包不一致：actual=${JSON.stringify(actualSorted)} expected=${JSON.stringify(expectedSorted)}`,
    );
  }
  log(`压包前校对全部通过（共 ${allFiles.length} 个文件，入口与运行库路径全部纯 ASCII）。`);
}

async function writeZip(stagingDir, outZip, topName) {
  const python3 = findPython3();
  await mkdir(path.dirname(outZip), { recursive: true });
  const tmpZip = `${outZip}.${process.pid}.tmp.zip`;
  await rm(tmpZip, { force: true });
  const script = [
    "import os, sys, zipfile",
    "src, out, top = sys.argv[1], sys.argv[2], sys.argv[3]",
    "with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:",
    "    for root, dirs, files in sorted(os.walk(src)):",
    "        dirs.sort()",
    "        for d in dirs:",
    "            full = os.path.join(root, d)",
    "            rel = top + '/' + os.path.relpath(full, src).replace(os.sep, '/')",
    "            zf.write(full, rel + '/')",
    "        for f in sorted(files):",
    "            full = os.path.join(root, f)",
    "            rel = top + '/' + os.path.relpath(full, src).replace(os.sep, '/')",
    "            zf.write(full, rel)",
  ].join("\n");
  try {
    await run(python3, ["-c", script, stagingDir, tmpZip, topName]);
    await rm(outZip, { force: true });
    await rename(tmpZip, outZip);
  } finally {
    await rm(tmpZip, { force: true });
  }
}

async function main() {
  if (!/^[\x20-\x7e]+$/.test(topDirName) || topDirName.includes("/") || topDirName.includes("\\")) {
    throw new Error(`--top-dir 必须是单层纯 ASCII 目录名：${topDirName}`);
  }
  if (!existsSync(path.join(monorepoDir, "uv.lock"))) {
    throw new Error(`monorepoDir 不是 ghrah-monorepo 根目录（缺 uv.lock）：${monorepoDir}`);
  }
  assertToolAvailable("git", "需要 git 生成当前工作树快照");
  assertToolAvailable("uv", "需要 uv 从 uv.lock 导出并安装依赖");
  assertToolAvailable("pnpm", "需要 pnpm 构建 observer-web 前端");
  findPython3();

  const workRoot = await mkdtemp(path.join(os.tmpdir(), "ghrah-portable-work-"));
  log(`临时工作目录：${workRoot}（构建完成后自动清理）`);
  try {
    const monoSnapshot = path.join(workRoot, "monorepo");
    const stagingDir = path.join(workRoot, "staging");
    await mkdir(stagingDir, { recursive: true });
    const snapshotCommit = await snapshotWorkingTree(monorepoDir, monoSnapshot);
    log(`工作树快照完成（含未提交与非忽略未跟踪源码）：${snapshotCommit.slice(0, 12)}`);

    const packages = await verifyShippedContracts(monoSnapshot);
    await buildPythonRuntime(monoSnapshot, stagingDir);
    await buildFrontend(monoSnapshot, stagingDir);
    await writeStagingMetadata(stagingDir, packages, snapshotCommit);
    await verifyStaging(stagingDir, monoSnapshot, packages);

    await writeZip(stagingDir, outputZip, topDirName);
    const digest = await sha256File(outputZip);
    await writeFile(`${outputZip}.sha256`, `${digest}  ${path.basename(outputZip)}\n`, "utf8");
    const size = (await lstat(outputZip)).size;
    log(`打包完成：${outputZip}`);
    log(`大小：${size} bytes`);
    log(`SHA-256：${digest}`);
  } finally {
    if (!keepWork) {
      await rm(workRoot, { recursive: true, force: true });
    } else {
      log(`已按 --keep-work 保留临时目录：${workRoot}`);
    }
  }
}

main().catch((error) => {
  console.error(`[portable-zip] 失败：${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
