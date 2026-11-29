import forge from 'node-forge'

function binary(bytes) {
  return String.fromCharCode(...bytes)
}

function bytes(binaryString) {
  return Uint8Array.from(binaryString, character => character.charCodeAt(0))
}

export function generateRsaKeyPair() {
  const { publicKey, privateKey } = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 })
  const publicDer = forge.pki.publicKeyToAsn1(publicKey)
  const privateDer = forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(privateKey))
  return { publicBytes: bytes(forge.asn1.toDer(publicDer).getBytes()), privateBytes: bytes(forge.asn1.toDer(privateDer).getBytes()) }
}

export function importRsaDecryptor(privateBytes) {
  const key = forge.pki.privateKeyFromAsn1(forge.asn1.fromDer(binary(privateBytes)))
  return ciphertext => bytes(key.decrypt(binary(ciphertext), 'RSA-OAEP', { md: forge.md.sha256.create() }))
}
