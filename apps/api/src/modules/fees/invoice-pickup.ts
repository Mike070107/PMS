import { ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

const lifetime = 24 * 60 * 60;
function signature(claims: string) {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret === 'change-me-in-prod' || Buffer.byteLength(secret) < 32)
    throw new ServiceUnavailableException('发票领取签名尚未配置');
  return createHmac('sha256', secret).update('pms/invoice-pickup/v1\0').update(claims).digest().subarray(0, 20);
}

export function issuePickup(tenant: number, id: number, number: string, now = Date.now()) {
  const end = Math.floor(now / 1000) + lifetime;
  const claims = [tenant, id, number, end].join('.');
  return {token: claims + '.' + signature(claims).toString('base64url'), expiresAt: end * 1000};
}

export function readPickup(token: unknown, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 100) return null;
  const match = /^([1-9]\d{0,14})\.([1-9]\d{0,14})\.(\d{20})\.(\d{10})\.([\w-]{27})$/.exec(token);
  if (!match) return null;
  const [,tenant,id,number,expiry,mac] = match;
  const remaining = Number(expiry) - Math.floor(now / 1000);
  if (remaining <= 0 || remaining > lifetime) return null;
  const expected = signature(token.slice(0, token.lastIndexOf('.'))).toString('base64url');
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(mac))) return null;
  return {tenant: Number(tenant), id: Number(id), number};
}
