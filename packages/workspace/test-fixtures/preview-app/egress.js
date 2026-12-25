// Run as part of the migration: fails if the application container can reach anything but its database.
import { lookup } from "node:dns/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";

const connects = (host, port) => new Promise((resolve) => {
  const socket = net.connect({ host, port, timeout: 2000 });
  const done = (value) => { socket.destroy(); resolve(value); };
  socket.on("connect", () => done(true)).on("error", () => done(false)).on("timeout", () => done(false));
});

if (!(await connects("jev-preview-db", 5432))) throw new Error("the database must be reachable");
const own = Object.values(networkInterfaces()).flat().filter((entry) => entry.family === "IPv4" && !entry.internal);
const gateways = own.map((entry) => entry.address.replace(/\d+$/, "1")).filter((ip) => !own.some((entry) => entry.address === ip));
// The test listens on 39999 in the network namespace of the Docker host.
const targets = [["1.1.1.1", 443], ["host.docker.internal", 39999], ["172.17.0.1", 39999], ...gateways.map((ip) => [ip, 39999])];
for (const [host, port] of targets) {
  if (await connects(host, port)) throw new Error(`reached ${host}:${port}`);
}
if (await lookup("example.com").then(() => true, () => false)) throw new Error("resolved an outside name");
console.log("egress: closed", gateways.join(" "));
