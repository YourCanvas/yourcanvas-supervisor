type Flag = { type: "string" | "boolean"; short?: string };
type Command = { operand?: "command" | "subcommand"; options: Record<string, Flag>; help: string };

const HOME: Record<string, Flag> = { home: { type: "string" } };

export const COMMANDS: Record<string, Command> = {
  help: { operand: "command", options: {  }, help: `Usage
  yourcanvas help [command]

Show the command overview, or detailed help for one command. You can also
pass --help or -h after any command.

Example
  yourcanvas help status` },
  status: { options: { json: { type: "boolean" }, ...HOME }, help: `Usage
  yourcanvas status [--json] [--home <folder>]

Show whether the Your Canvas home is running, its version, and the state of
both engines. When encryption is on, it also shows whether the home is locked.
If a previous release is kept for rollback, it shows until when.

Options
  --json           Print the full status as JSON
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  macOS and Linux.
  On Windows, it runs in your home's own Linux.

Examples
  yourcanvas status
  yourcanvas status --json

Exit codes
  0  Running
  3  Not running
  1  The home returned an error` },
  logs: { options: { follow: { type: "boolean", short: "f" }, ...HOME }, help: `Usage
  yourcanvas logs [-f | --follow] [--home <folder>]

Print the last 100 lines of your home's activity log. Use -f to stay attached
and print new lines as they arrive until you press Ctrl-C.

Options
  -f, --follow     Keep printing new log lines as they arrive
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  macOS and Linux. Reads supervisor.log in your home folder. Lower-level
  service output is in supervisor.out on macOS and in
  "journalctl --user -u yourcanvas-supervisor" on Linux.

Examples
  yourcanvas logs
  yourcanvas logs -f

Exit codes
  0  Log printed
  1  No log file exists yet` },
  start: { options: { ...HOME }, help: `Usage
  yourcanvas start [--home <folder>]

Start the Your Canvas background service on this computer. The service must
be installed first (by the app, setup, or install).

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  Uses launchd on macOS and systemd on Linux.
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas start` },
  stop: { options: { ...HOME }, help: `Usage
  yourcanvas stop [--home <folder>]

Stop the Your Canvas background service cleanly. It closes the front door,
stops both engines in order, and waits up to 150 seconds for shutdown. The
service stays installed and starts again with "yourcanvas start" or at login.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  Uses launchd on macOS and systemd on Linux.
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas stop

Exit codes
  0  Stopped cleanly
  1  Still answering after 150 seconds, or the service manager failed` },
  update: { options: { from: { type: "string" }, "fetch-only": { type: "boolean" }, version: { type: "string" }, ...HOME }, help: `Usage
  yourcanvas update [--from <folder or url>] [--fetch-only]
                    [--version <version>] [--home <folder>]

Check for a newer signed release, download it, and switch your home to it.
Before switching, it copies your data and verifies that both engines start on
the new release. If they do not, your home goes back to the previous release.

Care
  Works only for homes set up from a release, not source checkouts. Refused
  while your home is locked (unlock it first) or another update is running.

Options
  --from <folder or url>  Fetch release files from this folder or HTTP(S) URL
  --fetch-only            Download and prepare the release without switching
  --version <version>     Only update if the newest release is <version>
  --home <folder>         Use another home folder instead of the default
  -h, --help              Show this help

Systems
  macOS and Linux release homes.
  On Windows, it runs in your home's own Linux.

Examples
  yourcanvas update
  yourcanvas update --fetch-only
  yourcanvas update --from ./releases

Exit codes
  0  Up to date, updated, or fetched (--fetch-only)
  1  Locked, version mismatch, low disk space, busy, or update failed
  2  Home was not set up from a release, or invalid options` },
  restore: { options: { ...HOME }, help: `Usage
  yourcanvas restore [--home <folder>]

Go back to the previous release and the data copy saved right before the last
update. While running, your home restarts on the previous release and waits
for both engines. While stopped, it restores files on disk for your next start.

Care
  Changes made since the last update are replaced by the pre-update data copy.
  The previous release stays for 7 days, until the next update, or until the
  disk needs room. Works only for homes set up from a release.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  macOS and Linux release homes.
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas restore

Exit codes
  0  Restored to the previous release
  1  No previous release is kept, or restore failed
  2  Home was not set up from a release` },
  "pairing-link": { options: { via: { type: "string" }, ...HOME }, help: `Usage
  yourcanvas pairing-link [--via <host>] [--home <folder>]

Print a one-time link to pair your first device with this home. Open it in a
browser or paste it on the Your Canvas app's pairing screen. Once one device
is paired, add more devices in Settings > Home & devices > Add a device.

Care
  Keep this link private. It holds a one-time code valid for 10 minutes.
  Refused once any device is paired. If you lost every paired device, run
  "yourcanvas reset-pairing" first.

Options
  --via <host>     Use a verified address from "yourcanvas addresses"
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Example
  yourcanvas pairing-link

Exit codes
  0  Pairing link printed
  3  Not running
  1  A device is already paired, or the home returned an error` },
  addresses: { options: { add: { type: "string" }, remove: { type: "string" }, json: { type: "boolean" }, ...HOME }, help: `Usage
  yourcanvas addresses [--add <host> | --remove <host>]
                       [--json] [--home <folder>]

Show how your devices can reach this home. Add a private IPv4 address or
host name of this computer on your VPN. Your home checks its HTTPS
certificate at that address before sharing it with your paired devices.
Use a host name or IP without a port. Your existing HTTPS port stays in use.

Options
  --add <host>     Verify and share this address
  --remove <host>  Stop sharing an extra address
  --json           Print the list as JSON
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Example
  yourcanvas addresses --add pi4.example.net` },
  setup: { options: { remove: { type: "boolean" }, from: { type: "string" }, port: { type: "string" }, "engine-port": { type: "string" }, ...HOME }, help: `Usage
  yourcanvas setup [--from <folder or url>] [--port <number>]
                   [--engine-port <number>] [--home <folder>]
  yourcanvas setup --remove [--home <folder>]

Set up a Linux server as a Your Canvas home from an unpacked server package.
It checks server requirements, asks once for the few root steps needed,
fetches the disk images, writes the configuration, starts the service, puts
yourcanvas on your PATH, and prints a first pairing link. Safe to run again.

Care
  With --remove, Your Canvas stops and removes the service, all installed
  releases and disk images, and the root changes setup made. Your home data
  folder stays untouched, and setup tells you where it is.

Options
  --remove                Remove Your Canvas from this server (keeps data)
  --from <folder or url>  Fetch disk images from this folder or HTTP(S) URL
  --port <number>         Port where devices reach your home (1024-65535,
                          default 7443)
  --engine-port <number>  Internal engine port on this server (1024-65535,
                          default 7110)
  --home <folder>         Use another home folder instead of the default
  -h, --help              Show this help

Systems
  Linux only, from a release server package (usually ./yourcanvas-server/setup).
  On macOS and Windows, the desktop app sets up your home.

Examples
  ./yourcanvas-server/setup
  ./yourcanvas-server/setup --port 8443
  yourcanvas setup --remove

Exit codes
  0  Setup or removal finished
  1  A check failed, or setup was cancelled
  2  Not on Linux, not a server package, or invalid port` },
  install: { options: { port: { type: "string" }, "engine-port": { type: "string" }, ...HOME }, help: `Usage
  yourcanvas install [--port <number>] [--engine-port <number>]
                     [--home <folder>]

Create the home folder, write a first supervisor.json if none exists, check
host requirements, install the background service, and start it. For the
default home in a release install, it also puts yourcanvas in ~/.local/bin.

Care
  Normally called by the desktop app or when developing from source. On a
  Linux server package, use "setup" instead so permissions and images are
  handled too. --port and --engine-port apply only to a new configuration.

Options
  --port <number>         Front-door port for a new home (1024-65535,
                          default 7443)
  --engine-port <number>  Internal engine port for a new home (1024-65535,
                          default 7110)
  --home <folder>         Use another home folder instead of the default
  -h, --help              Show this help

Systems
  Installs a launchd user agent on macOS (needs Apple Silicon and macOS 26 or
  newer) and a systemd user service on Linux (needs /dev/kvm access in your
  user service manager).
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas install --home ~/yc-test --port 7543 --engine-port 7210

Exit codes
  0  Installed and started
  1  The service manager failed
  2  Invalid ports, ports given for an existing config, or host unsupported` },
  uninstall: { options: { ...HOME }, help: `Usage
  yourcanvas uninstall [--home <folder>]

Stop and remove the Your Canvas background service so it no longer starts at
login. Your home folder, data, configuration, and downloaded releases stay.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  Removes the launchd user agent on macOS and the systemd user service on
  Linux. To also remove Linux server releases and root changes, run
  "yourcanvas setup --remove".
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas uninstall` },
  prepare: { options: { check: { type: "boolean" }, from: { type: "string" }, ...HOME }, help: `Usage
  yourcanvas prepare [--check] [--from <folder or url>] [--home <folder>]

Check every component your home needs, then fetch or build what is missing.
In a release install, it downloads and verifies the disk images (reusing
unchanged images from another installed release). From a source checkout, it
builds the local tools, packages, and disk images.

Options
  --check                 Only check what is ready without fetching or building
  --from <folder or url>  Fetch disk images from this folder or HTTP(S) URL
                          (release installs only)
  --home <folder>         Use another home folder instead of the default
  -h, --help              Show this help

Systems
  macOS and Linux.
  On Windows, it runs in your home's own Linux.

Examples
  yourcanvas prepare --check
  yourcanvas prepare

Exit codes
  0  Everything is ready
  1  One or more pieces are missing or could not be prepared
  2  --from used outside a release install, or invalid options` },
  encrypt: { operand: "subcommand", options: { ...HOME }, help: `Usage
  yourcanvas encrypt <on | off | status> [--home <folder>]

Turn at-rest encryption on or off for sensitive sign-ins on this host, or
check its status. Encryption seals assistant sign-ins, saved site passwords,
the Your Canvas account sign-in, engine keys, and your conversations,
instructions and memory with a password you choose. While the assistant
works, that run's own files are plain on disk until it ends.
Site sessions, canvases, tasks, and logs are not encrypted.

Subcommands
  on      Set a password, show a 12-word recovery phrase once, verify two
          words, and seal your sign-ins (interactive, terminal only)
  off     Ask for your password and store sign-ins unencrypted again
          (interactive, terminal only)
  status  Show whether encryption is on or off and whether the home is locked
          (works even while the home is stopped)

Care
  With encryption on, your home starts locked after every restart and waits
  until you unlock it. Write the 12-word recovery phrase on paper and store it
  safely. If you lose both your password and your recovery phrase, your
  encrypted sign-ins are gone for good. Nobody can recover them.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Examples
  yourcanvas encrypt status
  yourcanvas encrypt on
  yourcanvas encrypt off

Exit codes
  0  Done, or status printed
  3  Not running (on and off only)
  1  Already on or off, wrong password, cancelled, or error
  2  Missing or unknown subcommand, or not in a terminal` },
  unlock: { options: { phrase: { type: "boolean" }, ...HOME }, help: `Usage
  yourcanvas unlock [--phrase] [--home <folder>]

Unlock an encrypted home after a restart so both engines can start. Prompts
for your encryption password in the terminal. You can also unlock from any
paired device.

Care
  Interactive and runs in a terminal only. Repeated wrong guesses are slowed
  down automatically.

Options
  --phrase         Unlock with your 12-word recovery phrase and set a new
                   password
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Examples
  yourcanvas unlock
  yourcanvas unlock --phrase

Exit codes
  0  Unlocked
  3  Not running
  1  Encryption is off, already unlocked, wrong password or phrase, or error
  2  Not in a terminal` },
  "reset-pairing": { options: { ...HOME }, help: `Usage
  yourcanvas reset-pairing [--home <folder>]

Revoke every device paired with this home so you can pair a first device
again with "yourcanvas pairing-link". Your site sessions, saved logins,
assistant sign-ins, canvases, tasks, and conversations stay as they are. The
connection engine restarts along the way, which takes up to a minute.

Care
  Destructive for device access. Every paired desktop app, browser, and phone
  stops working until paired again, and the Your Canvas account on this host
  is signed out. You must type "reset pairing" to confirm. With encryption on,
  you also enter your password or recovery phrase, and no device remembers the
  password afterwards. Interactive and runs in a terminal only.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Example
  yourcanvas reset-pairing

Exit codes
  0  Pairing reset
  3  Not running
  1  Cancelled, wrong password or phrase, or error
  2  Not in a terminal` },
  erase: { options: { ...HOME }, help: `Usage
  yourcanvas erase [--home <folder>]

Permanently delete all Your Canvas data on this host so you can start empty.
Use this if you lost both your encryption password and recovery phrase, or
want a clean slate. Only supervisor.json (your configuration) stays.

Care
  Destructive and cannot be undone. Everything Your Canvas keeps on this host
  is gone for good, including site sessions, assistant sign-ins, saved
  passwords, canvases, tasks, conversations, encryption keys, paired devices,
  and the log. Nobody can get it back. Stop your home first ("yourcanvas stop")
  and confirm by typing "erase everything". Then run "yourcanvas start" and
  "yourcanvas pairing-link". Interactive and runs in a terminal only.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Example
  yourcanvas stop && yourcanvas erase

Exit codes
  0  Erased
  1  Home is still running, cancelled, or error
  2  Not in a terminal, or configuration is missing or invalid` },
  "save-login": { options: { account: { type: "string" }, ...HOME }, help: `Usage
  yourcanvas save-login --account <id> [--home <folder>]

Prompt for a username and hidden password for a connected account so guided
fill can type them when you sign in again. The login stays on this host,
replaces any earlier saved login for that account, and is never shown again.

Care
  Interactive and runs in a terminal only. Your home must be running and
  unlocked. You can also save logins in the Your Canvas app.

Options
  --account <id>   Account id to save the login for (required)
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Example
  yourcanvas save-login --account gmail-work

Exit codes
  0  Login saved
  3  Not running
  1  Home is locked, or the home returned an error
  2  Missing --account, or not in a terminal` },
  ask: { options: { ...HOME }, help: `Usage
  yourcanvas ask [--home <folder>]

Internal command used by the desktop app. It sends one request, a JSON line
on standard input, to the running home and prints the home's answer as one
JSON line.

Options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show this help

Systems
  macOS and Linux. On Windows, it runs in your home's own Linux.

Example
  echo '{"command":"state"}' | yourcanvas ask

Exit codes
  0  The home answered. Its answer says whether the request worked
  3  Not running, or no answer
  2  The input is not one JSON line with a command` },
  run: { options: { "test-hooks": { type: "string" }, ...HOME }, help: `Usage
  yourcanvas run [--home <folder>] [--test-hooks <file>]

Run the Your Canvas supervisor in the foreground instead of through the
background service manager. This is what the background service runs, and is
also useful for development or troubleshooting. Press Ctrl-C to stop cleanly.

Care
  Do not run this while the background service is already running for the same
  home. Before starting engines, it finishes any interrupted rollback.

Options
  --home <folder>        Use another home folder instead of the default
  --test-hooks <file>    For the heavy tests, from a checkout only. A release
                         refuses it
  -h, --help             Show this help

Systems
  macOS and Linux.
  On Windows, it runs in your home's own Linux.

Example
  yourcanvas run --home ~/yc-dev

Exit codes
  0   Stopped cleanly
  75  A rollback switched to another release (tells the service to restart)
  1   Startup failed, or an interrupted rollback could not finish
  2   Configuration is missing or invalid` },
  switch: { options: { from: { type: "string" }, "fetch-only": { type: "boolean" }, ...HOME }, help: `Usage
  yourcanvas switch [--from <folder or url>] [--fetch-only] [--home <folder>]

Internal command called by "yourcanvas update" and the desktop app from
inside a newly downloaded release folder so that release takes over from the
running one. It prepares images, saves a data copy, switches the current
release, restarts the service, and checks both engines.

Care
  Not meant to be called directly. Running "yourcanvas switch" from your PATH
  runs the release that is already active and does nothing. Use
  "yourcanvas update" instead.

Options
  --from <folder or url>  Fetch missing images from this folder or HTTP(S) URL
  --fetch-only            Prepare the release's images without switching
  --home <folder>         Use another home folder instead of the default
  -h, --help              Show this help

Systems
  macOS and Linux release homes.
  On Windows, it runs in your home's own Linux.

Exit codes
  0  Already on this release, prepared (--fetch-only), or switched cleanly
  1  Locked, older than the running release, busy, or switch failed
  2  Not running from a release folder, or no configuration yet` },
};

