// Row 470: what counts as "the agent showed the refusal" after Revoke. The Orvlet Engine gateway
// answers a missing or revoked key with this 401 text (LANSharing.swift); the agent must put the
// engine's own message on its screen. Terminal wrapping may split it across lines or columns, so
// any whitespace may separate the words. A generic "error" or "401" on the screen does not count.
export const ENGINE_REFUSAL = /A\s+valid\s+Orvlet\s+Engine\s+API\s+key\s+is\s+required/u;
