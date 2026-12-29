/** Manual garage adjustments use one legacy operation across both databases and a separate civil operation. */
export const pendingGarageSql = `
WITH manual AS (
 SELECT t.*,t.payload->>'plate' plate,regexp_replace(t.idempotency_key,'-deliyun$','') batch
 FROM parking_operations t
 WHERE tenant_id=$1 AND kind='update_garages' AND NOT (payload ? 'familyReviewId')
 AND idempotency_key ~ '^(pms-[a-z0-9-]+|[a-fA-F0-9-]{36})(-deliyun)?$'
), batches AS (
 SELECT plate,batch,max(id) latest FROM manual GROUP BY plate,batch
), current_batch AS (
 SELECT DISTINCT ON(plate) plate,batch FROM batches ORDER BY plate,latest DESC
)
SELECT (SELECT name FROM users WHERE tenant_id=$1 AND id=coalesce(l.created_by,c.created_by)) "operatorName",coalesce(c.id,l.id) id,x.plate, x.batch, l.payload->>'pendingBillingClass' "billingClass",b.db "billingDb",b.id "billingId",b.status "billingStatus",b.last_error "billingError", l.id "legacyId",l.status "legacyStatus",
 l.source_record_id "sourceId",l.database "sourceDb",c.id "civilId",c.status "civilStatus",
 l.payload->>'ownerRoom' "legacyRoom", coalesce(c.payload->>'ownerRoom',l.payload->>'ownerRoom') room,
 coalesce(c.payload->>'parkingSpace',l.payload->'garageNumbers'->>'civil') space,
 c.payload->>'endDate' "endDate", c.payload->>'authorized' "authorized",
 l.result->'databases' databases,l.last_error "legacyError", c.last_error "civilError",
 coalesce(c.last_error,l.last_error) error
FROM current_batch x
LEFT JOIN manual l ON l.batch=x.batch AND l.plate=x.plate AND l.database IN ('parking1','parking2')
LEFT JOIN manual c ON c.batch=x.batch AND c.plate=x.plate AND c.database='deliyun'
LEFT JOIN LATERAL (
 SELECT wanted.db,t.id,t.status,t.last_error FROM (
  SELECT DISTINCT CASE WHEN g='phase1' THEN 'parking1' ELSE 'parking2' END db
  FROM jsonb_array_elements_text(l.payload->'selectedGarages') g WHERE g IN ('phase1','phase2','main')
 ) wanted LEFT JOIN parking_operations t ON t.tenant_id=$1 AND t.database=wanted.db AND t.kind='update_vehicle_type'
 AND t.payload->>'plate'=x.plate AND t.idempotency_key IN (x.batch||'-type',x.batch||'-type-'||wanted.db)
 WHERE (l.payload ? 'pendingBillingClass' OR t.id IS NOT NULL) AND t.status IS DISTINCT FROM 'completed'
 ORDER BY wanted.db LIMIT 1
) b ON TRUE
WHERE (b.db IS NOT NULL OR l.status IN ('pending','running','failed') OR c.status IN ('pending','running','failed') OR
 (l.status='completed' AND l.payload->'selectedGarages' ? 'civil' AND c.id IS NULL))
 AND NOT EXISTS (SELECT 1 FROM parking_operations n WHERE n.tenant_id=$1 AND n.id>greatest(l.id,c.id) AND n.kind IN ('add_vehicle','delete_vehicle','change_plate','update_garages') AND (n.payload->>'plate'=x.plate OR n.payload->>'oldPlate'=x.plate))
 AND ($2::int[] IS NULL OR (
 EXISTS (SELECT 1 FROM communities WHERE tenant_id=$1 AND name='枫桦景苑二期' AND id=ANY($2))
 AND (l.id IS NULL OR EXISTS (SELECT 1 FROM communities WHERE tenant_id=$1 AND name='枫桦景苑一期' AND id=ANY($2)))))
 AND ($3::int IS NULL OR coalesce(c.id,l.id)=$3)
 ORDER BY coalesce(c.id,l.id) DESC`;

export const pendingStandaloneRenewalsSql = `
WITH last_renewal AS (
 SELECT DISTINCT ON (database,payload->>'plate') * FROM parking_operations
 WHERE tenant_id=$1 AND kind='renew_vehicle'
 ORDER BY database,payload->>'plate',id DESC
)
SELECT (SELECT name FROM users WHERE tenant_id=$1 AND id=t.created_by) "operatorName",t.id,t.database,t.payload->>'plate' plate,t.payload->>'endDate' AS "endDate",
 t.status,coalesce(t.last_error,t.result->>'deviceError') error,d.id "downloadId",d.status "downloadStatus",d.last_error "downloadError"
FROM last_renewal t LEFT JOIN parking_operations d ON d.tenant_id=t.tenant_id AND d.id=(t.expected->>'resumeDownloadId')::int
WHERE t.idempotency_key LIKE 'pms-renew-v1-%' AND (t.status IN ('failed','pending','running') OR t.result->>'deviceVerification'='unconfirmed'
 OR (t.status='completed' AND t.payload->>'requireChannelReceipt'='true' AND
 (t.result->>'deviceVerification' IS DISTINCT FROM 'confirmed' OR t.result->>'channelEvidenceVersion' IS DISTINCT FROM '1')))
AND NOT(t.expected ? 'resumeVerifiedAt') AND ($3::int IS NULL OR t.id=$3)
AND ($2::int[] IS NULL OR EXISTS (SELECT 1 FROM communities WHERE tenant_id=$1 AND id=ANY($2) AND
 name=CASE WHEN t.database='parking1' THEN '枫桦景苑一期' ELSE '枫桦景苑二期' END))
AND NOT EXISTS (SELECT 1 FROM parking_operations n WHERE n.tenant_id=t.tenant_id AND n.database=t.database AND n.id>t.id
 AND n.kind IN ('add_vehicle','delete_vehicle','change_plate') AND (n.payload->>'plate'=t.payload->>'plate' OR n.payload->>'oldPlate'=t.payload->>'plate'))
ORDER BY t.id DESC`;

// The badge uses the same scoped lists as the handling page, without filtering by task ID.
export const pendingParkingOperationCountSql = [pendingGarageSql,pendingStandaloneRenewalsSql]
  .map(sql => '(SELECT count(*) FROM (' + sql.split('$3').join('NULL::int') + ') open_tasks)')
  .join(' + ');
