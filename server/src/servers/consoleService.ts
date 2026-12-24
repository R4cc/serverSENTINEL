import { runtimeForServer } from "../appServices.js";
import { ConsoleHub } from "./consoleHub.js";

export type { ConsoleCursor } from "./consoleHub.js";

export const consoleHub = new ConsoleHub((server, upstream) => runtimeForServer(server).streamConsole(server, upstream));
