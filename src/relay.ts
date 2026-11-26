import { Command, parseJson, type RelayToWorkerFrame, type WorkerFrame } from "@harness/protocol";
import type { Manager } from "./manager";

/** Keeps one outbound WebSocket to the relay open, reconnecting with backoff. */
export function connectRelay(manager: Manager, relayUrl: string, token: string) {
  let ws: WebSocket | undefined;
  let backoff = 1000;
  let stopped = false;

  const send = (frame: WorkerFrame) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  };
  manager.subscribe((event) => send({ type: "event", event }));
  manager.onInfoChanged(() => send({ type: "hello", worker: manager.info() }));

  const open = () => {
    const url = new URL(relayUrl.replace(/\/$/, "") + "/worker");
    url.searchParams.set("id", manager.cfg.workerId);
    // Bun's WebSocket accepts headers, so the token stays out of the URL.
    ws = new WebSocket(url.toString(), { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
    ws.onopen = () => {
      backoff = 1000;
      console.log(`connected to relay ${relayUrl} as ${manager.cfg.name}`);
      send({ type: "hello", worker: manager.info() });
    };
    ws.onmessage = async (ev) => {
      const frame = parseJson(String(ev.data)) as RelayToWorkerFrame | undefined;
      if (frame?.type !== "command") return;
      const parsed = Command.safeParse(frame.command);
      if (!parsed.success) {
        return send({ type: "command.result", requestId: frame.requestId, clientId: frame.clientId, ok: false, error: parsed.error.message });
      }
      try {
        const data = await manager.handle(parsed.data);
        send({ type: "command.result", requestId: frame.requestId, clientId: frame.clientId, ok: true, data });
      } catch (err) {
        send({ type: "command.result", requestId: frame.requestId, clientId: frame.clientId, ok: false, error: String((err as Error).message ?? err) });
      }
    };
    ws.onclose = (ev) => {
      if (stopped) return;
      console.warn(`relay connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ""}); retrying in ${backoff / 1000}s`);
      setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 30_000);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  };

  open();
  return () => {
    stopped = true;
    ws?.close();
  };
}