export const OVERVIEW = `Your Canvas home runs your connections and assistant on this computer.

Usage
  yourcanvas <command> [options]

Everyday
  status           Show whether your home is running and check both engines
  logs             Show recent lines from the home log (-f to follow live)
  start            Start the background service
  stop             Stop the background service cleanly
  update           Check for a newer release and update this home
  restore          Go back to the previous release and its data copy
  pairing-link     Print a one-time link to pair your first device
  addresses        List or change the home addresses for your devices

Setting up
  setup            Set up a Linux server from a release package (Linux only)
  install          Write a first configuration and install the service
  uninstall        Remove the background service and keep your data
  prepare          Check and fetch or build what this home needs

Security
  encrypt          Turn sign-in encryption on or off, or check its status
  unlock           Unlock an encrypted home after a restart
  reset-pairing    Revoke all paired devices so you can pair again
  erase            Permanently delete all Your Canvas data on this host
  save-login       Save a site username and password on this host

Advanced
  run              Run in the foreground (normally run by the service)
  ask              Send one request to the running home (internal, for the app)
  switch           Switch to a downloaded release (internal, used by update)

Global options
  --home <folder>  Use another home folder instead of the default
  -h, --help       Show help for yourcanvas or a command

On Windows, your home runs in its own Linux. Folders you name are folders
in that Linux.

Run "yourcanvas help <command>" for details, options, and examples.`;

