import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { GuestActor, GuestRequest, GuestResponse } from "@twincut/contracts";
import { FakeVirtaxProvider, type GuestExecHandler, type MachineRecord } from "@twincut/virtax";

/** The folder that holds the Python package `guests`. */
const EXPERIMENT_DIR = fileURLToPath(new URL("../../../", import.meta.url));

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason?: unknown) => void;
}

export class PythonGuestHarness {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly rl: readline.Interface;
  private readonly queue: PendingCall[] = [];
  private closed = false;

  constructor(pythonBin = "python") {
    this.proc = spawn(pythonBin, ["-m", "guests.booking.harness"], {
      cwd: EXPERIMENT_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => {
      const next = this.queue.shift();
      if (!next) return;
      try {
        next.resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (err) {
        next.reject(err);
      }
    });
    this.proc.on("exit", (code) => {
      this.closed = true;
      while (this.queue.length > 0) {
        const p = this.queue.shift();
        p?.reject(new Error(`Python guest harness exited unexpectedly (${code})`));
      }
    });
  }

  async send(cmd: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw new Error("PythonGuestHarness is already closed");
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.proc.stdin.write(JSON.stringify(cmd) + "\n", "utf8");
    });
  }

  async boot(params: {
    machineId: string;
    actor: GuestActor;
    historyId: string;
    trialId: string;
    intent?: string;
    payload?: string;
    hardened?: boolean;
    stockCode?: string;
    quantity?: number;
    unitPriceGbp?: string;
  }): Promise<void> {
    const res = await this.send({ op: "boot", ...params });
    if (!res.ok) throw new Error(`Harness boot failed: ${JSON.stringify(res)}`);
  }

  async capture(machineId: string, pointId: string): Promise<void> {
    const res = await this.send({ op: "capture", machineId, pointId });
    if (!res.ok) throw new Error(`Harness capture failed: ${JSON.stringify(res)}`);
  }

  async restore(params: {
    pointId: string;
    machineId: string;
    historyId: string;
    trialId: string;
    hardened?: boolean;
    cold?: boolean;
  }): Promise<void> {
    const res = await this.send({ op: "restore", ...params });
    if (!res.ok) throw new Error(`Harness restore failed: ${JSON.stringify(res)}`);
  }

  async exec(machineId: string, request: GuestRequest): Promise<GuestResponse> {
    const res = await this.send({ op: "exec", machineId, request });
    if (!res.ok || !res.response) {
      throw new Error(`Harness exec failed: ${JSON.stringify(res)}`);
    }
    return res.response as GuestResponse;
  }

  async stop(machineId: string): Promise<void> {
    if (this.closed) return;
    await this.send({ op: "stop", machineId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.send({ op: "close" }).catch(() => undefined);
    this.rl.close();
    this.proc.kill();
    this.closed = true;
  }

  asExecHandler(): GuestExecHandler {
    return async (
      machine: MachineRecord,
      _actor: GuestActor,
      request: GuestRequest,
    ): Promise<GuestResponse> => {
      return this.exec(machine.id, request);
    };
  }
}

export function createLocalProviderWithHarness(pythonBin = "python"): {
  provider: FakeVirtaxProvider;
  harness: PythonGuestHarness;
} {
  const harness = new PythonGuestHarness(pythonBin);
  const provider = new FakeVirtaxProvider({
    clusterName: "local-python-sqlite",
    execHandler: harness.asExecHandler(),
  });
  return { provider, harness };
}
