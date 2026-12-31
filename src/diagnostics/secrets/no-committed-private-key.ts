import { defineTextDiagnostic } from "../../core/text-scan.ts";
import { PEM_PRIVATE_KEY_RE, looksLikeStandIn } from "../../core/secret-patterns.ts";

/**
 * A PEM private key committed to the repository. A committed key is compromised
 * the moment it lands — it's in history and in every clone. Gated to git-tracked
 * files; fires only when the file actually contains a `PRIVATE KEY` block, so a
 * `.key` file that isn't a key stays silent.
 *
 * ❌ server.key:  -----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA…
 * ❌ sftp.txt:    the same text. A key saved as `.txt` works just as well.
 * ✅ keep keys out of the repo — load from a secret manager or a gitignored path.
 *
 * A `.txt` file counts only when the key is the first thing in it and has a body.
 * Notes and instructions quote a header further down, or with `...` under it. Under a
 * test path it is a key made for the test.
 */
const TEXT_FILE_RE = /\.txt$/i;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|__fixtures__|fixtures?|e2e)\//i;

export const noCommittedPrivateKey = defineTextDiagnostic({
  id: "no-committed-private-key",
  title: "Committed private key",
  severity: "error",
  category: "Security",
  tags: ["secrets"],
  files: ["**/*.pem", "**/*.key", "**/*.p12", "**/*.pfx", "**/id_rsa", "**/id_dsa", "**/id_ecdsa", "**/id_ed25519", "**/*.txt"],
  committedFilesOnly: true,
  maxBytes: 128 * 1024,
  recommendation:
    "Remove the key from the repo and rotate it now — a committed key is compromised. Store keys outside the repo (a secret manager, or an untracked gitignored path) and load them at runtime.",
  scan: (ctx) => {
    const isText = TEXT_FILE_RE.test(ctx.normalizedFilePath);
    if (isText) {
      const text = ctx.content.trimStart();
      if (TEST_PATH_RE.test(ctx.normalizedFilePath) || !text.startsWith("-----BEGIN ") || looksLikeStandIn(text.split("-----END")[0]!)) return;
    }
    const lines = ctx.content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (PEM_PRIVATE_KEY_RE.test(lines[i]!)) {
        ctx.report({
          line: i + 1,
          message: "A PEM private key is committed to the repository — rotate it now; a committed key is compromised.",
        });
        return;
      }
      if (isText && lines[i]!.trim() !== "") return; // a certificate, or something else that is meant to be read
    }
  },
});
