import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { AccountFingerprintProfile, ProxyBindingMode, ProxyProtocol } from '../../shared/types';

export interface BackupAccountEntry {
  name: string;
  groupName: string;
  notes: string;
  colorTag: string;
  proxyMode: ProxyBindingMode;
  boundNodeName: string | null;
  manualProxyName: string | null;
  downloadDir?: string | null;
  fingerprint?: AccountFingerprintProfile;
}

export interface BackupNodeSourceEntry {
  kind: 'yaml' | 'subscription';
  name: string;
  subscriptionUrl: string | null;
  rawYaml: string;
}

export interface BackupManualProxyEntry {
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
}

export interface BackupPayload {
  exportedAt: string;
  accounts: BackupAccountEntry[];
  nodeSource: BackupNodeSourceEntry | null;
  nodeSources?: BackupNodeSourceEntry[];
  manualProxies: BackupManualProxyEntry[];
}

export interface PlainExportPayload {
  format: 'muse-plain-config';
  version: 1;
  exportedAt: string;
  accounts: BackupAccountEntry[];
  nodeSourceMeta: { kind: 'yaml' | 'subscription'; name: string } | null;
  nodeSourcesMeta?: Array<{ kind: 'yaml' | 'subscription'; name: string }>;
  manualProxies: Array<{
    name: string;
    protocol: ProxyProtocol;
    host: string;
    port: number;
    username: string | null;
  }>;
}

interface EncryptedBackupEnvelope {
  format: 'musebackup';
  version: 1;
  kdf: 'scrypt';
  cipher: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export class InvalidPassphraseError extends Error {
  constructor(message = '备份口令错误或备份文件已损坏') {
    super(message);
    this.name = 'InvalidPassphraseError';
  }
}

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

export function encryptBackupPayload(payload: BackupPayload, passphrase: string): string {
  if (!passphrase || passphrase.trim().length === 0) {
    throw new Error('加密导出必须设置非空口令');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);

  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const envelope: EncryptedBackupEnvelope = {
    format: 'musebackup',
    version: 1,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
  return JSON.stringify(envelope, null, 2);
}

export function decryptBackupPayload(rawText: string, passphrase: string): BackupPayload {
  let envelope: Partial<EncryptedBackupEnvelope>;
  try {
    envelope = JSON.parse(rawText) as Partial<EncryptedBackupEnvelope>;
  } catch {
    throw new InvalidPassphraseError('无效的备份文件格式');
  }

  if (
    envelope.format !== 'musebackup' ||
    envelope.version !== 1 ||
    envelope.kdf !== 'scrypt' ||
    envelope.cipher !== 'aes-256-gcm' ||
    !envelope.salt ||
    !envelope.iv ||
    !envelope.tag ||
    !envelope.ciphertext
  ) {
    throw new InvalidPassphraseError('不支持的加密备份版本或结构');
  }

  try {
    const salt = Buffer.from(envelope.salt, 'base64');
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    const key = scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted) as BackupPayload;
  } catch {
    throw new InvalidPassphraseError();
  }
}

export function sanitizeExportJson(payload: BackupPayload): PlainExportPayload {
  const allSources =
    payload.nodeSources && payload.nodeSources.length > 0
      ? payload.nodeSources
      : payload.nodeSource
        ? [payload.nodeSource]
        : [];
  return {
    format: 'muse-plain-config',
    version: 1,
    exportedAt: payload.exportedAt,
    accounts: payload.accounts.map((a) => ({ ...a })),
    nodeSourceMeta: allSources[0]
      ? { kind: allSources[0].kind, name: allSources[0].name }
      : null,
    nodeSourcesMeta: allSources.map((s) => ({ kind: s.kind, name: s.name })),
    manualProxies: payload.manualProxies.map((p) => ({
      name: p.name,
      protocol: p.protocol,
      host: p.host,
      port: p.port,
      username: p.username,
    })),
  };
}
