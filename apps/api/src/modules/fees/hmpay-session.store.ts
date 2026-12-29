import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { EntityManager, Repository } from 'typeorm';
import { TenantConfig } from '../../entities';

const key = 'hmpay_session_v1';
export type Binding = { tenant: number; identity: string; version: string };

@Injectable()
export class HmpaySessionStore {
  constructor(@InjectRepository(TenantConfig) private readonly repo: Repository<TenantConfig>) {}

  private material({ tenant, identity, version }: Binding) {
    const secret = process.env.SETTINGS_ENCRYPTION_KEY || process.env.JWT_SECRET;
    if (!secret) throw new Error('未配置会话加密密钥');
    return {
      secret: Buffer.from(hkdfSync('sha256', secret, key, String(tenant), 32)),
      aad: Buffer.from(JSON.stringify([key, tenant, identity, version])),
    };
  }

  private seal(binding: Binding, jar: Map<string, string>) {
    const { secret, aad } = this.material(binding);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    cipher.setAAD(aad);
    const data = Buffer.concat([
      iv,
      cipher.update(JSON.stringify([...jar])),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return JSON.stringify({ version: binding.version, data: data.toString('base64') });
  }

  async load(tenant: number, identity: string) {
    const [row] = await this.repo.query('SELECT value FROM tenant_configs WHERE tenant_id=$1 AND key=$2', [
      tenant,
      key,
    ]);
    if (!row) return;
    const binding = { tenant, identity, version: row.value.version };
    const { secret, aad } = this.material(binding);
    try {
      const data = Buffer.from(row.value.data, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
      cipher.setAAD(aad);
      cipher.setAuthTag(data.subarray(-16));
      const plain = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
      return { binding, jar: new Map<string, string>(JSON.parse(plain.toString())) };
    } catch {
      return undefined;
    } // 账号、密钥或密文已变化，禁止使用。
  }

  async save(tenant: number, identity: string, jar: Map<string, string>, manager: EntityManager) {
    const binding = { tenant, identity, version: randomUUID() };
    await manager.query(
      `INSERT INTO tenant_configs(tenant_id,key,value) VALUES($1,$2,$3)
      ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value,updated_at=now()`,
      [tenant, key, this.seal(binding, jar)],
    );
    return binding;
  }

  // 旧登录的延迟回执不能覆盖或清除新登录。
  async rotate(binding: Binding, jar: Map<string, string>) {
    await this.repo.query(
      `UPDATE tenant_configs SET value=$4,updated_at=now()
      WHERE tenant_id=$1 AND key=$2 AND value->>'version'=$3`,
      [binding.tenant, key, binding.version, this.seal(binding, jar)],
    );
  }

  async enabled(tenant: number) {
    return !!(
      await this.repo.query('SELECT 1 FROM tenant_configs WHERE tenant_id=$1 AND key=$2', [tenant, key])
    ).length;
  }
}
