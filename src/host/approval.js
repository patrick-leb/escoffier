import { createPublicKey, verify } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { digestObject } from "./constants.js"

// On a separate trusted signer, display and review the complete proposal before
// signing these bytes. Never give the signing key to OpenCode or a project.
export function consentMessage({ proposal, sessionID, formID }) {
  if (!proposal?.proposalId || typeof sessionID !== "string" || !sessionID ||
      typeof formID !== "string" || !formID) throw new TypeError("Incomplete consent binding")
  return Buffer.from(JSON.stringify([
    "escoffier.approve.v1", sessionID, formID, proposal.proposalId, digestObject(proposal),
  ]))
}

// The operator deposits a raw Ed25519 signature as <full digest>.sig before
// answering the form. Neither the path nor the verification key comes from it.
export function createSignedConsentVerifier({ publicKey, directory }) {
  if (!isAbsolute(directory) || typeof publicKey !== "string" || !publicKey.startsWith("-----BEGIN PUBLIC KEY-----")) {
    throw new TypeError("Expected an absolute approval directory and pinned public PEM")
  }
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== "ed25519") throw new TypeError("Expected an Ed25519 public key")

  return async request => {
    const { proposal, proposalId, digest } = request
    if (proposalId !== proposal?.proposalId || digest !== digestObject(proposal)) return false
    let file
    try {
      const dir = await lstat(directory)
      if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
          await realpath(directory) !== directory) return false
      file = await open(join(directory, `${digest}.sig`),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await file.stat()
      if (!stat.isFile() || stat.uid !== dir.uid || (stat.mode & 0o077) || stat.size !== 64) return false
      const signature = Buffer.alloc(64)
      const { bytesRead } = await file.read(signature)
      return bytesRead === 64 && verify(null, consentMessage(request), key, signature)
    } catch {
      return false
    } finally {
      await file?.close()
    }
  }
}
