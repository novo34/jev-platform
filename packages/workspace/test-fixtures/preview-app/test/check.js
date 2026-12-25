import assert from "node:assert";
import { test } from "node:test";
import { createServer } from "../src/app.js";

test("the server can be built", () => assert.ok(createServer({ db: {}, env: {} })));