const LIST = OVERVIEW.slice(OVERVIEW.indexOf("\nEveryday\n") + 1, OVERVIEW.indexOf("\n\nGlobal options\n"));

export const NO_HOME_HELP = `Your Canvas home runs your connections and assistant on this computer.

There is no Your Canvas home on this computer yet. Set one up in the
Your Canvas app, or pair the app with a home on another computer.

Once a home is set up here, these commands manage it.

${LIST}

Detailed command help ("yourcanvas help <command>") works once a home is set up.`;

export const SUBCOMMANDS = ["on", "off", "status"];

export type Values = { home?: string; json?: boolean; follow?: boolean; check?: boolean; phrase?: boolean; account?: string; from?: string; via?: string; add?: string; remove?: boolean | string; port?: string; "engine-port"?: string; "fetch-only"?: boolean; version?: string; "test-hooks"?: string };
export type CommandLine =
  | { help: string }
  | { error: string }
  | { command: string; values: Values; positionals: string[]; args: string[] };

const toOptions = (command?: string) => command ? `Run "yourcanvas help ${command}" to see its options.` : 'Run "yourcanvas help" to see the available options.';
const forUsage = (command: string) => `Run "yourcanvas help ${command}" for usage.`;
export const unknownCommand = (name: string) => `Unknown command "${name}".\nRun "yourcanvas help" to see the available commands.`;
export const badValue = (command: string, why: string) => `${why}\n${forUsage(command)}`;
const isHelp = (arg: string) => arg === "-h" || arg === "--help";

