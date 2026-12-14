import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureLinger, gatewayNodeArgs, launchdPlist, lingerState, quoteUnit, resolveServiceScope, restartService, serviceActiveState, serviceFile, serviceSpec, stableNode, stopWindowsGateway, systemdUnit, uninstallService } from "./service.mts";

const spec = serviceSpec({ node: "/usr/bin/node", cli: "/home/me/.threebot/runtime/current/server/cli.mjs", home: "/home/me/.threebot", pathEnv: "/opt/bin:/usr/bin", nodeArgs: [] });

test("the launchd agent runs `serve` from the current link and keeps the user's PATH", () => {
  const plist = launchdPlist(spec);
  assert.match(plist, /<string>tools\.threebot\.gateway<\/string>/);
  assert.match(plist, /<string>\/usr\/bin\/node<\/string>\s*<string>\/home\/me\/\.threebot\/runtime\/current\/server\/cli\.mjs<\/string>\s*<string>serve<\/string>/);
  assert.match(plist, new RegExp(`<key>PATH</key><string>/usr/bin${path.delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/opt/bin`));
  assert.match(plist, /<key>THREEBOT_SERVICE<\/key><string>1<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
});

test("values are escaped in the plist and quoted in the systemd unit", () => {
  const odd = serviceSpec({ node: "/usr/bin/node", cli: "/Users/A & B/cli.mjs", home: "/Users/A & B/.threebot", pathEnv: "", nodeArgs: [] });
  assert.match(launchdPlist(odd), /A &amp; B/);
  const unit = systemdUnit(odd);
  assert.match(unit, /^ExecStart=\/usr\/bin\/node "\/Users\/A & B\/cli\.mjs" serve$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("the service uses the PATH entry for node, not the versioned folder it points into", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tb-node-"));
  const cellar = path.join(dir, "Cellar", "node", "26.0.0", "bin");
  mkdirSync(cellar, { recursive: true });
  writeFileSync(path.join(cellar, "node"), "#!/bin/sh\n");
  chmodSync(path.join(cellar, "node"), 0o755);
  if (process.platform === "win32") {
    // Directory junctions exercise realpath resolution without requiring Developer Mode.
    symlinkSync(cellar, path.join(dir, "bin"), "junction");
  } else {
    mkdirSync(path.join(dir, "bin"));
    symlinkSync(path.join(cellar, "node"), path.join(dir, "bin", "node"));
  }
  assert.equal(stableNode(path.join(cellar, "node"), `/nowhere${path.delimiter}${path.join(dir, "bin")}`), path.join(dir, "bin", "node"));
  assert.equal(stableNode(path.join(cellar, "node"), "/nowhere"), path.join(cellar, "node"));
});


test("Windows restart stops only the gateway, preserving its updater child", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "tb-stop-"));
  const service = serviceSpec({ node: process.execPath, cli: path.join(home, "cli.mjs"), home });
  writeFileSync(path.join(home, "gateway.pid"), "12345");
  const calls: { command: string; args: string[] }[] = [];
  await stopWindowsGateway(service, async (command, args) => { calls.push({ command, args }); return ""; });
  assert.deepEqual(calls, [{ command: "taskkill", args: ["/PID", "12345", "/F"] }]);
});

type Call = { command: string; args: string[] };
const recorder = (answers: Record<string, string | Error> = {}) => {
  const calls: Call[] = [];
  const exec = async (command: string, args: string[]) => {
    calls.push({ command, args });
    const answer = answers[[command, ...args].join(" ")];
    if (answer instanceof Error) throw answer;
    return answer ?? "";
  };
  return { calls, exec, lines: () => calls.map((c) => [c.command, ...c.args].join(" ")) };
};

