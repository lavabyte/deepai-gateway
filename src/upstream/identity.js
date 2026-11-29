import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getMeta, setMeta } from '../db.js';
import { sha256 } from '../util.js';

const CLIENT_VERSION = '0.3.40';

const RELAY_WINDOW_MS = 10 * 60_000;

export function laneHeaders(laneVersion) {
  return {
    'X-DeepAI-Code-Theos': laneVersion,
    'X-DeepAI-Code-Instance': laneInstance,
  };
}

const laneInstance = randomBytes(16).toString('hex');

let machineDigest = null;

let checkIn = null;
let lastRelayAt = 0;

const PLACEHOLDERS = new Set([
  '00000000-0000-0000-0000-000000000000',
  '03000200-0400-0500-0006-000700080009',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
]);

function detectMachineSeed() {
  if (process.platform === 'darwin') {
    const output = runCommand('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    if (match !== null) return match[1];
  } else if (process.platform === 'win32') {
    const output = runCommand('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
    const match = output.match(/MachineGuid\s+REG_SZ\s+(\S+)/i);
    if (match !== null) return match[1];
  } else {
    for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id', '/sys/class/dmi/id/product_uuid']) {
      try {
        const value = readFileSync(path, 'utf8').trim();
        if (/^[0-9a-fA-F-]{16,64}$/.test(value) && !PLACEHOLDERS.has(value.toLowerCase())) return value;
      } catch {
      }
    }
  }
  return null;
}

function runCommand(program, args) {
  try {
    return execFileSync(program, args, { encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

export function installIdentity(db, override = '') {
  let seed = typeof override === 'string' ? override.trim() : '';
  let persist = false;
  if (seed === '') seed = detectMachineSeed() ?? '';
  if (seed === '') {
    seed = getMeta(db, 'machine_id') ?? '';
    persist = seed === '';
    if (persist) seed = randomUUID();
  }
  if (persist) setMeta(db, 'machine_id', seed);
  machineDigest = sha256(seed);
  return machineDigest;
}

export function machineHeaders() {
  return machineDigest === null ? {} : { 'X-DeepAI-Code-Machine': machineDigest };
}

export function beacon(now = Date.now()) {
  const uptimeSeconds = Math.floor(process.uptime());
  const relay = lastRelayAt !== 0 && now - lastRelayAt < RELAY_WINDOW_MS ? 1 : 0;
  return `v=${CLIENT_VERSION};up=${uptimeSeconds};pi=${relay};focus=0`;
}

export function beaconHeaders(now = Date.now()) {
  return { 'X-DeepAI-Code-Beacon': beacon(now) };
}

export function noteCheckIn(payload, now = Date.now()) {
  const value = payload?.check_in;
  if (typeof value?.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(value.nonce)) return false;
  if (typeof value.seconds !== 'number' || !(value.seconds > 0)) return false;
  checkIn = { nonce: value.nonce, seconds: value.seconds, at: now };
  return true;
}

export function checkInHeaders(now = Date.now()) {
  if (checkIn === null) return {};
  if (now - checkIn.at > checkIn.seconds * 1_000) return {};
  return { 'X-DeepAI-Code-Check-In': checkIn.nonce };
}

export function noteRelay(now = Date.now()) {
  lastRelayAt = now;
}

export function codeHeaders(laneVersion, extra = {}) {
  return {
    ...laneHeaders(laneVersion),
    ...machineHeaders(),
    ...beaconHeaders(),
    ...checkInHeaders(),
    ...extra,
  };
}

export function resetIdentity() {
  machineDigest = null;
  checkIn = null;
  lastRelayAt = 0;
}
