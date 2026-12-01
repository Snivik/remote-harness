// The worker's API: newline-delimited JSON frames on a Unix socket. Any number of clients may attach and
// detach at any time; sessions keep running either way. Remote clients come in through `attach` over SSH.
import type { Socket } from "bun";
import { existsSync, rmSync } from "node:fs";
import { ClientFrame, parseJson, type WorkerFrame } from "@harness/protocol";
import type { Manager } from "./manager";

interface Conn {
  inbox: string;
  /** Bytes the kernel didn't take yet; flushed on `drain`. Big replays can be several MB. */
  outbox: Buffer[];
}

function write(socket: Socket<Conn>, frame: WorkerFrame) {
  const bytes = Buffer.from(JSON.stringify(frame) + "\n");
  if (socket.data.outbox.length) {
    socket.data.outbox.push(bytes);
    return;
  }
  const n = socket.write(bytes);
  if (n < bytes.length) socket.data.outbox.push(bytes.subarray(Math.max(n, 0)));
}

function flush(socket: Socket<Conn>) {
  while (socket.data.outbox.length) {
    const head = socket.data.outbox[0]!;
    const n = socket.write(head);
    if (n < head.length) {
      socket.data.outbox[0] = head.subarray(Math.max(n, 0));
      return;
    }
    socket.data.outbox.shift();
  }
}

export function startServer(manager: Manager, path: string) {
  if (existsSync(path)) rmSync(path);
  const clients = new Set<Socket<Conn>>();
  const broadcast = (frame: WorkerFrame) => {
    for (const c of clients) write(c, frame);
  };
  manager.subscribe((event) => broadcast({ type: "event", event }));
  manager.onInfoChanged(() => broadcast({ type: "hello", worker: manager.info() }));

  const handle = async (socket: Socket<Conn>, line: string) => {
    const parsed = ClientFrame.safeParse(parseJson(line));
    if (!parsed.success) return;
    const frame = parsed.data;
    // Answer pings so the app can tell a stuck worker from a quiet one.
    if (frame.type === "ping") return write(socket, { type: "pong" });
    try {
      const data = await manager.handle(frame.command);
      write(socket, { type: "result", requestId: frame.requestId, ok: true, data });
    } catch (err) {
      const error = String((err as Error).message ?? err);
      console.error(`${new Date().toISOString()} ${frame.command.type} failed: ${error}`);
      write(socket, { type: "result", requestId: frame.requestId, ok: false, error });
    }
  };

  const server = Bun.listen<Conn>({
    unix: path,
    socket: {
      open(socket) {
        socket.data = { inbox: "", outbox: [] };
        clients.add(socket);
        write(socket, { type: "hello", worker: manager.info() });
      },
      data(socket, chunk) {
        socket.data.inbox += chunk.toString();
        let i: number;
        while ((i = socket.data.inbox.indexOf("\n")) >= 0) {
          const line = socket.data.inbox.slice(0, i);
          socket.data.inbox = socket.data.inbox.slice(i + 1);
          if (line.trim()) void handle(socket, line);
        }
      },
      drain: flush,
      close(socket) {
        clients.delete(socket);
      },
      error(socket) {
        clients.delete(socket);
      },
    },
  });
  return {
    clients: () => clients.size,
    stop() {
      server.stop(true);
      rmSync(path, { force: true });
    },
  };
}

/** One request over the socket, for the CLI. */
export async function request(path: string, command: unknown): Promise<unknown> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let inbox = "";
    Bun.connect<undefined>({
      unix: path,
      socket: {
        open(socket) {
          socket.write(JSON.stringify({ type: "command", requestId, command }) + "\n");
        },
        data(socket, chunk) {
          inbox += chunk.toString();
          let i: number;
          while ((i = inbox.indexOf("\n")) >= 0) {
            const frame = parseJson(inbox.slice(0, i)) as WorkerFrame | undefined;
            inbox = inbox.slice(i + 1);
            if (frame?.type === "result" && frame.requestId === requestId) {
              socket.end();
              if (frame.ok) resolve(frame.data);
              else reject(new Error(frame.error));
            }
          }
        },
        error(_socket, err) {
          reject(err);
        },
      },
    }).catch(() => reject(new Error("The worker isn't running. Start it with `harness-worker service install` or `harness-worker serve`.")));
  });
}

/**
 * Bridge the worker socket to stdin/stdout: `ssh host harness-worker attach` is how the app connects.
 * Exits when either side closes, so a dropped SSH connection ends it cleanly.
 */
export async function attach(path: string): Promise<void> {
  const connect = () =>
    Bun.connect<{ pending: Buffer[] }>({
      unix: path,
      socket: {
        open(socket) {
          socket.data = { pending: [] };
        },
        data(_socket, chunk) {
          process.stdout.write(chunk);
        },
        drain(socket) {
          while (socket.data.pending.length) {
            const head = socket.data.pending[0]!;
            const n = socket.write(head);
            if (n < head.length) {
              socket.data.pending[0] = head.subarray(Math.max(n, 0));
              return;
            }
            socket.data.pending.shift();
          }
        },
        close() {
          process.exit(0);
        },
        error() {
          process.exit(1);
        },
      },
    });
  const socket = await connect().catch(() => undefined);
  if (!socket) {
    process.stderr.write("HARNESS_WORKER_NOT_RUNNING\n");
    process.exit(4);
  }
  for await (const chunk of Bun.stdin.stream()) {
    const bytes = Buffer.from(chunk);
    if (socket.data.pending.length) {
      socket.data.pending.push(bytes);
      continue;
    }
    const n = socket.write(bytes);
    if (n < bytes.length) socket.data.pending.push(bytes.subarray(Math.max(n, 0)));
  }
  socket.end();
  process.exit(0);
}
