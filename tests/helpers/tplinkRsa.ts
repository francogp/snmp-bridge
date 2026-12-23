import { generateKeyPairSync } from 'node:crypto';

export function makeRsaHexPair(): { modHex: string; expHex: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const jwk = publicKey.export({ format: 'jwk' });
  if (!jwk.n || !jwk.e) throw new Error('Expected RSA JWK modulus and exponent');
  return {
    modHex: Buffer.from(jwk.n, 'base64url').toString('hex'),
    expHex: Buffer.from(jwk.e, 'base64url').toString('hex'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  };
}
