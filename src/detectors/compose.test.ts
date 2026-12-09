import { describe, expect, it } from "vitest";
import { isNonHttpImage, NON_HTTP_SERVICES } from "./compose.js";

describe("NON_HTTP_SERVICES", () => {
  it("exports a single list with reasons and covers a port and an image on the same service", () => {
    const postgres = NON_HTTP_SERVICES.find((s) => s.port === 5432);
    expect(postgres).toBeDefined();
    expect(postgres?.images).toContain("postgres");
    expect(postgres?.reason).toBeTruthy();

    expect(isNonHttpImage("postgres:16-alpine")).toBe(true);
    expect(isNonHttpImage("ghcr.io/org/redis:7")).toBe(true);
    expect(isNonHttpImage("mailpit:latest")).toBe(false);
    expect(isNonHttpImage("nginx:alpine")).toBe(false);
  });
});
