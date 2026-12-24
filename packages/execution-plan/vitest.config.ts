import { defineConfig } from "vitest/config";

// As in work-orders: the database test TRUNCATEs shared tables in afterAll.
export default defineConfig({
  test: { fileParallelism: false }
});
