// script wants a pipe as its input, not the socket Node gives a child: cat makes it. BSD's script (a Mac) takes the
// command after the file; util-linux's (Linux) one line with -c, and -e for the command's exit code.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

export function inATerminal(command: string[]): ChildProcessWithoutNullStreams {
  const line = process.platform === "darwin"
    ? `cat | script -q /dev/null ${command.map(quoted).join(" ")}`
    : `cat | script -q -e -c ${quoted(command.map(quoted).join(" "))} /dev/null`;
  return spawn("sh", ["-c", line], { stdio: ["pipe", "pipe", "pipe"] });
}

/** The terminal echoes "^D" and two backspaces, wherever the output was, when its input ends. */
export const terminalText = (output: string) => output.replaceAll("\r", "").replaceAll("^D\b\b", "");