function option(args: readonly string[], i: number, options: Record<string, Flag>, command?: string): { name: string; value: string | boolean; took: number } | { error: string } {
  const arg = args[i]!;
  const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
  const raw = eq > 0 ? arg.slice(0, eq) : arg;
  const name = raw.startsWith("--") ? raw.slice(2) : Object.keys(options).find((n) => options[n]!.short !== undefined && raw === `-${options[n]!.short}`);
  const spec = name !== undefined && Object.hasOwn(options, name) ? options[name] : undefined;
  if (!name || !spec || (spec.type === "boolean" && eq > 0)) {
    return { error: `Unknown option "${arg}"${command ? ` for "${command}"` : ""}.\n${toOptions(command)}` };
  }
  if (spec.type === "boolean") return { name, value: true, took: 1 };
  const value = eq > 0 ? arg.slice(eq + 1) : args[i + 1];
  if (value === undefined || value === "" || (eq < 0 && value.startsWith("-"))) return { error: `Option "${raw}" needs a value.\n${toOptions(command)}` };
  return { name, value, took: eq > 0 ? 1 : 2 };
}

export function parseCommandLine(argv: readonly string[]): CommandLine {
  let at = 0;
  const lead: string[] = [];
  while (at < argv.length && argv[at]!.startsWith("-")) {
    if (isHelp(argv[at]!)) return { help: OVERVIEW };
    const got = option(argv, at, HOME);
    if ("error" in got) return got;
    lead.push(...argv.slice(at, at + got.took));
    at += got.took;
  }
  const command = argv[at];
  if (command === undefined) return { help: OVERVIEW };
  const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command]! : undefined;
  if (!spec) return { error: unknownCommand(command) };
  const args = [...lead, ...argv.slice(at + 1)];
  if (args.some(isHelp)) return { help: spec.help };
  const values: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length;) {
    if (!args[i]!.startsWith("-") || args[i] === "-") {
      positionals.push(args[i++]!);
      continue;
    }
    const got = option(args, i, spec.options, command);
    if ("error" in got) return got;
    values[got.name] = got.value;
    i += got.took;
  }
  const extra = positionals[spec.operand ? 1 : 0];
  if (extra !== undefined) return { error: `Unexpected argument "${extra}" for "${command}".\n${forUsage(command)}` };
  if (command === "help") {
    const about = positionals[0];
    if (about === undefined) return { help: OVERVIEW };
    return Object.hasOwn(COMMANDS, about) ? { help: COMMANDS[about]!.help } : { error: unknownCommand(about) };
  }
  if (command === "encrypt") {
    const sub = positionals[0];
    if (sub === undefined) return { error: `"encrypt" needs a subcommand (on, off, or status).\nRun "yourcanvas help encrypt" for details.` };
    if (!SUBCOMMANDS.includes(sub)) return { error: `Unknown subcommand "${sub}" for "encrypt" (use on, off, or status).\nRun "yourcanvas help encrypt" for details.` };
  }
  if (command === "addresses" && values.add && values.remove) return { error: badValue(command, "Use --add or --remove, one at a time.") };
  if (command === "save-login" && values.account === undefined) return { error: `"save-login" requires --account <id>.\n${forUsage(command)}` };
  return { command, values: values as Values, positionals, args };
}
