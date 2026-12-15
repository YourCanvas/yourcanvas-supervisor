import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { makeSocketFolder, socketFolder, supervisorSocket } from "@yourcanvas/protocol/socket-folder";

interface HomePaths {
  configuration: string;
  log: string;
  socket: string;
  certificate: string;
  certificateKey: string;
  hostKey: string;
  devices: string;
  logins: string;
  assistantEngineOutput: string;
  assistantEngineHome: string;
  connect: string;
  connectKey: string;
  connectCertificate: string;
  connectCertificateKey: string;
}

export const homePaths = (home: string): HomePaths => ({
  configuration: path.join(home, "supervisor.json"),
  log: path.join(home, "supervisor.log"),
  socket: supervisorSocket(home),
  certificate: path.join(home, "certificate.pem"),
  certificateKey: path.join(home, "certificate-key.pem"),
  hostKey: path.join(home, "host-key.json"),
  devices: path.join(home, "devices.json"),
  logins: path.join(socketFolder("supervisor", home), "logins.sock"),
  assistantEngineOutput: path.join(home, "assistant-engine.out"),
  assistantEngineHome: path.join(home, "assistant-engine"),
  connect: path.join(home, "connect.json"),
  connectKey: path.join(home, "connect-key.json"),
  connectCertificate: path.join(home, "connect-certificate.pem"),
  connectCertificateKey: path.join(home, "connect-certificate-key.pem"),
});

export function defaultHome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") return path.join(homedir(), "Library", "Application Support", "yourcanvas-supervisor");
  return path.join(env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "yourcanvas-supervisor");
}

export function prepareHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
}

export function prepareSocketFolder(folder: string): string {
  const sockets = socketFolder("supervisor", folder);
  if (!makeSocketFolder(sockets)) {
    throw new Error(`The folder for the sockets, ${sockets}, is not this user's own and closed to others: remove it, then start again.`);
  }
  return sockets;
}

export const removeSocketFolder = (folder: string): void => rmSync(socketFolder("supervisor", folder), { recursive: true, force: true });
