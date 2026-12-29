/** Test fixture: a new RSA key written as an unencrypted PuTTY key file of version 2. */
import * as crypto from 'crypto';

const field = (data: Buffer | string): Buffer => {
  const bytes = Buffer.from(data);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};

/** A positive number as SSH writes it. */
const mpint = (base64url: string): Buffer => {
  const bytes = Buffer.from(base64url, 'base64url');
  return field(bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
};

const lines = (blob: Buffer): string[] => blob.toString('base64').match(/.{1,64}/g) as string[];

export function ppkVersion2(comment = 'fixture'): { ppk: string; publicKey: string } {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = privateKey.export({ format: 'jwk' }) as Record<'n' | 'e' | 'd' | 'p' | 'q' | 'qi', string>;
  const publicBlob = Buffer.concat([field('ssh-rsa'), mpint(key.e), mpint(key.n)]);
  const privateBlob = Buffer.concat([mpint(key.d), mpint(key.p), mpint(key.q), mpint(key.qi)]);
  const macKey = crypto.createHash('sha1').update('putty-private-key-file-mac-key').digest();
  const mac = crypto
    .createHmac('sha1', macKey)
    .update(Buffer.concat([field('ssh-rsa'), field('none'), field(comment), field(publicBlob), field(privateBlob)]))
    .digest('hex');
  const publicLines = lines(publicBlob);
  const privateLines = lines(privateBlob);
  const ppk = [
    'PuTTY-User-Key-File-2: ssh-rsa',
    'Encryption: none',
    `Comment: ${comment}`,
    `Public-Lines: ${publicLines.length}`,
    ...publicLines,
    `Private-Lines: ${privateLines.length}`,
    ...privateLines,
    `Private-MAC: ${mac}`,
    '',
  ].join('\r\n');
  return { ppk, publicKey: `ssh-rsa ${publicBlob.toString('base64')} ${comment}` };
}
