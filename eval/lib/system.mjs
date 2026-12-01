import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
export const evalRoot = path.join(repo, "eval");
export const git = "/usr/bin/git";

export function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function id(value) {
  if (!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value ?? "")) throw new Error("无效的评测编号");
  return value;
}

export async function privateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const canonical = await realpath(directory);
  const identity = await stat(canonical);
  if (identity.uid !== process.getuid() || !identity.isDirectory() || (identity.mode & 0o077)) {
    throw new Error("评测目录需要由当前用户拥有，并且只对当前用户开放");
  }
  return canonical;
}

export async function roots() {
  const values = [process.env.EIDOS_EVAL_RUNS_DIR, process.env.EIDOS_EVAL_PRIVATE_DIR];
  if (!values.every(value => value && path.isAbsolute(value))) {
    throw new Error("请用绝对路径设置 EIDOS_EVAL_RUNS_DIR 和 EIDOS_EVAL_PRIVATE_DIR");
  }
  // Check existing ancestors before mkdir, including symlink aliases of the checkout.
  async function canonical(location) {
    try {
      return await realpath(location);
    } catch (error) {
      if (error.code !== "ENOENT" || location === path.dirname(location)) throw error;
      return path.join(await canonical(path.dirname(location)), path.basename(location));
    }
  }
  const [runs, privateRoot] = await Promise.all(values.map(value => canonical(path.resolve(value))));
  const checkout = await realpath(repo);
  if ([runs, privateRoot].some(root => inside(checkout, root) || inside(root, checkout))
    || inside(runs, privateRoot) || inside(privateRoot, runs)) {
    throw new Error("评测输出、私有材料和源码必须使用互不重叠的目录");
  }
  await Promise.all([privateDirectory(runs), privateDirectory(privateRoot)]);
  return { runs, privateRoot };
}

export function isolatedEnvironment(home, temp, extra = {}) {
  return {
    HOME: home,
    ZDOTDIR: home,
    TMPDIR: temp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local/share"),
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    SHELL: "/bin/zsh",
    LANG: "en_US.UTF-8",
    TZ: "Asia/Seoul",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    ...extra,
  };
}

export function killGroup(pid, signal = "SIGKILL") {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export function command(program, args, { cwd, env, signal, timeoutMs = 60_000, maxBytes = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let stopped = null;
    function stop(reason) {
      stopped ??= reason;
      killGroup(child.pid);
    }
    const abort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    function capture(chunks, data) {
      bytes += data.length;
      if (bytes <= maxBytes) chunks.push(data);
      else stop("output_limit");
    }
    child.stdout.on("data", data => capture(stdout, data));
    child.stderr.on("data", data => capture(stderr, data));
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve({ code, exitSignal, stopped, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
}

export async function checked(program, args, options) {
  const result = await command(program, args, options);
  if (result.code !== 0 || result.stopped) {
    const detail = result.stderr.toString("utf8").trim().slice(-1800);
    throw new Error(`${path.basename(program)} ${args[0] ?? ""} 失败 (${result.stopped ?? result.code ?? result.exitSignal})${detail ? `\n${detail}` : ""}`);
  }
  return result.stdout;
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

export async function writeJson(file, value, encode = JSON.stringify) {
  const temporary = `${file}.tmp-${process.pid}`;
  await writeFile(temporary, `${encode(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}
