/**
 * Digital Vault 加密核心（独立模块，未来浏览器扩展/移动端可直接复用）
 *
 * 零知识架构：
 *   Master Password ─Argon2id(salt₁)→ KEK₁ ─AES-GCM wrap→ VEK(256bit)
 *   条目数据：VEK + AES-256-GCM（每次全新 12-byte nonce）
 *
 * 不发明密码学：Argon2id 用 @noble/hashes（审计维护），AEAD 用原生 Web Crypto。
 * VEK 以不可导出 CryptoKey 只存内存；本模块任何函数都不会 console 输出密钥/明文。
 */
import { createWorkerTask } from '../../shared/workerTask.js'

const kdfTasks = createWorkerTask(() => {
  if (kdfTasks.activeCount) throw new Error('已有密钥派生任务，请等待完成')
  return new Worker(new URL('./kdf.worker.js', import.meta.url), { type: 'module' })
})
export const cancelVaultCrypto = () => kdfTasks.dispose()

const te = new TextEncoder()
const td = new TextDecoder()
const INTAKE_PREFIX = te.encode('DouBlogVaultRSA1')
const INTAKE_WRAPPED_KEY_BYTES = 256
const intakeKeys = new WeakMap()

// ─── base64 工具 ────────────────────────────────────────
export function toB64(bytes) {
  let s = ''
  const arr = new Uint8Array(bytes)
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i])
  return btoa(s)
}
export function fromB64(b64) {
  const s = atob(b64)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}
function rand(n) { return crypto.getRandomValues(new Uint8Array(n)) }

// ─── KDF ────────────────────────────────────────────────
// 默认参数（初始化时使用；解锁时以服务端存储的账号参数为准）
export const DEFAULT_KDF = { t: 2, m: 32768, p: 1 }

/** Argon2id 派生 KEK，导入为 AES-GCM CryptoKey（不可导出） */
async function deriveKEK(password, salt, params) {
  if (typeof Worker !== 'undefined') return kdfTasks.run('derive', { password, salt, params }, { timeoutMs: 120000 })
  // Node-only test/CLI fallback. Browser KDF always uses a disposable Worker.
  const { argon2id } = await import('@noble/hashes/argon2.js')
  const dk = argon2id(te.encode(password), salt, { t: params.t, m: params.m, p: params.p, dkLen: 32 })
  try { return await crypto.subtle.importKey('raw', dk, 'AES-GCM', false, ['encrypt', 'decrypt']) }
  finally { dk.fill(0) }
}

// ─── AEAD ───────────────────────────────────────────────
/** AES-256-GCM 加密 Uint8Array → { n, ct }（base64） */
async function aeadEncrypt(key, plaintextBytes) {
  const nonce = rand(12)
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintextBytes)
  return { n: toB64(nonce), ct: toB64(ct) }
}

/** AES-256-GCM 解密 { n, ct } → Uint8Array（失败抛错 = 密码错误或数据损坏） */
async function aeadDecrypt(key, box, ciphertext = fromB64(box.ct)) {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(box.n) }, key, ciphertext)
  return new Uint8Array(pt)
}

export async function createVaultIntakeKey(vek) {
  const pair = await crypto.subtle.generateKey({
    name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['encrypt', 'decrypt'])
  const privateBytes = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  try {
    return {
      public_key: toB64(await crypto.subtle.exportKey('spki', pair.publicKey)),
      wrapped_private_key: await aeadEncrypt(vek, privateBytes),
    }
  } finally { privateBytes.fill(0) }
}

export function rememberVaultIntakeKey(vek, material) {
  if (!material) {
    intakeKeys.delete(vek)
  } else if (intakeKeys.get(vek)?.box.n !== material.wrapped_private_key.n) {
    intakeKeys.set(vek, { box: material.wrapped_private_key, imported: null })
  }
}

async function importIntakePrivateKey(vek, box) {
  const bytes = await aeadDecrypt(vek, box)
  try {
    return await crypto.subtle.importKey('pkcs8', bytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'])
  } finally { bytes.fill(0) }
}

/** Build a single-password vault fixture using the same format as the backend. */
export async function createVaultMaterial(masterPassword) {
  const vekBytes = rand(32)
  try {
    const salt = rand(16)
    const params = { ...DEFAULT_KDF }
    const kek = await deriveKEK(masterPassword, salt, params)
    return { account: {
      kdf_algo: 'argon2id',
      kdf_params: params,
      kdf_salt: toB64(salt),
      wrapped_vault_key: await aeadEncrypt(kek, vekBytes),
    } }
  } finally { vekBytes.fill(0) }
}

/** Unwrap the VEK as a non-exportable key using the fixed password. */
export async function unlockVault(account, password) {
  const kek = await deriveKEK(password, fromB64(account.kdf_salt), account.kdf_params)
  const vekBytes = await aeadDecrypt(kek, account.wrapped_vault_key)
  try {
    const key = await crypto.subtle.importKey('raw', vekBytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
    rememberVaultIntakeKey(key, account.intake_key)
    return key
  } finally { vekBytes.fill(0) }
}
// ─── 条目加解密 ─────────────────────────────────────────
/** 加密任意可 JSON 化对象 → blob {n, ct} */
export async function encryptBlob(vek, obj) {
  return aeadEncrypt(vek, te.encode(JSON.stringify(obj)))
}

/** 解密 blob → 对象 */
export async function decryptBlob(vek, blob) {
  const bytes = fromB64(blob.ct)
  if (!INTAKE_PREFIX.every((byte, index) => bytes[index] === byte)) {
    return JSON.parse(td.decode(await aeadDecrypt(vek, blob, bytes)))
  }
  const material = intakeKeys.get(vek)
  if (!material) throw new Error('缺少此条目的接收密钥')
  material.imported ??= importIntakePrivateKey(vek, material.box)
  const offset = INTAKE_PREFIX.length + INTAKE_WRAPPED_KEY_BYTES
  const raw = new Uint8Array(await crypto.subtle.decrypt('RSA-OAEP', await material.imported,
    bytes.subarray(INTAKE_PREFIX.length, offset)))
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
    return JSON.parse(td.decode(await aeadDecrypt(key, blob, bytes.subarray(offset))))
  } finally { raw.fill(0) }
}
