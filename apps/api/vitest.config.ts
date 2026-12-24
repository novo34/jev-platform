import { defineConfig } from "vitest/config";

// The test files share one database and the cache tests TRUNCATE
// task_state_history, which other files read. Files run one after another.
export default defineConfig({
  test: { fileParallelism: false }
});
