(function (root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.CrossDeskTurnCredentials = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function normalizeHost(value) {
    if (typeof value !== "string") return null;

    let host = value.trim();
    if (!host || /\s/.test(host) || /[/?#@]/.test(host)) return null;

    if (host.startsWith("[") || host.endsWith("]")) {
      if (!host.startsWith("[") || !host.endsWith("]")) return null;
      host = host.slice(1, -1);
      if (!host || host.includes("[") || host.includes("]")) return null;
    }

    return host;
  }

  function formatHostForUrl(host) {
    return host.includes(":") ? `[${host}]` : host;
  }

  // Legacy parser kept for callers of the standalone helper. Web sessions
  // never install local TURN servers, including those sent by older servers.
  function parseTurnCredentials(turn, nowSeconds = Math.floor(Date.now() / 1000)) {
    if (!turn || typeof turn !== "object" || Array.isArray(turn)) return null;

    const host = normalizeHost(turn.host);
    const port = turn.port;
    const username = typeof turn.username === "string" ? turn.username : "";
    const password = typeof turn.password === "string" ? turn.password : "";
    const expiresAt = turn.expires_at;

    if (
      !host ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !username ||
      !password ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= nowSeconds
    ) {
      return null;
    }

    const urlHost = formatHostForUrl(host);
    return {
      host,
      port,
      expiresAt,
      iceServer: {
        urls: [
          `turn:${urlHost}:${port}?transport=udp`,
          `turn:${urlHost}:${port}?transport=tcp`,
        ],
        username,
        credential: password,
      },
    };
  }

  // Match the signaling service's version-1 per-connection ICE configuration.
  // Validate atomically: a malformed list must never partially replace a list
  // or mix credentials from different connection attempts.
  function parseIceConfiguration(ice, nowSeconds = Math.floor(Date.now() / 1000)) {
    if (!ice || typeof ice !== "object" || Array.isArray(ice) || ice.version !== 1 ||
        typeof ice.id !== "string" || !/^[0-9a-fA-F-]{1,64}$/.test(ice.id) ||
        !Number.isSafeInteger(ice.expires_at) || ice.expires_at <= nowSeconds + 5 ||
        !Array.isArray(ice.servers) || ice.servers.length > 16) return null;
    const servers = new Set();
    let urlCount = 0;
    for (const entry of ice.servers) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
      const urls = typeof entry.urls === "string" ? [entry.urls] : entry.urls;
      if (!Array.isArray(urls) || !urls.length) return null;
      for (const url of urls) {
        if (++urlCount > 32 || typeof url !== "string" || url.length > 512) return null;
        // Older servers can mix STUN and TURN URLs in the same entry.
        // Never copy its credentials or use TURN expiry for STUN.
        if (/^turns?:/i.test(url)) continue;
        const match = /^stun:(\[[0-9A-Za-z:.%_-]+\]|[A-Za-z0-9._-]+)(?::([0-9]{1,5}))?$/.exec(url);
        if (!match) return null;
        const [, host, portText] = match;
        const port = portText === undefined ? 3478 : Number(portText);
        if (port < 1 || port > 65535 || host.length + 1 + String(port).length > 255 ||
            (host.startsWith("[") && !host.includes(":"))) return null;
        const normalizedHost = host.replace(/^[^%]+/, value => value.toLowerCase());
        servers.add(`stun:${normalizedHost}:${port}`);
        if (servers.size > 8) return null;
      }
    }
    return { id: ice.id, expiresAt: ice.expires_at, iceServers: Array.from(servers, url => ({ urls: [url] })) };
  }

  return { parseTurnCredentials, parseIceConfiguration };
});
