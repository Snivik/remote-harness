// The little there is of a terminal interface: headings, ticks and questions. With nobody to ask (no terminal, or
// --yes) a question answers itself with its default.
import { createInterface } from "node:readline/promises";

const colour = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (text: string) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
export const bold = paint("1");
export const dim = paint("2");
export const green = paint("32");
export const yellow = paint("33");
export const cyan = paint("36");

export const say = (text = "") => console.log(text);
export const heading = (text: string) => say(`\n${bold(text)}`);
export const done = (text: string) => say(`${green("✓")} ${text}`);
export const warn = (text: string) => say(`${yellow("!")} ${text}`);
export const step = (text: string) => say(dim(`… ${text}`));

let asking = Boolean(process.stdin.isTTY && process.stdout.isTTY);
export const interactive = () => asking;
export const dontAsk = () => {
  asking = false;
};

async function line(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl-C or the terminal closing: stop, rather than take the default.
  const closed = new Promise<never>((_, reject) => rl.once("close", () => reject(new Error("Stopped."))));
  closed.catch(() => {});
  rl.once("SIGINT", () => rl.close());
  try {
    return (await Promise.race([rl.question(prompt), closed])).trim();
  } finally {
    rl.close();
  }
}

export async function ask(question: string, fallback = ""): Promise<string> {
  if (!asking) return fallback;
  return (await line(`${question}${fallback ? dim(` [${fallback}]`) : ""} `)) || fallback;
}

export async function yes(question: string, fallback = true): Promise<boolean> {
  if (!asking) return fallback;
  for (;;) {
    const a = (await line(`${question} ${dim(fallback ? "[Y/n]" : "[y/N]")} `)).toLowerCase();
    if (!a) return fallback;
    if (/^y(es)?$/.test(a)) return true;
    if (/^no?$/.test(a)) return false;
  }
}

export interface Choice<T> {
  value: T;
  label: string;
  about?: string;
}

/** One of a few, by number; `fallback` is the one Enter picks. */
export async function choose<T>(question: string, choices: Choice<T>[], fallback: T): Promise<T> {
  if (!asking) return fallback;
  say(question);
  choices.forEach((c, i) => say(`  ${cyan(String(i + 1))}  ${c.label}${c.about ? dim(`  ${c.about}`) : ""}`));
  const preset = choices.findIndex((c) => c.value === fallback) + 1;
  for (;;) {
    const a = await line(`Choose 1–${choices.length} ${dim(`[${preset}]`)} `);
    const n = a ? Number(a) : preset;
    if (choices[n - 1]) return choices[n - 1]!.value;
  }
}

/** Something not to show on screen, such as an API key: typed or pasted unseen, or read from a pipe. */
export async function secret(question: string): Promise<string> {
  if (!process.stdin.isTTY) return (await new Response(Bun.stdin.stream()).text()).trim();
  process.stdout.write(`${question} `);
  process.stdin.setRawMode(true);
  let listen: ((chunk: Buffer) => void) | undefined;
  try {
    // Not `for await`: leaving that loop closes the terminal for the questions after this one.
    return await new Promise<string>((resolve, reject) => {
      let typed = "";
      listen = (chunk) => {
        for (const c of chunk.toString().replace(/\x1b\[20[01]~/g, "")) {
          if (c === "\r" || c === "\n") return resolve(typed.trim());
          if (c === "\x03") return reject(new Error("Stopped."));
          if (c === "\x7f" || c === "\b") typed = typed.slice(0, -1);
          else if (c >= " ") typed += c;
        }
      };
      process.stdin.on("data", listen);
      process.stdin.resume();
    });
  } finally {
    if (listen) process.stdin.off("data", listen);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    process.stdout.write("\n");
  }
}
