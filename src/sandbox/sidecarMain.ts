import { chmod, chown } from "node:fs/promises";
import { startSidecar } from "./sidecarServer.ts";

const secretNames = Object.keys(process.env).filter((name) => /(TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_?KEY)/i.test(name));
if (secretNames.length) {
  console.error(`Refusing to start with secrets in the environment: ${secretNames.join(", ")}`);
  process.exit(1);
}

// Only in-process tests may run without a dedicated identity. Never start this entrypoint as a root shell.
if (process.pid !== 1) throw new Error("Run the sandbox as PID 1 in its own PID namespace, without --init.");
const jobUid = Number(process.env["SANDBOX_JOB_UID"]);
const jobGid = Number(process.env["SANDBOX_JOB_GID"]);
const mode = process.env["SANDBOX_SOCKET_MODE"] ?? "0660";
if (!/^0?[0-7]{3}$/.test(mode)) throw new Error("Invalid SANDBOX_SOCKET_MODE");

await chown("/ipc", 0, 0);
await chmod("/ipc", 0o755);
const sidecar = await startSidecar({
  socketPath: "/ipc/sandbox.sock", socketMode: parseInt(mode, 8),
  workRoot: "/sandbox", jobUid, jobGid,
});
process.on("SIGTERM", () => void sidecar.stop().finally(() => process.exit(0)));
console.log("sandbox sidecar ready");
