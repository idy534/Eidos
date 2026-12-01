import { BlockList, isIP } from "node:net";
import { command } from "./system.mjs";

export const networkProbePolicy = Object.freeze({ startupRequests: 3, intervalSeconds: 60, timeoutSeconds: 8, expectedStatus: 401 });
const probeFile = "network-probe.jsonl";
const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" };
const special = new BlockList();
for (const [address, prefix] of [["198.18.0.0", 15], ["192.0.2.0", 24], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]]) special.addSubnet(address, prefix);
for (const [address, prefix] of [["fc00::", 7], ["2001:db8::", 32]]) special.addSubnet(address, prefix, "ipv6");

export function possibleFakeIP(address) {
  const family = isIP(address);
  return family !== 0 && special.check(address, family === 6 ? "ipv6" : "ipv4");
}

async function resolveHost(host, signal) {
  const result = await command("/usr/bin/dscacheutil", ["-q", "host", "-a", "name", host], { env, signal, timeoutMs: 8000, maxBytes: 8192 });
  if (result.code !== 0 || result.stopped) return [];
  return [...result.stdout.toString().matchAll(/^(?:ip_address|ipv6_address):\s+(\S+)/gm)].map(match => match[1]).filter(isIP);
}

async function routeTo(address, signal) {
  const result = await command("/sbin/route", ["-n", "get", isIP(address) === 6 ? "-inet6" : "-inet", address],
    { env, signal, timeoutMs: 2000, maxBytes: 8192 });
  const route = result.code === 0 && !result.stopped ? result.stdout.toString() : "";
  const networkInterface = route.match(/^\s*interface:\s+([\w.:-]+)\s*$/m)?.[1] ?? null;
  const gateway = route.match(/^\s*gateway:\s+(\S+)/m)?.[1] ?? "";
  return { address, interface: networkInterface, gateway: isIP(gateway) || /^link#\d+$/.test(gateway) ? gateway : null };
}

export async function probeNetwork(url, { phase, signal, timeoutMs = networkProbePolicy.timeoutSeconds * 1000 }) {
  const at = new Date().toISOString();
  // A fresh curl process uses the OS network path including any transparent TUN. Ignore curlrc and proxy environment variables.
  const result = await command("/usr/bin/curl", ["--disable", "--silent", "--noproxy", "*", "--max-time", String(timeoutMs / 1000),
    "--header", "Content-Type: application/json", "--data", "{}", "--output", "/dev/null",
    "--write-out", "%{http_code}\t%{time_starttransfer}\t%{remote_ip}\t%{local_ip}", url.href],
  { env, signal, timeoutMs: timeoutMs + 1000, maxBytes: 8192 });
  const [status, firstByte, remote, local] = result.stdout.toString().trim().split("\t");
  const httpStatus = Number(status) || null;
  const error = result.stopped ?? (result.code === 28 ? "timeout" : result.code !== 0 ? `curl_${result.code ?? result.exitSignal}`
    : httpStatus !== networkProbePolicy.expectedStatus ? "unexpected_status" : null);
  return { at, phase, httpStatus, firstByteMs: httpStatus && Number.isFinite(Number(firstByte)) ? Math.round(Number(firstByte) * 1000) : null,
    remoteAddress: isIP(remote ?? "") ? remote : null, localAddress: isIP(local ?? "") ? local : null, error };
}

export async function checkNetworkStartup({ url, batch, evidence, signal, resolve = resolveHost, timeoutMs }) {
  const startedAt = new Date().toISOString();
  const addresses = [...new Set(await resolve(url.hostname, signal))].filter(isIP);
  signal?.throwIfAborted();
  const probes = addresses.length ? await Promise.all(Array.from({ length: networkProbePolicy.startupRequests }, () =>
    probeNetwork(url, { phase: "startup", signal, timeoutMs }))) : [{ at: startedAt, phase: "startup", error: "dns_failed" }];
  for (const probe of probes) await evidence.record(probeFile, probe);
  const targets = [...new Set([...addresses, ...probes.map(probe => probe.remoteAddress).filter(Boolean)])];
  const routes = await Promise.all(targets.map(address => routeTo(address, signal)));
  const snapshot = { schemaVersion: 1, batch, startedAt, host: url.hostname, dns: addresses.map(address => ({ address, possibleFakeIP: possibleFakeIP(address) })),
    routes, probes, passed: addresses.length > 0 && probes.every(probe => probe.error === null) };
  await evidence.json("network-preflight.json", snapshot);
  return snapshot;
}

export async function withNetworkProbes({ url, evidence, signal, intervalMs = networkProbePolicy.intervalSeconds * 1000, timeoutMs }, execute) {
  const done = new AbortController();
  const active = signal ? AbortSignal.any([signal, done.signal]) : done.signal;
  let pending;
  let failure;
  const timer = setInterval(() => {
    if (pending || active.aborted) return;
    pending = probeNetwork(url, { phase: "periodic", signal: active, timeoutMs }).then(probe => {
      if (!active.aborted) return evidence.record(probeFile, probe);
    }).catch(error => { failure = error; done.abort(error); }).finally(() => { pending = undefined; });
  }, intervalMs);
  try {
    return await execute(active);
  } finally {
    clearInterval(timer);
    done.abort();
    await pending;
    if (failure) throw failure;
  }
}
