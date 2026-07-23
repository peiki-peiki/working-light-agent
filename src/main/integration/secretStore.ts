export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export class SecretStore {
  constructor(private readonly safeStorage: SafeStorageAdapter) {}

  isEncryptionAvailable(): boolean {
    return this.safeStorage.isEncryptionAvailable();
  }

  encryptString(plainText: string): string {
    this.assertAvailable();
    return this.safeStorage.encryptString(plainText).toString("base64");
  }

  decryptString(encrypted: string): string {
    this.assertAvailable();
    return this.safeStorage.decryptString(Buffer.from(encrypted, "base64"));
  }

  private assertAvailable(): void {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error("安全存储不可用，无法处理飞书凭证");
    }
  }
}
