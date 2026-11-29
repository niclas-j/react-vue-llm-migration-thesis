import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import * as os from "node:os";

export interface RemoteVerificationFile {
  path: string;
  sha256: string;
}

export interface RemoteBackupResult {
  provider: "restic-sftp";
  repository: string;
  snapshotId: string;
  host: string;
  tag: string;
  verifiedAt: string;
  verifiedFiles: string[];
}

const repositoryFile =
  process.env.RESULT_STORE_RESTIC_REPOSITORY_FILE ?? "/etc/restic-vps/repository";
const passwordFile =
  process.env.RESULT_STORE_RESTIC_PASSWORD_FILE ?? "/etc/restic-vps/secrets/repository-password";
const cacheDirectory = process.env.RESULT_STORE_RESTIC_CACHE_DIR ?? "/var/cache/restic-vps";
const sshConfig = process.env.RESULT_STORE_RESTIC_SSH_CONFIG ?? "/etc/restic-vps/ssh_config";
const sshHost = process.env.RESULT_STORE_RESTIC_SSH_HOST ?? "hetzner-storagebox";

function baseArguments(): string[] {
  return [
    "/usr/bin/restic",
    "--repository-file",
    repositoryFile,
    "--password-file",
    passwordFile,
    "--cache-dir",
    cacheDirectory,
    "--retry-lock",
    "30m",
    "-o",
    `sftp.command=ssh -F ${sshConfig} ${sshHost} -s sftp`,
  ];
}

function shortError(stderr: string | Buffer | null | undefined): string {
  const value = String(stderr ?? "").trim();
  return value.length > 4_000 ? value.slice(-4_000) : value;
}

function runResticText(arguments_: string[]): string {
  const result = spawnSync("sudo", ["-n", ...baseArguments(), ...arguments_], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `Restic wurde mit Exitcode ${result.status ?? "unbekannt"} beendet: ${shortError(result.stderr)}`,
    );
  }
  return result.stdout;
}

function snapshotIdFromJson(output: string): string {
  const objects: Array<Record<string, unknown>> = [];
  for (const line of output
    .split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)) {
    try {
      objects.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Restic darf zusätzlich menschenlesbare Statuszeilen ausgeben; relevant ist die Summary.
    }
  }
  const summary = objects.findLast(
    (entry) => entry.message_type === "summary" && typeof entry.snapshot_id === "string",
  );
  if (!summary || typeof summary.snapshot_id !== "string") {
    throw new Error("Restic hat nach dem Backup keine Snapshot-ID gemeldet.");
  }
  return summary.snapshot_id;
}

function resticSnapshotPath(absolutePath: string): string {
  return absolutePath.replace(/^\/+/, "");
}

async function dumpSha256(snapshotId: string, file: string): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      "sudo",
      ["-n", ...baseArguments(), "dump", snapshotId, resticSnapshotPath(file)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const hash = createHash("sha256");
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => hash.update(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4_000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `Restic-Restoreprüfung für ${file} endete mit Exitcode ${code}: ${shortError(stderr)}`,
          ),
        );
        return;
      }
      resolve(hash.digest("hex"));
    });
  });
}

export async function backupAndVerifyRemote(options: {
  checkpointId: string;
  backupPaths: string[];
  verificationFiles: RemoteVerificationFile[];
}): Promise<RemoteBackupResult> {
  if (!options.backupPaths.length) throw new Error("Remote-Backup hat keine Quellpfade.");
  if (!options.verificationFiles.length) {
    throw new Error("Remote-Backup hat keine Dateien für die Restoreprüfung.");
  }
  const host = process.env.RESULT_STORE_RESTIC_HOST ?? os.hostname().split(".")[0];
  const tag = "masterarbeit-result-store";
  const output = runResticText([
    "backup",
    "--json",
    "--quiet",
    "--host",
    host,
    "--tag",
    tag,
    "--tag",
    `checkpoint-${options.checkpointId}`,
    "--one-file-system",
    ...options.backupPaths,
  ]);
  const snapshotId = snapshotIdFromJson(output);
  for (const file of options.verificationFiles) {
    const actual = await dumpSha256(snapshotId, file.path);
    if (actual !== file.sha256) {
      throw new Error(
        `Remote-Restoreprüfung stimmt nicht: ${file.path} (${actual} statt ${file.sha256})`,
      );
    }
  }
  return {
    provider: "restic-sftp",
    repository: repositoryFile,
    snapshotId,
    host,
    tag,
    verifiedAt: new Date().toISOString(),
    verifiedFiles: options.verificationFiles.map((file) => file.path),
  };
}
