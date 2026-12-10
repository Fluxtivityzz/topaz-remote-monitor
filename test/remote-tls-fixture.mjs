import { createHash, generateKeyPairSync, sign } from 'node:crypto';

export function keys() {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...key, ...key.publicKey.export({ format: 'jwk' }) };
}

// Build a private test certificate on demand. No fixture key is used outside the loopback test.
export function certificate(domain) {
  const pair = keys();
  function der(tag, ...parts) {
    const bytes = Buffer.concat(parts.map(part => Buffer.from(part)));
    const size = bytes.length < 128 ? [bytes.length] : bytes.length < 256 ? [0x81, bytes.length] : [0x82, bytes.length >> 8, bytes.length & 255];
    return Buffer.concat([Buffer.from([tag, ...size]), bytes]);
  }
  const seq = (...parts) => der(0x30, ...parts);
  const oid = (...bytes) => der(0x06, bytes);
  const ecdsa = seq(oid(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2));
  const name = seq(der(0x31, seq(oid(0x55, 4, 3), der(0x0c, domain))));
  const validity = seq(der(0x18, '20200101000000Z'), der(0x18, '20990101000000Z'));
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const san = seq(oid(0x55, 0x1d, 0x11), der(4, seq(der(0x82, domain))));
  const tbs = seq(der(0xa0, der(2, [2])), der(2, [1]), ecdsa, name, validity, name, spki, der(0xa3, seq(san)));
  const crt = seq(tbs, ecdsa, der(3, [0], sign('sha256', tbs, pair.privateKey)));
  return { cert: `-----BEGIN CERTIFICATE-----\n${crt.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }), pin: createHash('sha256').update(spki).digest('base64') };
}
