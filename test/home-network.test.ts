import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import { test } from "node:test";
import { frontDoorNames, homeNetworkNames, type HostNetwork } from "../src/home-network.ts";
import { homeServerConfiguration } from "../src/setup.ts";
import { door } from "./support/door.ts";
import { reached } from "./support/stand-in-machine.ts";

const v4 = (address: string, internal = false) => ({ address, family: "IPv4", internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: `${address}/24` }) as NetworkInterfaceInfo;
const v6 = (address: string) => ({ address, family: "IPv6", internal: false, netmask: "ffff:ffff:ffff:ffff::", mac: "00:00:00:00:00:00", cidr: `${address}/64`, scopeid: 0 }) as NetworkInterfaceInfo;

const mac: HostNetwork = {
  interfaces: { lo0: [v4("127.0.0.1", true)], en0: [v6("fe80::1"), v4("10.0.0.32")], utun3: [v4("100.64.0.7")], bridge100: [v4("192.168.64.1")] },
  defaultRoute: ["en0"],
  localName: "MacBook-Pro",
};

test("the names on the home network: the default route's IPv4 address(es) first, then the .local name", () => {
  assert.deepEqual(homeNetworkNames(mac), ["10.0.0.32", "macbook-pro.local"]);
  assert.deepEqual(homeNetworkNames({ interfaces: { eth0: [v4("192.168.1.20")], wlan0: [v4("192.168.1.21")] }, defaultRoute: ["eth0", "wlan0"], localName: "pi4.lan" }), ["192.168.1.20", "192.168.1.21"]);
  assert.deepEqual(homeNetworkNames({ ...mac, defaultRoute: [] }), ["macbook-pro.local"]);
  assert.deepEqual(homeNetworkNames({ ...mac, defaultRoute: [], localName: undefined }), []);
  assert.deepEqual(homeNetworkNames({ ...mac, defaultRoute: ["utun3"] }), ["10.0.0.32", "macbook-pro.local"]);
  assert.deepEqual(homeNetworkNames({ ...mac, defaultRoute: ["utun3", "en0"] }), ["10.0.0.32", "macbook-pro.local"]);
});

test("the LAN address stays available on a bridge, bond or VLAN when a VPN becomes the default route", () => {
  for (const lan of ["br0", "bond0", "eth0.100", "enp3s0.100", "wlan0"]) {
    const network = {
      interfaces: { [lan]: [v4("192.168.1.20")], wt0: [v4("100.70.0.2")], tailscale0: [v4("100.96.0.7")], docker0: [v4("172.17.0.1")] },
      defaultRoute: ["wt0", "tailscale0"], localName: "home",
    };
    assert.deepEqual(homeNetworkNames(network), ["192.168.1.20", "home.local"], lan);
  }
});

test("configured names win, and a front door on loopback only has none worked out", () => {
  const read = () => { throw new Error("the host's network is not read"); };
  assert.deepEqual(frontDoorNames({ network: true, names: ["home.example"] }, read), ["home.example"]);
  assert.deepEqual(frontDoorNames({ network: false, names: [] }, read), []);
  assert.deepEqual(frontDoorNames({ network: true, names: [] }, () => mac), ["10.0.0.32", "macbook-pro.local"]);
});

test("on the home network without names, the pairing link names this host's IP, and the host check answers its .local name", async (t) => {
  let reads = 0;
  const { supervisor, request, port, log } = await door(t, { frontDoor: { network: true }, hostNetwork: () => (reads++, mac), names: { now: () => 0 } });
  assert.equal(reads, 1, "worked out once, at the start");
  const link = new URL(await supervisor.pairingLink());
  assert.equal(link.origin, `https://10.0.0.32:${port}`);
  assert.equal((await supervisor.state()).frontDoor.address, `https://10.0.0.32:${port}`);
  for (const host of [`10.0.0.32:${port}`, `macbook-pro.local:${port}`, `MacBook-Pro.local:${port}`, `127.0.0.1:${port}`]) {
    assert.equal((await request("/supervisor/health", { host })).status, 200, host);
  }
  assert.equal((await request("/supervisor/health", { host: `pi4.local:${port}` })).status, 421);
  assert.match(log(), new RegExp(`The front door listens on the home network and loopback, port ${port}, reached as 10\\.0\\.0\\.32 and macbook-pro\\.local\\.`));
});

