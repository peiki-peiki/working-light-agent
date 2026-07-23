import { describe, expect, it, vi } from "vitest";
import { SecretStore } from "../src/main/integration/secretStore";

describe("SecretStore", () => {
  it("stores encrypted bytes as base64 and decrypts them", () => {
    const safeStorage = {
      isEncryptionAvailable: vi.fn(() => true),
      encryptString: vi.fn((value: string) => Buffer.from(`encrypted:${value}`, "utf8")),
      decryptString: vi.fn((value: Buffer) => value.toString("utf8").replace("encrypted:", ""))
    };
    const store = new SecretStore(safeStorage);

    const encrypted = store.encryptString("top-secret");

    expect(encrypted).toBe(Buffer.from("encrypted:top-secret").toString("base64"));
    expect(store.decryptString(encrypted)).toBe("top-secret");
    expect(safeStorage.encryptString).toHaveBeenCalledWith("top-secret");
    expect(safeStorage.decryptString).toHaveBeenCalledWith(Buffer.from(encrypted, "base64"));
  });

  it("refuses encryption and decryption when safe storage is unavailable", () => {
    const safeStorage = {
      isEncryptionAvailable: vi.fn(() => false),
      encryptString: vi.fn(),
      decryptString: vi.fn()
    };
    const store = new SecretStore(safeStorage);

    expect(() => store.encryptString("never-plaintext")).toThrow("安全存储不可用");
    expect(() => store.decryptString("bm90LXJlYWxseS1lbmNyeXB0ZWQ="))
      .toThrow("安全存储不可用");
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
  });
});
