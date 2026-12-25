// Operator utility: a new Ed25519 pair for the independent signer.
//   node scripts/generate-verification-keys.mjs <private-key-file> <keyId> <issuer>
// The private key goes only to the new file (never to stdout; an existing file is not replaced).
// stdout is the public trust root for JEV_GITHUB_VERIFICATION_KEYS.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";

const [file, keyId, issuer, ...rest] = process.argv.slice(2);
if (!file || !keyId || !issuer || rest.length || keyId.length > 128 || issuer.length > 128) {
  console.error("usage: node scripts/generate-verification-keys.mjs <private-key-file> <keyId> <issuer>");
  process.exit(2);
}
const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" }
});
writeFileSync(file, privateKey, { flag: "wx", mode: 0o600 });
if (process.platform === "win32") console.error("Windows ignores the file mode: restrict the file with its ACL (icacls).");
console.log(JSON.stringify([{ keyId, issuer, purpose: "independent_verifier", publicKey }]));
