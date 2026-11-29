/**
 * Vault 加密核心：Argon2id 派生包裹密钥，条目和库密钥使用 AES-256-GCM。
 * 浏览器未提供 SubtleCrypto 时，使用 @noble/ciphers 处理同一密文格式。
 */
import { createWorkerTask } from '../../shared/workerTask.js'

const kdfTasks = createWorkerTask(() => {
  if (kdfTasks.activeCount) throw new Error('已有密钥派生任务，请等待完成')
  return new Worker(new URL('./kdf.worker.js', import.meta.url), { type: 'module' })
})
const rsaTasks = createWorkerTask(() => new Worker(new URL('./rsa.worker.js', import.meta.url), { type: 'module' }))
export function cancelVaultCrypto() {
  kdfTasks.dispose()
  rsaTasks.dispose()
}

const te = new TextEncoder()
const td = new TextDecoder()
const INTAKE_PREFIX = te.encode('DouBlogVaultRSA1')
const INTAKE_WRAPPED_KEY_BYTES = 256
const intakeKeys = new WeakMap()
const fallbackKeys = new WeakMap()
const subtle = () => globalThis.crypto?.subtle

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

export const DEFAULT_KDF = { t: 2, m: 32768, p: 1 }

async function importAesKey(bytes) {
  const provider = subtle()
  if (provider) return provider.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const handle = Object.freeze({})
  fallbackKeys.set(handle, bytes.slice())
  return handle
}

function releaseAesKey(key) {
  fallbackKeys.get(key)?.fill(0)
  fallbackKeys.delete(key)
}

export function releaseVaultKey(key) {
  if (!key) return
  intakeKeys.delete(key)
  releaseAesKey(key)
}

async function deriveKEK(password, salt, params) {
  let derived
  if (typeof Worker !== 'undefined') {
    derived = await kdfTasks.run('derive', { password, salt, params }, { timeoutMs: 120000 })
  } else {
    const { argon2id } = await import('@noble/hashes/argon2.js')
    derived = argon2id(te.encode(password), salt, { t: params.t, m: params.m, p: params.p, dkLen: 32 })
  }
  if (!(derived instanceof Uint8Array)) return derived
  try { return await importAesKey(derived) }
  finally { derived.fill(0) }
}

async function aesGcm(operation, key, nonce, bytes) {
  const raw = fallbackKeys.get(key)
  if (raw) {
    const { gcm } = await import('@noble/ciphers/aes.js')
    if (!fallbackKeys.has(key)) throw new DOMException('密码库已锁定', 'AbortError')
    return gcm(raw, nonce)[operation](bytes)
  }
  const provider = subtle()
  if (!provider) throw new DOMException('密码库已锁定', 'AbortError')
  return new Uint8Array(await provider[operation]({ name: 'AES-GCM', iv: nonce }, key, bytes))
}

async function aeadEncrypt(key, plaintextBytes) {
  const nonce = rand(12)
  const ct = await aesGcm('encrypt', key, nonce, plaintextBytes)
  return { n: toB64(nonce), ct: toB64(ct) }
}

async function aeadDecrypt(key, box, ciphertext = fromB64(box.ct)) {
  return aesGcm('decrypt', key, fromB64(box.n), ciphertext)
}

async function newIntakeKeyPair() {
  const provider = subtle()
  if (!provider) {
    if (typeof Worker !== 'undefined') return rsaTasks.run('generate', null, { timeoutMs: 120000 })
    const { generateRsaKeyPair } = await import('./rsaFallback.js')
    return generateRsaKeyPair()
  }
  const pair = await provider.generateKey({
    name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['encrypt', 'decrypt'])
  return {
    publicBytes: new Uint8Array(await provider.exportKey('spki', pair.publicKey)),
    privateBytes: new Uint8Array(await provider.exportKey('pkcs8', pair.privateKey)),
  }
}

export async function createVaultIntakeKey(vek) {
  const { publicBytes, privateBytes } = await newIntakeKeyPair()
  try {
    return {
      public_key: toB64(publicBytes),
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
    const provider = subtle()
    if (provider) {
      const key = await provider.importKey('pkcs8', bytes, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt'])
      return async ciphertext => new Uint8Array(await provider.decrypt('RSA-OAEP', key, ciphertext))
    }
    const { importRsaDecryptor } = await import('./rsaFallback.js')
    return importRsaDecryptor(bytes)
  } finally { bytes.fill(0) }
}

/** Build a single-password vault fixture using the same format as the backend. */
export async function createVaultMaterial(masterPassword) {
  const vekBytes = rand(32)
  let kek
  try {
    const salt = rand(16)
    const params = { ...DEFAULT_KDF }
    kek = await deriveKEK(masterPassword, salt, params)
    return { account: {
      kdf_algo: 'argon2id',
      kdf_params: params,
      kdf_salt: toB64(salt),
      wrapped_vault_key: await aeadEncrypt(kek, vekBytes),
    } }
  } finally {
    if (kek) releaseAesKey(kek)
    vekBytes.fill(0)
  }
}

/** Unwrap the VEK into a key handle held only in this page. */
export async function unlockVault(account, password) {
  const kek = await deriveKEK(password, fromB64(account.kdf_salt), account.kdf_params)
  let vekBytes
  try {
    vekBytes = await aeadDecrypt(kek, account.wrapped_vault_key)
    const key = await importAesKey(vekBytes)
    rememberVaultIntakeKey(key, account.intake_key)
    return key
  } finally {
    releaseAesKey(kek)
    vekBytes?.fill(0)
  }
}

export async function encryptBlob(vek, obj) {
  return aeadEncrypt(vek, te.encode(JSON.stringify(obj)))
}

export async function decryptBlob(vek, blob) {
  const bytes = fromB64(blob.ct)
  if (!INTAKE_PREFIX.every((byte, index) => bytes[index] === byte)) {
    return JSON.parse(td.decode(await aeadDecrypt(vek, blob, bytes)))
  }
  const material = intakeKeys.get(vek)
  if (!material) throw new Error('缺少此条目的接收密钥')
  material.imported ??= importIntakePrivateKey(vek, material.box)
  const offset = INTAKE_PREFIX.length + INTAKE_WRAPPED_KEY_BYTES
  const decryptKey = await material.imported
  const raw = await decryptKey(bytes.subarray(INTAKE_PREFIX.length, offset))
  let key
  try {
    key = await importAesKey(raw)
    return JSON.parse(td.decode(await aeadDecrypt(key, blob, bytes.subarray(offset))))
  } finally {
    if (key) releaseAesKey(key)
    raw.fill(0)
  }
}
