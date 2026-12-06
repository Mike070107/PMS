import { useEffect, useMemo, useState } from 'react';
import type { AddressCommunity } from '@pms/shared-types';
import { address } from '@pms/api-client';
import { useSession } from '@/lib/auth';

type TreeResult = { scope: string; tree: AddressCommunity[] | null; error: string };
let pending: { scope: string; result: Promise<AddressCommunity[]> } | undefined;

export function useAddressTree() {
  const session = useSession();
  const scope = JSON.stringify([session.generation, session.user?.id, session.actingTenant?.id,
    session.actingOffice?.id, session.access?.scopeAll, session.access?.communityIds]);
  const [result, setResult] = useState<TreeResult | null>(null);
  const tree = result?.scope === scope ? result.tree : null;
  const error = result?.scope === scope ? result.error : '';

  useEffect(() => {
    if (pending?.scope !== scope) pending = { scope, result: address.tree() };
    const entry = pending;
    let current = true;
    entry.result.then(data => {
      if (current) setResult({ scope, tree: data, error: '' });
    }, reason => {
      if (entry === pending) pending = undefined;
      if (current) setResult({ scope, tree: null, error: reason instanceof Error ? reason.message : '地址加载失败' });
    });
    return () => { current = false; };
  }, [scope]);

  const communities = useMemo(() => {
    const list = (tree ?? []).filter((c) => !c.isGroup);
    const a = session.access;
    if (!a || a.scopeAll) return list;
    const allow = new Set(a.communityIds ?? []);
    return list.filter((c) => allow.has(c.id));
  }, [tree, session.access]);

  return { tree, communities, error };
}
