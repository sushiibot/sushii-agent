import { rmSync } from "node:fs";
rmSync(process.env.HISTORY_PATH!, { force: true });

rmSync(process.env.HISTORY_PATH! + ".results", { force: true });
