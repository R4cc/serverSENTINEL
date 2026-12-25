import { lazyPage } from "../../app/lazyPage";

export const modsPageChunk = lazyPage(() => import("../../pages/ModsPage"), (module) => module.ModsPage);
