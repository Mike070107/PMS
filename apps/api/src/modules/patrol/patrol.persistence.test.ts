import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { DataSource, QueryResult } from 'typeorm';
import { Broadcaster } from 'typeorm/subscriber/Broadcaster';
import {
  PatrolGroup,
  PatrolPlan,
  PatrolTask,
  PatrolRun,
} from '../../entities/patrol.entity';
import { Patrol1797600000000 } from '../../migrations/1797600000000-Patrol';
import { User } from '../../entities';
import { PatrolService } from './patrol.service';
import { AccessService, ResolvedAccess } from '../access/access.service';

test('共用班次冻结成员、缺项可重巡、任一人合格完成、同班重复提交幂等', async () => {
  const pg = new PGlite();
  try {
    const source = new DataSource({
      type: 'postgres',
      entities: [User, PatrolGroup, PatrolPlan, PatrolTask, PatrolRun],
    });
    await (source as any).buildMetadatas();
    function runner(connection: any): any {
      const qr: any = {
        connection: source,
        isReleased: false,
        isTransactionActive: true,
        data: {},
        release: async () => {},
        query: async (sql: string, params: any[] = [], structured = false) => {
          const out = await connection.query(sql, params);
          if (!structured) return out.rows;
          const result = new QueryResult();
          result.records = out.rows;
          result.raw = out.rows;
          result.affected = out.affectedRows;
          return result;
        },
      };
      qr.broadcaster = new Broadcaster(qr);
      qr.manager = source.createEntityManager(qr);
      return qr;
    }
    (source as any).isInitialized = true;
    source.createQueryRunner = () => runner(pg);
    source.transaction = ((fn: Function) =>
      pg.transaction((tx) => fn(runner(tx).manager))) as any;
    await new Patrol1797600000000().up({
      query: (sql: string) => pg.exec(sql),
    } as any);
    for (const entity of [User]) {
      const meta = source.getMetadata(entity);
      const columns = meta.columns.map((c) => {
        let type =
          c.type === Number
            ? 'integer'
            : c.type === String
              ? 'varchar'
              : c.type === Boolean
                ? 'boolean'
                : c.type === Date
                  ? 'timestamptz'
                  : String(c.type);
        if (type === 'enum') type = 'varchar';
        return (
          '"' +
          c.databaseName +
          '" ' +
          (c.isPrimary ? 'serial primary key' : type) +
          (c.isCreateDate || c.isUpdateDate ? ' default now()' : '')
        );
      });
      await pg.exec(
        'CREATE TABLE ' + meta.tableName + ' (' + columns.join(',') + ')',
      );
    }
    const accessService = {
      hasPermission: (
        a: ResolvedAccess,
        key: string,
        action: 'view' | 'edit',
      ) => !!a.pages[key]?.[action],
    } as AccessService;
    const service = new PatrolService(source, accessService);
    const actor = (id: number) => ({ id, role: 'staff', tenantId: 1 });
    const rights = { view: true, edit: true, delete: false };
    const a = {
      scopeAll: false,
      communityIds: [9],
      pages: { 'app:staff-login': rights, 'app:patrol': rights },
    } as unknown as ResolvedAccess;
    const groupService = new PatrolService(source, accessService);
    groupService.project = async () => ({id:9,officeId:4}) as any;
    groupService.roster = async () => [{id:1,name:'甲'}, {id:2,name:'乙'}] as any;
    const draft = {communityId:9,name:'夜班',members:[1,2]};
    const created = await groupService.saveGroup(actor(1),a,draft);
    const updated = await groupService.saveGroup(actor(1),a,{...draft,members:[2]});
    assert.ok(created.group.id > 0);
    assert.deepEqual(updated.group,{id:created.group.id,name:'夜班',members:[2]});
    await assert.rejects(groupService.saveGroup(actor(1),a,{...draft,members:[3]}), /管理处/);
    const stored = await source.manager.findOneByOrFail(PatrolGroup,{id:created.group.id});
    assert.deepEqual(stored.members,[2]);
    const now = Date.now(),
      date = new Date(now + 28800000).toISOString().slice(0, 10);
    await pg.exec(
      "INSERT INTO users(id,tenant_id,name) VALUES (1,1,'甲'),(2,1,'乙')",
    );
    const plan = await source.manager.save(PatrolPlan, {
      tenantId: 1,
      communityId: 9,
      name: '试点',
      date,
      start: '00:00',
      end: '23:59',
      repeat: '单次',
      groupNames: ['夜班'],
      members: [1, 2],
      rule: {
        tolerance: 20,
        coverage: 90,
        route: [
          { lat: 30, lng: 120 },
          { lat: 30.00005, lng: 120 },
        ],
        points: [],
      },
    });
    await service.materialize(plan, now);
    await service.materialize(plan, now);
    const tasks = await source.manager.find(PatrolTask);
    assert.equal(tasks.length, 1);
    const id = tasks[0].id;
    await assert.rejects(service.begin(actor(3), a, id));
    await assert.rejects(
      service.begin(actor(1), { ...a, pages: { 'app:patrol': rights } }, id),
    );
    const first = await service.begin(actor(1), a, id);
    assert.equal((await service.begin(actor(1), a, id)).id, first.id);
    assert.equal(
      (await service.append(actor(1), a, id, { runId: first.id, finish: true }))
        .winner,
      null,
    );
    const second = await service.begin(actor(2), a, id);
    const start = Date.now();
    const result = await service.append(actor(2), a, id, {
      runId: second.id,
      samples: [
        { lat: 30, lng: 120, accuracy: 2, time: start },
        { lat: 30.00005, lng: 120, accuracy: 2, time: start + 2000 },
      ],
      finish: true,
    });
    assert.equal(result.winner, second.id);
    assert.equal(
      (
        await service.append(actor(2), a, id, {
          runId: second.id,
          finish: true,
        })
      ).winner,
      second.id,
    );
    await assert.rejects(service.begin(actor(1), a, id));
    const report = await service.report(actor(1), a, id, true);
    assert.equal(report.runs.length, 2);
    assert.equal(report.task.winner, second.id);
  } finally {
    await pg.close();
  }
});
