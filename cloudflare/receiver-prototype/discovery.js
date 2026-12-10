export function mailboxDisplayName(env) {
  return String(env.MAILBOX_DISPLAY_NAME || '心潮独立云端邮箱（仅收件）').trim().slice(0, 64);
}

export function manifest(origin, serverId, relay, displayName = '心潮独立云端邮箱（仅收件）') {
  return {
    schema: 'aru.selfhost.manifest.v1', serverId, nodeKind: 'vps',
    displayName, serverVersion: 'stub-0.30',
    minClientVersion: '1.0',
    networkAddress: { mode: 'fixed', url: origin, status: 'configured' },
    transportProfiles: [{ id: 'primary', kind: 'public-https', baseUrl: origin, priority: 10 }],
    capabilities: { 'external-wake-bridge': {
      enabled: true, endpoint: '/aru/v1/wake-bridge/endpoints/current',
      registration: 'aru.wake-bridge.registration.v2', wakeRelay: relay,
      wakeAuthority: 'official-opaque-route-v1', contentRetention: 'host-ciphertext-only',
    } },
    pairing: { endpoint: '/aru/v1/pair', methods: ['qr-token'] },
    diagnostics: { endpoint: '/aru/v1/diagnostics' },
    // No unsupported conversation, model, backup or workspace capability.
  };
}
