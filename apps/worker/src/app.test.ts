import { describe, expect, it } from "vitest";
import { assertOneRunner, buildWorkerHealthServer } from "./app.js";

describe("Worker health", () => {
  it("returns an ok health response", async () => {
    const app = buildWorkerHealthServer();
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      service: "worker",
      status: "ok"
    });

    await app.close();
  });
});

describe("one runner per process", () => {
  it("refuses to start with two queues and accepts one or none", () => {
    const flags = ["JEV_DEVELOPER_RUNNER", "JEV_VERIFIER_RUNNER", "JEV_STAGING_DEPLOYER"];
    for (const [i, first] of flags.entries()) {
      expect(() => assertOneRunner({ [first]: "1" })).not.toThrow();
      for (const second of flags.slice(i + 1)) {
        expect(() => assertOneRunner({ [first]: "1", [second]: "1" })).toThrow(`${first} and ${second}`);
      }
    }
    expect(() => assertOneRunner({})).not.toThrow();
  });
});
