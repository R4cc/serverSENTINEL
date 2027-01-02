import { dockerBufferRequest, dockerRequest } from "./dockerClient.js";
import { logInfo } from "../logging.js";

const imagePullTimeoutMs = 10 * 60 * 1000;

function splitImage(image: string) {
  // Digest references keep the whole digest; do not split on the last colon.
  const digestIndex = image.lastIndexOf("@");
  if (digestIndex > 0) {
    return { fromImage: image.slice(0, digestIndex), tag: image.slice(digestIndex + 1) };
  }
  const slashIndex = image.lastIndexOf("/");
  const colonIndex = image.lastIndexOf(":");
  if (colonIndex > slashIndex) {
    return { fromImage: image.slice(0, colonIndex), tag: image.slice(colonIndex + 1) };
  }
  return { fromImage: image, tag: "latest" };
}

/** Docker answers 200 first; pull errors arrive inside the stream. */
function assertDockerPullSucceeded(image: string, body: Buffer) {
  for (const line of body.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed: { error?: string; errorDetail?: { message?: string } };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    const message = parsed.errorDetail?.message ?? parsed.error;
    if (message) throw new Error(`Could not pull Docker image ${image}: ${message}`);
  }
}

const pendingPulls = new Map<string, Promise<void>>();

export async function ensureDockerImage(image: string) {
  try {
    await dockerRequest("GET", `/images/${encodeURIComponent(image)}/json`, 200);
    return;
  } catch (error) {
    if (!/No such image|Docker API returned 404/i.test((error as Error).message)) throw error;
  }
  let pull = pendingPulls.get(image);
  if (!pull) {
    logInfo({ image }, "Pulling Minecraft runtime image");
    pull = pullDockerImage(image).finally(() => pendingPulls.delete(image));
    pendingPulls.set(image, pull);
  }
  await pull;
}

export async function pullDockerImage(image: string) {
  const { fromImage, tag } = splitImage(image);
  const body = await dockerBufferRequest(
    "POST",
    `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}`,
    200,
    imagePullTimeoutMs
  );
  assertDockerPullSucceeded(image, body);
}
