import { generateRsaKeyPair } from './rsaFallback.js'

self.onmessage = ({ data: { id } }) => {
  try {
    const result = generateRsaKeyPair()
    self.postMessage({ id, result }, [result.publicBytes.buffer, result.privateBytes.buffer])
  } catch (error) {
    self.postMessage({ id, error: { name: error.name, message: error.message } })
  }
}
