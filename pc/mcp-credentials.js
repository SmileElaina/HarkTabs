'use strict';

// Keep the reconnect token encrypted with the same Windows account as HarkTabs.
class McpCredentials {
  constructor({ read, write, safeStorage }) {
    Object.assign(this, { write, safeStorage });
    this.entries = read('mcp-secrets.json', {});
  }
  has(id) { return !!this.entries[id]; }
  remember(id, token) {
    if (!this.safeStorage.isEncryptionAvailable()) throw Error('Windows 暂时无法保存连接密钥，请稍后再试');
    this.entries[id] = this.safeStorage.encryptString(token).toString('base64');
    this.write('mcp-secrets.json', this.entries);
  }
  get(id) {
    if (!this.entries[id]) return null;
    return this.safeStorage.decryptString(Buffer.from(this.entries[id], 'base64'));
  }
  forget(id) {
    if (!this.has(id)) return;
    delete this.entries[id]; this.write('mcp-secrets.json', this.entries);
  }
}

module.exports = { McpCredentials };
