const CTRL_C = "\u0003";

export interface Terminal {
  ask(prompt: string, o?: { echo?: boolean }): Promise<string>;
  close(): void;
}

export function terminal(): Terminal | undefined {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY) return undefined;
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  const lines: string[] = [];
  let line = "";
  let echo = false;
  let afterReturn = false;
  let waiting: ((line: string) => void) | undefined;
  const close = () => {
    stdin.setRawMode(false);
    stdin.pause();
  };
  stdin.on("data", (chunk: string) => {
    for (const c of chunk) {
      if (c === CTRL_C) {
        close();
        stdout.write("\n");
        process.exit(130);
      }
      const lineFeedAfterReturn = c === "\n" && afterReturn;
      afterReturn = c === "\r";
      if (lineFeedAfterReturn) continue;
      if (c === "\r" || c === "\n") {
        lines.push(line);
        line = "";
        echo = false;
        if (waiting) {
          stdout.write("\n");
          const take = waiting;
          waiting = undefined;
          take(lines.shift()!);
        }
      } else if (c === "\u007f" || c === "\b") {
        if (line && echo) stdout.write("\b \b");
        line = line.slice(0, -1);
      } else if (c >= " ") {
        line += c;
        if (echo) stdout.write(c);
      }
    }
  });
  return {
    ask(prompt, o = {}) {
      stdout.write(prompt);
      echo = o.echo === true;
      if (lines.length) {
        stdout.write("\n");
        return Promise.resolve(lines.shift()!);
      }
      return new Promise((resolve) => (waiting = resolve));
    },
    close,
  };
}
