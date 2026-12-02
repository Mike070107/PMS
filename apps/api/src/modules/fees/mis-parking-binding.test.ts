import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { ParkingBindings1797300000000 } from '../../migrations/1797300000000-ParkingBindings';
import { saveParkingBinding } from './mis-parking-binding';

test('车位绑定刷新可回读，同一提交可重试，过期选择不能覆盖，跨户不能换绑', async()=>{
  const db=new PGlite();
  const sql=async(text:string,args?:unknown[])=>(await db.query<{plate:string}>(text,args)).rows;
  try {
    await new ParkingBindings1797300000000().up({query:sql} as any);
    const original={tenant:1,house:2,registration:'13',plate:'沪A00001',previous:null,operator:4};
    await saveParkingBinding(sql,original);
    await saveParkingBinding(sql,original);
    assert.equal((await sql('SELECT plate FROM mis_parking_bindings'))[0].plate,original.plate);
    await assert.rejects(saveParkingBinding(sql,{...original,plate:'沪A00002'}));
    await assert.rejects(saveParkingBinding(sql,{...original,house:3,previous:original.plate}));
    await saveParkingBinding(sql,{...original,plate:'沪A00002',previous:original.plate});
    assert.equal((await sql('SELECT plate FROM mis_parking_bindings'))[0].plate,'沪A00002');
  } finally {await db.close();}
});
