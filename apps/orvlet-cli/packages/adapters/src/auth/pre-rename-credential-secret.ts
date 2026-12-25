// Frozen compatibility data (specs/cli-credential-compatibility.md, specs/orvlet-identity.md): builds before
// the product rename derived the machine key of `enc:v1:` records from this prefix. It is only tried after the
// current prefix fails, to read those records; it never protects a new write. Never change it.
export const PRE_RENAME_CREDENTIAL_FALLBACK_PREFIX = "zcode-credential-fallback";
