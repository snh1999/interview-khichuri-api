import { describe, expect, it, vi } from "vitest";

import type { IDatabaseService } from "@/src/database/database.service";

import { LookupsService } from "../lookups.service";

const db = {
  findAllByColumn: vi.fn(),
  createMany: vi.fn(),
};

const service = new LookupsService(db as unknown as IDatabaseService);

describe("LookupsService.resolveOrCreateName", () => {
  it("returns the row another drain inserted instead of failing", async () => {
    db.findAllByColumn
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 7, name: "engineer" }]);
    db.createMany.mockResolvedValue([]);

    await expect(
      service.resolveOrCreateName("roles", "Engineer"),
    ).resolves.toBe(7);
    expect(db.createMany).toHaveBeenCalledWith(
      "roles",
      [{ name: "engineer" }],
      undefined,
      true,
    );
  });
});
