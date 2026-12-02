'use strict';

const fs = require('node:fs/promises');
const crypto = require('node:crypto');

function parseState(bytes, account) {
  const record = JSON.parse(bytes);
  if (record?.account !== account) throw new Error('Session owner mismatch');
  const state = record.state;
  if (!Array.isArray(state?.cookies) || !Array.isArray(state.origins)) throw new Error('Invalid session file');
  return state;
}

function createSessionStore({ file, username, bucket, encryptionKey, projectUrl, serviceKey }, request = fetch) {
  const normalizedUsername = username?.trim().toLowerCase();
  const account = normalizedUsername && crypto.createHash('sha256').update(normalizedUsername).digest('hex');
  let remote;
  let lastUpload;
  if (bucket || encryptionKey) {
    const key = Buffer.from(encryptionKey || '', 'base64');
    if (account && /^[a-z0-9][a-z0-9-]*$/.test(bucket || '') && key.length === 32 &&
        projectUrl?.startsWith('https://') && serviceKey) {
      const base = projectUrl.replace(/\/$/, '') + '/storage/v1';
      const headers = { apikey: serviceKey };
      if (!serviceKey.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + serviceKey;
      remote = { key, headers, bucketUrl: base + '/bucket/' + bucket, objectUrl: base + '/object/' + bucket + '/' + account + '.bin' };
    } else {
      console.warn('[Session] Durable storage configuration is incomplete. Using local session storage.');
    }
  }

  function storageRequest(url, options = {}) {
    return request(url, {
      ...options,
      headers: { ...remote.headers, ...options.headers },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
  }

  return {
    async load() {
      if (!account) return;
      try { return parseState(await fs.readFile(file), account); }
      catch (err) {
        if (err.code !== 'ENOENT') console.warn('[Session] Local session unreadable. Checking for a backup.');
      }
      if (!remote) return;
      try {
        const res = await storageRequest(remote.objectUrl);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const bytes = Buffer.from(await res.arrayBuffer());
        const decipher = crypto.createDecipheriv('aes-256-gcm', remote.key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(account));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return parseState(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]), account);
      } catch {
        console.warn('[Session] No readable durable session. Epos may require a fresh login.');
      }
    },

    async save(state) {
      if (!account) return;
      const json = JSON.stringify({ account, state });
      const temp = file + '.tmp';
      try {
        await fs.writeFile(temp, json, { mode: 0o600 });
        await fs.rename(temp, file);
      } catch {
        console.warn('[Session] Could not save local session.');
      }
      if (!remote) return;
      const digest = crypto.createHash('sha256').update(json).digest('hex');
      if (digest === lastUpload) return;
      try {
        const bucketInfo = await storageRequest(remote.bucketUrl);
        if (!bucketInfo.ok || (await bucketInfo.json()).public !== false) throw new Error('Private bucket required');
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', remote.key, iv);
        cipher.setAAD(Buffer.from(account));
        const ciphertext = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
        const res = await storageRequest(remote.objectUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'x-upsert': 'true', 'cache-control': 'no-store' },
          body: Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        lastUpload = digest;
      } catch {
        console.warn('[Session] Could not back up the session. Check the private bucket and worker configuration.');
      }
    }
  };
}

module.exports = { createSessionStore };
