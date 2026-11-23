import type { FastifyInstance } from "fastify";
import { exec } from "../db/mysql";

export async function systemRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Demo/utility helper: clear manual overrides so automations resume
   * immediately (e.g. after a demo where devices were toggled manually).
   */
  app.delete("/system/overrides", async () => {
    const result = await exec("DELETE FROM device_overrides");
    return { cleared: result.affectedRows };
  });
}