test("the systemd unit survives an unattended server: no start limit, a clean stop, every directive valid in --user", () => {
  const unit = systemdUnit(spec);
  assert.match(unit, /^\[Unit\][\s\S]*^StartLimitIntervalSec=0$[\s\S]*^\[Service\]/m);
  assert.match(unit, /^KillMode=control-group$/m);
  assert.match(unit, /^TimeoutStopSec=20$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  // Root-only directives never appear in a unit an unprivileged user manager loads.
  assert.doesNotMatch(unit, /OOMScoreAdjust=-|^User=|Wants=network-online/m);
  assert.match(unit, /^StandardOutput=append:\/home\/me\/\.threebot\/logs\/gateway\.log$/m);
});

test("a root system unit runs as that account, waits for the network and starts with the machine", () => {
  const system = serviceSpec({ node: "/usr/bin/node", cli: "/root/.threebot/runtime/current/server/cli.mjs", home: "/root/.threebot", scope: "system", user: "root", uid: 0, nodeArgs: [] });
  const unit = systemdUnit(system);
  assert.match(unit, /^User=root$/m);
  assert.match(unit, /^Wants=network-online\.target$/m);
  assert.match(unit, /^WantedBy=multi-user\.target$/m);
  assert.match(unit, /^Environment=XDG_RUNTIME_DIR=\/run\/user\/0$/m);
  assert.match(unit, /^Environment=THREEBOT_SERVICE_SCOPE=system$/m);
  assert.match(unit, /^StartLimitIntervalSec=0$/m);
  assert.equal(serviceFile(system, "linux"), "/etc/systemd/system/threebot.service");
});

test("unit values can't inject directives, and specifiers and $ are escaped", () => {
  assert.throws(() => quoteUnit("/tmp/x\nExecStartPre=/bin/sh -c evil"), /line break/);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/a\nb/cli.mjs", home: "/h", nodeArgs: [] })), /line break/);
  assert.equal(quoteUnit("/home/100%/x"), "/home/100%%/x");
  const unit = systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/opt/$HOME/cli.mjs", home: "/h", nodeArgs: [] }));
  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/opt\/\$\$HOME\/cli\.mjs serve$/m);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h\n[Service]", nodeArgs: [] })), /line break|working directory|log path/);
  // WorkingDirectory= is never quoted: systemd wouldn't unquote it.
  assert.match(systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/srv/o'neil 1/.threebot", nodeArgs: [] })), /^WorkingDirectory=\/srv\/o'neil 1\/\.threebot$/m);
  assert.throws(() => systemdUnit(serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h", scope: "system", user: "root\nExecStartPre=/x", uid: 0, nodeArgs: [] })), /system service/);
});

test("low-memory Linux hosts cap the gateway's heap on its command line, not in NODE_OPTIONS", () => {
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: {} }), ["--max-old-space-size=384"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 4 * 1024 ** 3, env: {} }), ["--max-old-space-size=512"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 8 * 1024 ** 3, env: {} }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "darwin", totalMem: 2 * 1024 ** 3, env: {} }), []);
  // The service never sees the installing shell's NODE_OPTIONS, so its cap is carried onto the command line.
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { NODE_OPTIONS: "--max-old-space-size=900" } }), ["--max-old-space-size=900"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 16 * 1024 ** 3, env: { NODE_OPTIONS: "--enable-source-maps" } }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 16 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "1024" } }), ["--max-old-space-size=1024"]);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "0" } }), []);
  assert.deepEqual(gatewayNodeArgs({ platform: "linux", totalMem: 2 * 1024 ** 3, env: { THREEBOT_MAX_OLD_SPACE_MB: "1; rm -rf /" } }), []);
  const lean = serviceSpec({ node: "/usr/bin/node", cli: "/c/cli.mjs", home: "/h", nodeArgs: ["--max-old-space-size=384"] });
  assert.match(systemdUnit(lean), /^ExecStart=\/usr\/bin\/node --max-old-space-size=384 \/c\/cli\.mjs serve$/m);
  assert.doesNotMatch(systemdUnit(lean), /NODE_OPTIONS/);
  assert.match(launchdPlist(lean), /<string>\/usr\/bin\/node<\/string>\s*<string>--max-old-space-size=384<\/string>\s*<string>\/c\/cli\.mjs<\/string>/);
});