test("the names follow the network: a request at a new address has them worked out again, at most once per pause; the address and the engine follow", async (t) => {
  let network = mac;
  let reads = 0;
  let now = 0;
  const { supervisor, request, signed, device, port, log, machine, dir } = await door(t, { frontDoor: { network: true }, hostNetwork: () => (reads++, network), names: { everyMs: 200, now: () => now } });
  const phone = await device("phone");
  now += 200;
  network = { ...mac, interfaces: { ...mac.interfaces, en0: [v4("192.168.1.40")] } };
  const before = reads;
  assert.equal((await request("/supervisor/health", { host: `10.0.0.32:${port}` })).status, 200, "a known Host reads nothing");
  assert.equal(reads, before);
  const moved = `192.168.1.40:${port}`;
  assert.equal((await request("/supervisor/health", { host: moved })).status, 200);
  assert.equal(reads, before + 1);
  assert.match(log(), /The network changed: the front door is now reached as 192\.168\.1\.40 and macbook-pro\.local\.\n/);
  const answer = await signed(phone, "GET", "/actions/a", "", moved);
  assert.equal(answer.status, 200);
  assert.equal(reached(dir).at(-1)!.headers.host, `localhost:${port}`);
  assert.equal(machine.starts.length, 1, "the engine was not started again");
  assert.equal((await supervisor.state()).frontDoor.address, `https://192.168.1.40:${port}`);
  for (let i = 0; i < 5; i++) assert.equal((await request("/supervisor/health", { host: `10.0.0.32:${port}` })).status, 421);
  assert.equal(reads, before + 1);
  network = { ...mac, interfaces: { ...mac.interfaces, en0: [v4("192.168.7.7")] } };
  now += 199;
  assert.equal((await signed(phone, "GET", "/supervisor/state")).json.frontDoor.address, `https://192.168.1.40:${port}`);
  now += 1;
  assert.equal((await signed(phone, "GET", "/supervisor/state")).json.frontDoor.address, `https://192.168.7.7:${port}`);
  assert.equal(reads, before + 2);
});

test("a Pi as setup configures it answers at a new address from the router: setup names no names, so they follow the network", async (t) => {
  const pi = (address: string): HostNetwork => ({ interfaces: { lo: [v4("127.0.0.1", true)], eth0: [v4(address)] }, defaultRoute: ["eth0"], localName: "pi4" });
  let network = pi("192.168.1.20");
  const { json } = homeServerConfiguration({ frontDoor: { port: 7443, network: false, names: [], client: null } }, { client: "/home/anna/yourcanvas-server/client" });
  const { supervisor, request, port } = await door(t, { frontDoor: { network: json.frontDoor.network, names: json.frontDoor.names }, hostNetwork: () => network, names: { everyMs: 0 } });
  assert.equal((await request("/supervisor/health", { host: `192.168.1.20:${port}` })).status, 200);
  network = pi("192.168.1.57");
  assert.equal((await request("/supervisor/health", { host: `192.168.1.57:${port}` })).status, 200);
  assert.equal((await request("/supervisor/health", { host: `pi4.local:${port}` })).status, 200);
  assert.equal((await supervisor.state()).frontDoor.address, `https://192.168.1.57:${port}`);
});

test("a configured name wins on the home network too: the link names it, and the host's network is not read", async (t) => {
  const { supervisor, port } = await door(t, { frontDoor: { network: true, names: ["home.example"] }, hostNetwork: () => { throw new Error("the host's network is not read"); } });
  assert.equal(new URL(await supervisor.pairingLink()).origin, `https://home.example:${port}`);
});
