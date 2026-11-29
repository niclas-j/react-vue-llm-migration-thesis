import { spawn } from "node:child_process";

const [timeoutRaw, command, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutRaw);
if (!command || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error("Usage: node process-group-runner.mjs <timeout-ms> <command> [...args]");
  process.exit(2);
}

const child = spawn(command, args, {
  cwd: process.cwd(),
  env: process.env,
  detached: process.platform !== "win32",
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

let timedOut = false;
let finished = false;
let terminationStarted = false;

function signalGroup(signal) {
  if (!child.pid) return;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, signal);
  } catch {
    // Die Prozessgruppe kann zwischen Statusprüfung und Signal bereits beendet sein.
  }
}

function groupIsAlive() {
  if (!child.pid) return false;
  try {
    process.kill(process.platform === "win32" ? child.pid : -child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function finish(code) {
  if (finished) return;
  finished = true;
  process.exitCode = code;
}

function terminateGroup() {
  if (terminationStarted) return;
  terminationStarted = true;
  timedOut = true;
  signalGroup("SIGTERM");
  const deadline = Date.now() + 5_000;
  const poll = setInterval(() => {
    if (!groupIsAlive()) {
      clearInterval(poll);
      finish(124);
    } else if (Date.now() >= deadline) {
      clearInterval(poll);
      signalGroup("SIGKILL");
      finish(124);
    }
  }, 50);
}

const timeout = setTimeout(terminateGroup, timeoutMs);

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, terminateGroup);
}

child.on("error", (error) => {
  clearTimeout(timeout);
  console.error(error);
  finish(127);
});

child.on("close", (code, signal) => {
  if (timedOut) return;
  clearTimeout(timeout);
  finish(code ?? (signal ? 1 : 0));
});
