import { config } from "./config.js";
import { errorLogFields, hasLogSink, logError } from "./logging.js";

/** Keep the panel alive after an unhandled rejection: running servers depend on it. */
process.on("unhandledRejection", (reason) => {
  if (hasLogSink()) {
    logError({ ...errorLogFields(reason), category: "unhandled_rejection" }, "Unhandled promise rejection");
  } else {
    console.error("Unhandled promise rejection", reason);
  }
});

if (config.runtimeMode === "node") {
  const { startNodeAgent } = await import("./nodes/nodeAgent.js");
  await startNodeAgent();
} else {
  const { startServer } = await import("./app.js");
  await startServer();
}