test("root gets a system unit, everyone else a user unit, and an existing unit decides for management", () => {
  assert.equal(resolveServiceScope({ platform: "linux", uid: 1000, purpose: "install" }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, purpose: "install" }), "system");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, purpose: "install", requested: "user" }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 1000, requested: "system" }), "system");
  assert.equal(resolveServiceScope({ platform: "darwin", uid: 0, requested: "system" }), "user");
  // A root install from before system units keeps being managed where it is.
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: false, userUnitExists: true }), "user");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: true, userUnitExists: true }), "system");
  assert.equal(resolveServiceScope({ platform: "linux", uid: 0, systemUnitExists: false, userUnitExists: false }), "system");
});

test("restart, status and uninstall talk to the unit's own systemd manager", async () => {
  const system = serviceSpec({ node: "/usr/bin/node", cli: "/c.mjs", home: "/h", scope: "system", user: "root", uid: 0, nodeArgs: [] });
  const sys = recorder({ "systemctl is-active threebot.service": "active\n" });
  await restartService(system, { platform: "linux", exec: sys.exec });
  assert.equal(await serviceActiveState(system, { platform: "linux", exec: sys.exec }), "active");
  assert.deepEqual(sys.lines(), ["systemctl restart threebot.service", "systemctl is-active threebot.service"]);

  const usr = recorder({ "systemctl --user is-active threebot.service": new Error("inactive") });
  await restartService(spec, { platform: "linux", exec: usr.exec });
  assert.equal(await serviceActiveState(spec, { platform: "linux", exec: usr.exec }), "inactive");
  assert.deepEqual(usr.lines(), ["systemctl --user restart threebot.service", "systemctl --user is-active threebot.service"]);

  const gone = recorder();
  await uninstallService({ ...system, unit: "threebot-test-never-installed.service" }, { platform: "linux", exec: gone.exec });
  assert.deepEqual(gone.lines(), ["systemctl disable --now threebot-test-never-installed.service", "systemctl daemon-reload"]);
});

test("linger is read and enabled best-effort, and a polkit refusal is reported with the sudo command", async () => {
  const already = recorder({ "loginctl show-user me -p Linger --value": "yes\n" });
  assert.deepEqual(await ensureLinger("me", already.exec), { state: "already", user: "me", command: "sudo loginctl enable-linger me" });

  let lingering = false;
  const enable = async (command: string, args: string[]) => {
    const line = [command, ...args].join(" ");
    if (line === "loginctl enable-linger me") { lingering = true; return ""; }
    if (line === "loginctl show-user me -p Linger --value") return lingering ? "yes" : "no";
    throw new Error(`unexpected ${line}`);
  };
  assert.equal((await ensureLinger("me", enable)).state, "enabled");

  const denied = recorder({ "loginctl show-user me -p Linger --value": "no", "loginctl enable-linger me": new Error("Could not enable linger: Access denied\nmore") });
  assert.deepEqual(await ensureLinger("me", denied.exec), { state: "denied", user: "me", command: "sudo loginctl enable-linger me", error: "Could not enable linger: Access denied" });

  // No loginctl at all (a container): nothing to do, nothing thrown.
  const missing = recorder({ "loginctl show-user me -p Linger --value": Object.assign(new Error("spawn loginctl ENOENT"), { code: "ENOENT" }) });
  assert.equal((await ensureLinger("me", missing.exec)).state, "unavailable");
  // An account with no session yet reads as "no".
  assert.equal(await lingerState("me", recorder({ "loginctl show-user me -p Linger --value": new Error("Failed to get user: User ID 1000 is not logged in or lingering") }).exec), "no");
  // A name loginctl would never see is not passed on.
  const odd = recorder();
  assert.equal(await lingerState("-p evil", odd.exec), "unknown");
  assert.deepEqual(odd.calls, []);
});
