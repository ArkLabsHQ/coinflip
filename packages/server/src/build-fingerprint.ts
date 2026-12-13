function loadFingerprint() {
  try {
    const digest: unknown = require('./build-fingerprint.json')
    if (typeof digest === 'string' && digest.length === 64 && /^[0-9a-f]{64}$/.test(digest)) return digest
  } catch {
    // Development builds can run without a generated manifest.
  }
}

export const buildFingerprint = loadFingerprint()
