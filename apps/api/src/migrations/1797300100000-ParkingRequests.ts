import { MigrationInterface, QueryRunner } from 'typeorm';

export class ParkingRequests1797300100000 implements MigrationInterface {
  async up(q:QueryRunner){
    await q.query(`CREATE TABLE IF NOT EXISTS mis_parking_first_cars(
      tenant_id integer NOT NULL,house_id integer NOT NULL,plate varchar(20) NOT NULL,
      operator_id integer NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(tenant_id,house_id))`);
    await q.query(`CREATE TABLE IF NOT EXISTS mis_parking_requests(
      id bigserial PRIMARY KEY, tenant_id integer NOT NULL, house_id integer NOT NULL, community_id integer NOT NULL,
      registration_id varchar(18) NOT NULL,fee_code varchar(2) NOT NULL,plate varchar(20) NOT NULL,
      first_month char(6) NOT NULL,last_month char(6) NOT NULL, request_key uuid NOT NULL,
      created_by integer NOT NULL,state varchar(24) NOT NULL,command jsonb NOT NULL,
      decision_by integer,decision_at timestamptz,decision_note text,bills jsonb,last_error text,posting_id integer,parking_query_id integer,operation_id integer,
      created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(tenant_id,request_key))`);
  }
  async down(q:QueryRunner){
    await q.query('DROP TABLE mis_parking_requests');
    await q.query('DROP TABLE mis_parking_first_cars');
  }
}
