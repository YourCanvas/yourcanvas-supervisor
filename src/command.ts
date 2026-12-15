import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { COMMANDS as HELP, NO_HOME_HELP } from "./help.ts";
import { defaultHome } from "./home.ts";

export const NO_HOME = "There is no Your Canvas home on this computer. Set one up in the app, or pair\nwith a home elsewhere.";
const MARK = "# Your Canvas: its command, yourcanvas";
const COMMANDS = Object.keys(HELP);
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

const placeLine = (place: string) => `release=${quote(path.join(place, "current", "yourcanvas"))}`;

export function commandScript(place: string): string {
  return [
    "#!/bin/sh",
    MARK,
    placeLine(place),
    '[ -x "$release" ] && exec "$release" "$@"',
    `known() { case ' ${COMMANDS.join(" ")} ' in *" $1 "*) return 0 ;; esac; return 1; }`,
    "help() {",
    "  cat << 'HELP'",
    NO_HOME_HELP,
    "HELP",
    "  exit 0",
    "}",
    `unknown() { printf '%s\\n' "Unknown command \\"$1\\"." 'Run "yourcanvas help" to see the available commands.' >&2; exit 2; }`,
    "case $1 in",
    '  "" | -h | --help) help ;;',
    '  help) [ $# -lt 2 ] || known "$2" || unknown "$2"; help ;;',
    "  --home | --home=*) ;;",
    `  -*) printf '%s\\n' "Unknown option \\"$1\\"." 'Run "yourcanvas help" to see the available options.' >&2; exit 2 ;;`,
    '  *) known "$1" || unknown "$1"; for arg in "$@"; do case $arg in -h | --help) help ;; esac; done ;;',
    "esac",
    `printf '%s\\n' ${NO_HOME.split("\n").map(quote).join(" ")} >&2`,
    "exit 3",
    "",
  ].join("\n");
}

/** zsh is a Mac's shell: its login shells read ~/.zprofile, which the system's PATH leaves ~/.local/bin out of. */
export const PROFILE_LINES = `\n${MARK}\ncase ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n`;

export function putCommandOnPath({ home, place, platform = process.platform, user = homedir() }: { home: string; place: string | undefined; platform?: NodeJS.Platform; user?: string }): string | undefined {
  if (!place || path.resolve(home) !== path.resolve(defaultHome(platform))) return undefined;
  try {
    const bin = path.join(user, ".local", "bin");
    const file = path.join(bin, "yourcanvas");
    const script = commandScript(place);
    const was = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (was !== undefined && !was.includes(MARK)) return undefined;
    if (was !== script) {
      mkdirSync(bin, { recursive: true });
      writeFileSync(`${file}.new`, script, { mode: 0o755 });
      renameSync(`${file}.new`, file);
    }
    if (platform === "darwin") {
      for (const name of [".zprofile", ".bash_profile"]) {
        const profile = path.join(user, name);
        if (name !== ".zprofile" && !existsSync(profile)) continue;
        if (!existsSync(profile) || !readFileSync(profile, "utf8").includes(MARK)) appendFileSync(profile, PROFILE_LINES);
      }
    }
    return `The command yourcanvas is in ${bin}: it works in a new terminal.`;
  } catch {
    return undefined;
  }
}
